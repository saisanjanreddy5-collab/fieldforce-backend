import { pool } from "../config/db";
import { ApiError } from "../utils/api-error";
import {
  createLead,
  getLeadById,
  isLeadInOwnerScope,
  updateLead,
  FLC_STAGE,
  SLC_STAGE,
  type CreateLeadInput,
} from "./lead-service";
import { createActivityForLead } from "./activity-service";
import { assertLeadHasCity } from "./lead-location-service";
import {
  assignmentReason,
  pickAutomatically,
  rankFieldPeople,
  waitingReason,
  type FieldCandidate,
  type FieldRecommendations,
} from "./field-assignment-service";
import { recordAuditEvent } from "./audit-log-service";
import { getEffectivePermissions } from "./permission-service";
import { notify } from "./notification-service";

// Everyone who can place a waiting lead: active, holds leads.reassign (by
// role or a personal grant) and has this lead in their scope - chosen by
// what they may do, not by role name.
export async function peopleWhoCanAssign(leadId: string, exceptUserId: string): Promise<string[]> {
  const candidates = await pool.query<{ id: string }>(
    `SELECT u.id FROM users u
     WHERE u.is_active = true AND u.id <> $1
       AND (EXISTS (SELECT 1 FROM role_permissions rp WHERE rp.role = u.role AND rp.permission = 'leads.reassign')
            OR EXISTS (SELECT 1 FROM user_permission_overrides o WHERE o.user_id = u.id AND o.permission = 'leads.reassign'
                       AND o.grant_type = 'grant' AND o.cleared_at IS NULL AND (o.expires_at IS NULL OR o.expires_at > now())))`,
    [exceptUserId]
  );
  const allowed: string[] = [];
  for (const { id } of candidates.rows) {
    const { permissions } = await getEffectivePermissions(id);
    if (permissions.includes("leads.reassign") && (await isLeadInOwnerScope(leadId, id))) allowed.push(id);
  }
  return allowed;
}

const QUALIFIED_STAGE = "Qualified";
const NEW_STAGE = "New";

// Whether this stage is still Call Center's own floor (New/FLC/SLC, worked
// by any active Call Center Executive - no team split) as opposed to a Field
// Sales stage, where the pincode-matching logic below applies instead.
function isCallCenterTierStage(stage: string): boolean {
  return stage === NEW_STAGE || stage === FLC_STAGE || stage === SLC_STAGE;
}

// Ownership-based visibility (isLeadVisibleToUser/isLeadInOwnerScope) means
// the Call Center rep who qualified and sent this lead would otherwise lose
// every trace of it the instant ownership moves to Field Sales - not just
// the ability to edit it (correct), but the ability to even see their own
// call history and recordings on it (not correct - they did real work here,
// a clean handoff shouldn't erase it from their view). A lead_shares row is
// exactly the read-only grant this app already has for this: included in
// isLeadVisibleToUser, deliberately excluded from isLeadInOwnerScope (see
// that function's own comment), so this never reopens any ability to edit,
// qualify, or re-send the lead - only to look at it. No requirePermission
// check here (unlike shareLead in lead-service.ts) because this runs as a
// side effect of an action sendToField already authorized at its own entry
// point, after ownership has already moved on - the normal share flow's own
// isLeadInOwnerScope check would wrongly reject it at that point.
async function shareLeadBackToSender(leadId: string, senderId: string): Promise<void> {
  await pool.query(
    `INSERT INTO lead_shares (lead_id, shared_with_user_id, shared_by_user_id)
     VALUES ($1, $2, $2)
     ON CONFLICT (lead_id, shared_with_user_id) DO NOTHING`,
    [leadId, senderId]
  );
}

export interface SwapCandidate {
  id: string;
  name: string;
  email: string;
}

interface LeadAssignmentFacts {
  status: string;
  pincode: string | null;
  // The lead's city - required before it can be Qualified or sent to Field
  // Sales, since that's what finds the right field person.
  districtId: string | null;
  areaId: string | null;
  stateId: string | null;
  ownerId: string | null;
  // Current owner's security tier - the only reliable way to tell "already
  // handed to Field Sales" apart from "still with Call Center", since
  // sendToField deliberately never changes status (a handed-off lead keeps
  // showing "Qualified" while the field rep works it, same as any other
  // lead at that stage) - owner_id is the one thing that actually changes.
  ownerRole: string | null;
  // Set while it waits for an admin/manager to pick a field person.
  fieldQueueSince: Date | null;
}

async function getLeadAssignmentFacts(leadId: string): Promise<LeadAssignmentFacts> {
  const result = await pool.query<LeadAssignmentFacts>(
    `SELECT l.status, l.pincode, l.district_id AS "districtId", l.area_id AS "areaId", l.state_id AS "stateId",
            l.owner_id AS "ownerId", u.role AS "ownerRole",
            l.field_queue_since AS "fieldQueueSince"
     FROM leads l
     LEFT JOIN users u ON u.id = l.owner_id
     WHERE l.id = $1`,
    [leadId]
  );
  if (result.rows.length === 0) {
    throw new ApiError(404, "Lead not found");
  }
  return result.rows[0];
}

// Field Sales candidates for a lead, ranked (see field-assignment-service.ts).
// excludeOwner: for Reassign, the person who already has it isn't offered.
async function rankForLead(facts: LeadAssignmentFacts, excludeOwner: boolean) {
  return rankFieldPeople(
    { pincode: facts.pincode, areaId: facts.areaId, districtId: facts.districtId, stateId: facts.stateId },
    { excludeUserId: excludeOwner ? facts.ownerId : null }
  );
}

// Client-confirmed, explicit: every active Call Center Executive is a valid
// candidate for any FLC/SLC lead, regardless of their own team tag (see
// lead-service.ts's TIER_TEAMMATE_CLAUSE - the matching visibility rule).
// Team tagging still drives round-robin auto-assignment; it no longer limits
// who can be manually handed a lead here.
async function getTierCandidates(): Promise<SwapCandidate[]> {
  const result = await pool.query<SwapCandidate>(
    `SELECT u.id, u.name, u.email FROM users u
     WHERE u.role = 'call_center' AND u.is_active = true
     ORDER BY u.name ASC`
  );
  return result.rows;
}

export interface LogCallDispositionInput {
  disposition: string;
  notes?: string;
  // Only set (and only meaningful) when disposition is "Call Back" - see
  // the real second Activity this creates below.
  callbackAt?: string;
}

// One activities row per attempt (type='call'), same durable per-call
// history every other call in this app already gets - kept in its own
// `details.disposition` key, deliberately separate from Smartflo's own
// auto-generated `details.outcome` connection string (see
// smartflo-service.ts), so a business disposition and a telephony result
// never collide on the same row. No cap on how many times this can be
// logged - "call me later" can recur for months, by design.
export async function logCallDisposition(leadId: string, input: LogCallDispositionInput, requestingUserId: string) {
  const inScope = await isLeadInOwnerScope(leadId, requestingUserId);
  if (!inScope) {
    throw new ApiError(403, "You do not have access to this lead");
  }

  // Booked FIRST: this is the step that can be refused (a clash with
  // another booking within 15 minutes). If it were done after the call
  // record below, a refusal would leave the outcome saved but the counters
  // not updated - and the rep's retry would log the same call twice.
  // A second, separate Activity - this one's still pending, not a record of
  // what just happened but a real commitment for what happens next. This is
  // the actual fix for "Call Back" being a dead end: before this, picking
  // it just saved text saying "call back" with nothing anywhere tracking
  // when, so the Call Center Dashboard's "Call queue" (which reads real
  // pending call Activities - see listUpcomingCalls) could never show
  // anything. Reuses createActivityForLead rather than a raw INSERT here,
  // so it's identical in every way to a call scheduled by hand from the
  // Activity Calendar's own "+ Add action" - same table, same status
  // convention ('pending', createActivityForLead's own default), same
  // overdue/due-today logic, no separate code path to keep in sync.
  // The call being logged right now IS the follow-up any scheduled call on
  // this lead that's already due (or due within the next 15 minutes) was
  // waiting for - close those first. Nothing else ever closes a call-back
  // (Call Center can't edit activities), so without this they pile up as
  // permanently overdue, flood the rep's Call queue, and block booking the
  // next call-back via the 15-minute clash check.
  await pool.query(
    `UPDATE activities SET status = 'completed', updated_at = now()
     WHERE lead_id = $1 AND type = 'call' AND status <> 'completed' AND is_deleted = false
       AND due_date IS NOT NULL AND due_date <= now() + interval '15 minutes'`,
    [leadId]
  );

  if (input.disposition === "Call Back" && input.callbackAt) {
    await createActivityForLead(
      leadId,
      { type: "call", subject: "Call back", dueDate: input.callbackAt, assignedTo: requestingUserId },
      requestingUserId
    );
  }

  await pool.query(
    `INSERT INTO activities (type, lead_id, assigned_to, status, details, created_by)
     VALUES ('call', $1, $2, 'completed', $3::jsonb, $2)`,
    [leadId, requestingUserId, JSON.stringify({ disposition: input.disposition, notes: input.notes ?? null })]
  );

  await pool.query(
    `UPDATE leads SET call_attempt_count = call_attempt_count + 1, last_call_outcome = $1, last_call_at = now()
     WHERE id = $2`,
    [input.disposition, leadId]
  );

  return getLeadById(leadId, requestingUserId);
}

// A deliberate, separate click from logging a disposition - "Call Done And
// Interested" is just what happened on one call, Qualified is the SLC
// agent's own judgment call that this lead is worth handing off. Only valid
// from the SLC stage itself - the last of the two calling tiers - a lead
// that's already Qualified/with Field has nothing left to qualify, and this
// is not how a "Not Interested" lead is ever revived (it just stays at
// whichever tier it's currently in, re-callable, by design). This is also
// what keeps Field Sales from ever seeing a lead that was never actually
// marked interested - qualifyLead is the one deliberate checkpoint a lead
// must pass through before sendToField becomes possible at all.
export async function qualifyLead(leadId: string, requestingUserId: string, ipAddress?: string | null) {
  const inScope = await isLeadInOwnerScope(leadId, requestingUserId);
  if (!inScope) {
    throw new ApiError(403, "You do not have access to this lead");
  }

  const facts = await getLeadAssignmentFacts(leadId);
  if (facts.status !== SLC_STAGE) {
    throw new ApiError(422, `Only a lead in the "${SLC_STAGE}" stage can be marked Qualified`);
  }
  assertLeadHasCity(facts, "marking it Qualified");

  // Whoever actually marks this Qualified becomes its owner at that exact
  // moment (the whole Call Center floor still sees it until it's sent to
  // Field Sales - see TIER_TEAMMATE_CLAUSE in lead-service.ts).
  return updateLead(leadId, { status: QUALIFIED_STAGE, ownerId: requestingUserId }, requestingUserId, ipAddress);
}

// Puts a brand-new lead to work - every creation path (manual, bulk import,
// website, QR) now lands on 'New' first; this is the one explicit click that
// moves it into the real FLC queue. Owner never changes here - whoever was
// already assigned (explicit bulk-import email, round robin, or an admin's
// own pick at manual creation) keeps it; this is a pure stage move, not a
// handoff, so there's no shareLeadBackToSender (same as escalateTier below -
// neither of these reassigns ownership any more).
export async function startFlc(leadId: string, requestingUserId: string, ipAddress?: string | null) {
  const inScope = await isLeadInOwnerScope(leadId, requestingUserId);
  if (!inScope) {
    throw new ApiError(403, "You do not have access to this lead");
  }

  const facts = await getLeadAssignmentFacts(leadId);
  if (facts.status !== NEW_STAGE) {
    throw new ApiError(422, `Only a lead in the "${NEW_STAGE}" stage can move to FLC`);
  }

  return updateLead(leadId, { status: FLC_STAGE }, requestingUserId, ipAddress);
}

// Lets any active Call Center Executive take ownership of a lead they can
// already see (New/FLC/SLC, per TIER_TEAMMATE_CLAUSE) without going through
// the Admin/Manager-only Reassign flow below - the real case this exists for
// is covering a colleague's leads on a day they're out. Deliberately
// narrower than reassignLead: always assigns to the caller themselves, never
// to anyone else, and gated to the call_center role at the route layer
// rather than a new permission row (Admin/Manager already have the general
// Reassign tool for handing a lead to anyone).
export async function claimLead(leadId: string, requestingUserId: string, ipAddress?: string | null) {
  const inScope = await isLeadInOwnerScope(leadId, requestingUserId);
  if (!inScope) {
    throw new ApiError(403, "You do not have access to this lead");
  }

  const facts = await getLeadAssignmentFacts(leadId);
  if (!isCallCenterTierStage(facts.status)) {
    throw new ApiError(422, "This lead can no longer be picked up");
  }

  return updateLead(leadId, { ownerId: requestingUserId }, requestingUserId, ipAddress);
}

// Escalates a lead from one calling tier to the next - a pure stage move,
// same as startFlc above. Client-confirmed, explicit: escalating no longer
// hands the lead to a different round-robin pick. That reassignment made
// sense back when FLC and SLC were separate teams (a lead genuinely had to
// reach someone on the other team); now that every active Call Center
// Executive already works every New/FLC/SLC lead regardless of who owns it
// (TIER_TEAMMATE_CLAUSE), forcing a random owner swap on escalate only
// strands whoever's actually been working the lead the moment it reaches
// Qualified, where single-owner visibility kicks back in - see qualifyLead's
// own comment. The person who escalates keeps it, and carries it through to
// Qualified/Send to Field themselves unless they explicitly hand it off via
// Reassign/Pick up this lead.
async function escalateTier(
  leadId: string,
  requestingUserId: string,
  fromStage: string,
  toStage: string,
  ipAddress?: string | null
) {
  const inScope = await isLeadInOwnerScope(leadId, requestingUserId);
  if (!inScope) {
    throw new ApiError(403, "You do not have access to this lead");
  }

  const facts = await getLeadAssignmentFacts(leadId);
  if (facts.status !== fromStage) {
    throw new ApiError(422, `Only a lead in the "${fromStage}" stage can be escalated to ${toStage}`);
  }

  return updateLead(leadId, { status: toStage }, requestingUserId, ipAddress);
}

export async function escalateToSlc(leadId: string, requestingUserId: string, ipAddress?: string | null) {
  return escalateTier(leadId, requestingUserId, FLC_STAGE, SLC_STAGE, ipAddress);
}

// Who this lead could be handed to right now - at a New/FLC/SLC stage, any
// active Call Center Executive (no team concept on that side any more); at
// or after Qualified, every active field person, ranked closest-first (see
// field-assignment-service.ts) - the person who already has it excluded.
// Used by the Reassign action.
export async function getSwapCandidates(leadId: string, requestingUserId: string): Promise<SwapCandidate[] | FieldCandidate[]> {
  const inScope = await isLeadInOwnerScope(leadId, requestingUserId);
  if (!inScope) {
    throw new ApiError(403, "You do not have access to this lead");
  }

  const facts = await getLeadAssignmentFacts(leadId);
  if (isCallCenterTierStage(facts.status)) {
    return getTierCandidates();
  }
  return (await rankForLead(facts, true)).candidates;
}

// The ranked Field Sales list for a lead plus its location, for the Send to
// Field Sales / Reassign dialogs. mode "reassign" leaves out the current owner.
export async function getFieldRecommendations(leadId: string, requestingUserId: string, mode: "send" | "reassign"): Promise<FieldRecommendations> {
  const inScope = await isLeadInOwnerScope(leadId, requestingUserId);
  if (!inScope) {
    throw new ApiError(403, "You do not have access to this lead");
  }
  const facts = await getLeadAssignmentFacts(leadId);
  return rankForLead(facts, mode === "reassign");
}

export type FieldAssignmentOutcome =
  | { status: "assigned"; ownerId: string; ownerName: string; reason: string }
  | { status: "waiting"; reason: string };

// Requires Qualified (with a city) first - the one deliberate checkpoint
// before a lead leaves Call Center. Then the lead is assigned automatically
// (see field-assignment-service.ts): the closest available field person -
// pincode first, then city - with the fewest open leads, round robin between
// equals. Nobody close enough = the lead waits for an admin/manager
// (field_queue_since), who places it through the same ranked list by passing
// ownerId - only they may choose the person. Never a random person: History
// says exactly why that person got it, or why it's waiting.
export async function sendToField(
  leadId: string,
  requestingUserId: string,
  chosenOwnerId: string | undefined,
  ipAddress?: string | null
) {
  const inScope = await isLeadInOwnerScope(leadId, requestingUserId);
  if (!inScope) {
    throw new ApiError(403, "You do not have access to this lead");
  }
  if (chosenOwnerId) {
    const { permissions } = await getEffectivePermissions(requestingUserId);
    if (!permissions.includes("leads.reassign")) {
      throw new ApiError(403, "The field person is chosen automatically - only an admin or manager can pick someone else.");
    }
  }

  const facts = await getLeadAssignmentFacts(leadId);
  if (facts.status !== QUALIFIED_STAGE) {
    throw new ApiError(422, `Only a "${QUALIFIED_STAGE}" lead can be sent to Field Sales`);
  }
  assertLeadHasCity(facts, "sending it to Field Sales");
  // sendToField never changes status (see LeadAssignmentFacts' own comment),
  // so a lead already with Field Sales still reads as "Qualified" - owner
  // role is the one real signal available here. Reassign is the tool for
  // moving it on from there.
  if (facts.ownerRole === "agent") {
    throw new ApiError(422, "This lead is already with a field employee. Use Reassign to move it to someone else.");
  }
  if (facts.fieldQueueSince && !chosenOwnerId) {
    throw new ApiError(422, "This lead is already waiting for an admin or manager to assign a field person.");
  }

  const ranked = await rankForLead(facts, false);
  const { candidates } = ranked;

  let chosen: FieldCandidate | undefined;
  let how: string;
  if (chosenOwnerId) {
    chosen = candidates.find((c) => c.id === chosenOwnerId);
    if (!chosen) {
      throw new ApiError(422, "That person can't take field leads right now - pick someone from the list.");
    }
    how = "assigned a field person";
  } else {
    chosen = pickAutomatically(candidates);
    how = "sent this lead to Field Sales";
  }

  if (!chosen) {
    // Nobody close enough - park it for an admin/manager rather than send
    // it to someone far away. The sender keeps it (and sees it waiting).
    const reason = waitingReason(ranked);
    await pool.query(`UPDATE leads SET field_queue_since = now(), field_queue_reason = $2, updated_at = now() WHERE id = $1`, [leadId, reason]);
    const name = (await pool.query<{ full_name: string }>(`SELECT full_name FROM leads WHERE id = $1`, [leadId])).rows[0]?.full_name;
    await recordAuditEvent({
      entityType: "lead",
      entityId: leadId,
      entityLabel: name,
      action: "field_queue",
      summary: `sent this lead to Field Sales - waiting for a manager to assign: ${reason}`,
      actorId: requestingUserId,
      ipAddress,
    });
    // Admins/managers who can place it are told straight away; the alert
    // closes itself once someone gives it a field person.
    try {
      await notify({
        type: "lead_waiting_for_field",
        recipientIds: await peopleWhoCanAssign(leadId, requestingUserId),
        title: `${name ?? "A lead"} is waiting for a field person`,
        body: reason,
        entityType: "lead",
        entityId: leadId,
        link: `/leads?leadId=${leadId}`,
        actorId: requestingUserId,
      });
    } catch (err) {
      console.error("Waiting-for-field alert failed:", err);
    }
    const lead = await getLeadById(leadId, requestingUserId);
    const outcome: FieldAssignmentOutcome = { status: "waiting", reason };
    return { lead, assignment: outcome };
  }

  const reason = assignmentReason(chosen);
  const lead = await updateLead(leadId, { ownerId: chosen.id }, requestingUserId, ipAddress, {
    ownerChangeSummary: `${how} - ${reason}`,
  });
  await shareLeadBackToSender(leadId, requestingUserId);
  const outcome: FieldAssignmentOutcome = { status: "assigned", ownerId: chosen.id, ownerName: chosen.name, reason };
  return { lead, assignment: outcome };
}

// The general-purpose swap, usable any time (not just the initial Field
// hand-off) - e.g. Person A is unavailable, hand their leads to Person B.
// Server-side validated against the same eligible set the Reassign dialog
// shows, regardless of what the UI already filtered to, since this is the
// one check that must not be trusted to the frontend. A field lead's
// History entry says why the new person fits (their match and load).
export async function reassignLead(
  leadId: string,
  newOwnerId: string,
  requestingUserId: string,
  ipAddress?: string | null
) {
  const inScope = await isLeadInOwnerScope(leadId, requestingUserId);
  if (!inScope) {
    throw new ApiError(403, "You do not have access to this lead");
  }

  const facts = await getLeadAssignmentFacts(leadId);
  if (isCallCenterTierStage(facts.status)) {
    const candidates = await getTierCandidates();
    if (!candidates.some((c) => c.id === newOwnerId)) {
      throw new ApiError(422, "That person is not an active Call Center Executive", { candidates });
    }
    return updateLead(leadId, { ownerId: newOwnerId }, requestingUserId, ipAddress);
  }

  const { candidates } = await rankForLead(facts, true);
  const chosen = candidates.find((c) => c.id === newOwnerId);
  if (!chosen) {
    throw new ApiError(422, "That person can't take field leads right now - pick someone from the list.", { candidates });
  }
  return updateLead(leadId, { ownerId: chosen.id }, requestingUserId, ipAddress, {
    ownerChangeSummary: `reassigned the salesperson - ${assignmentReason(chosen)}`,
  });
}

// The one gap left once a Call Center agent could only ever work leads that
// landed in their queue automatically (bulk import, website form, QR
// campaign) - there was no way to log a contact who just called in directly.
// ownerId/status are stripped and never taken from the request: this path
// only ever means "I'm on the phone with this person right now, put them in
// my own queue" - never a way to create a lead for, or as, someone else, or
// to skip straight to some other stage. Reuses createLead's own
// duplicate-phone guard and every other validation as-is; the only thing
// special here is who ends up owning it and which stage it starts at.
export async function createOwnQueueLead(
  input: CreateLeadInput,
  requestingUserId: string,
  ipAddress?: string | null
) {
  const { ownerId: _ignoredOwnerId, status: _ignoredStatus, ...rest } = input;
  return createLead(rest, requestingUserId, ipAddress, { requiresQualification: true, assignToCreator: true });
}
