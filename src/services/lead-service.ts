import type { PoolClient } from "pg";
import { pool } from "../config/db";
import { ApiError } from "../utils/api-error";
import { recordAuditEvent, listAuditLogForEntity } from "./audit-log-service";
import { bulkImportRowSchema } from "../validators/lead-validator";
import { createCustomerFromLead, syncCustomerOwnerFromLead } from "./customer-service";
import { listActivitiesForLead, listCommentsForActivities } from "./activity-service";
import * as whatsappService from "./whatsapp-service";
import { SUBTREE_CTE } from "../utils/subtree";
import { cleanImportedMobile, last10Digits } from "../utils/phone";
import { describeLeadLocation, hasLocationInput, resolveLeadLocation, type LeadLocationInput } from "./lead-location-service";
import { notifyLeadShared, notifyLeadsBulkAssigned, notifyNewLeadOwner, notifyOwnerChange } from "./lead-notification-service";
import { resolveAllNotificationsFor } from "./notification-service";

interface LeadRow {
  id: string;
  lead_number: number | null;
  full_name: string;
  contact_name: string | null;
  profession: string | null;
  start_date: string | null;
  qualified_person: string | null;
  financial_status: string | null;
  welcome_message_sent: boolean | null;
  status: string;
  prospect_status: string | null;
  category: string | null;
  owner_id: string | null;
  sales_team_id: string | null;
  lead_score: string | null;
  phone: string | null;
  alt_phone: string | null;
  email: string | null;
  website: string | null;
  preferred_language: string | null;
  pincode: string | null;
  zone_id: string | null;
  state_id: string | null;
  district_id: string | null;
  area_id: string | null;
  // Names behind the ids above (locationNameColumns) - absent on raw rows.
  state_name?: string | null;
  city_name?: string | null;
  area_name?: string | null;
  address_line1: string | null;
  address_line2: string | null;
  territory: string | null;
  company_name: string | null;
  source: string | null;
  inquiry_category: string | null;
  inquiry_source: string | null;
  capture_channel: string | null;
  utm_tags: string | null;
  campaign_id: string | null;
  expected_value: string | null;
  received_at: string | null;
  internal_notes: string | null;
  rm_remark: string | null;
  lg_remark: string | null;
  has_store_location: boolean | null;
  store_name: string | null;
  store_address: string | null;
  store_pincode: string | null;
  store_city: string | null;
  store_state: string | null;
  carpet_area: string | null;
  frontage: string | null;
  carpet_area_sqft: string | null;
  frontage_ft: string | null;
  ownership: string | null;
  investment_capacity: string | null;
  existing_business: string | null;
  expected_opening: string | null;
  gst_number: string | null;
  pan_number: string | null;
  drug_licence_number: string | null;
  fssai_number: string | null;
  entity_type: string | null;
  aadhaar_number: string | null;
  nearest_coco_store: string | null;
  signage_status: string | null;
  security_deposit: string | null;
  opening_stock: string | null;
  margin_slab: string | null;
  credit_limit_requested: string | null;
  credit_category: string | null;
  payment_terms: string | null;
  payment_days: number | null;
  target_go_live: string | null;
  push_status: string;
  onboarding_app_id: string | null;
  pushed_at: string | null;
  call_attempt_count: number;
  last_call_outcome: string | null;
  last_call_at: string | null;
  is_deleted: boolean;
  created_by: string | null;
  updated_by: string | null;
  created_at: string;
  updated_at: string;
  owner_name: string | null;
  // Which security tier currently owns this lead - the only reliable way
  // the frontend can tell "already with Field Sales" apart from "still with
  // Call Center" (sendToField deliberately never changes status - see
  // lead-call-center-service.ts), so it can hide an action that would
  // otherwise just 422.
  owner_role: string | null;
  // Computed live (DUPLICATE_LEAD_JOIN), not stored: the oldest other active
  // lead with the same mobile number. Only the queries that join it carry it.
  duplicate_of_lead_id?: string | null;
  duplicate_of_full_name?: string | null;
  duplicate_of_lead_number?: number | null;
  // Mirrors isLeadInOwnerScope - true when this user can actually act on the
  // lead (Call/Email/Teams/WhatsApp/Edit/Qualify/etc.), false when they can
  // only look at it (e.g. a Call Center rep's read-only lead_shares grant
  // after handing it to Field Sales - see shareLeadBackToSender). Always
  // present (both getLeadById and listLeadsForUser select it), never
  // optional like the two below.
  in_owner_scope: boolean;
  field_queue_since?: Date | null;
  field_queue_reason?: string | null;
  has_overdue_activity?: boolean;
  next_activity_due_at?: string | null;
}

export interface LeadConsentInput {
  captured?: boolean;
  method?: string;
  purposes?: string;
  evidenceRef?: string;
  notes?: string;
}

export interface CreateLeadInput {
  // Customer tab
  fullName: string;
  contactName?: string;
  profession?: string;
  startDate?: string;
  qualifiedPerson?: string;
  financialStatus?: string;
  // Internal-only override, read by createLead below - NOT a key the public
  // create/update API accepts (createLeadSchema has no status field), so a
  // real HTTP request's validated body can never carry this through. Exists
  // purely so trusted server-side callers (today, only test fixtures that
  // need to seed a lead already sitting at a specific stage) can skip
  // straight past the normal New/FLC default without going through every
  // real lifecycle action.
  status?: string;
  prospectStatus?: string;
  category?: string;
  ownerId?: string;
  salesTeamId?: string;
  leadScore?: number;

  // Contact tab
  phone?: string;
  altPhone?: string;
  email?: string;
  website?: string;
  preferredLanguage?: string;
  pincode?: string;
  zoneId?: string;
  stateId?: string;
  districtId?: string;
  areaId?: string;
  addressLine1?: string;
  addressLine2?: string;
  territory?: string;

  // Inquiry tab
  companyName?: string;
  source?: string;
  inquiryCategory?: string;
  inquirySource?: string;
  captureChannel?: string;
  utmTags?: string;
  campaignId?: string;
  expectedValue?: number;
  receivedAt?: string;
  internalNotes?: string;
  rmRemark?: string;
  lgRemark?: string;

  // Store tab
  hasStoreLocation?: boolean;
  storeName?: string;
  storeAddress?: string;
  storePincode?: string;
  storeCity?: string;
  storeState?: string;
  carpetArea?: number;
  frontage?: number;
  ownership?: string;
  investmentCapacity?: number;
  existingBusiness?: string;
  expectedOpening?: string;
  gstNumber?: string;
  panNumber?: string;
  drugLicenceNumber?: string;
  fssaiNumber?: string;

  // FOFO onboarding handoff
  entityType?: string;
  aadhaarNumber?: string;
  nearestCocoStore?: string;
  signageStatus?: string;
  securityDeposit?: number;
  openingStock?: number;
  marginSlab?: string;
  creditLimitRequested?: number;
  creditCategory?: string;
  paymentTerms?: number;
  targetGoLive?: string;

  // Consent tab
  consent?: LeadConsentInput;
}

export interface ListLeadsFilters {
  status?: string;
  opportunityReady?: boolean;
  ownerId?: string;
  zoneId?: string;
  stateId?: string;
  districtId?: string;
  areaId?: string;
  search?: string;
  category?: string;
  source?: string;
  overdueOnly?: boolean;
  highScoreOnly?: boolean;
  unassignedOnly?: boolean;
  // Sent to Field Sales, waiting for an admin/manager to pick a field person.
  fieldQueueOnly?: boolean;
  // Active leads sharing a mobile number with another active lead.
  duplicatesOnly?: boolean;
  // When the lead actually came into the CRM (created_at) - plain calendar
  // dates (YYYY-MM-DD), inclusive on both ends.
  createdFrom?: string;
  createdTo?: string;
  // Flips the list from "active leads" to "archived leads" - the two are
  // deliberately never mixed together in one result set, matching how the
  // Archived toggle on the Leads page works (one view or the other, not both
  // interleaved).
  archived?: boolean;
  page: number;
  limit: number;
}

// Same "good score" threshold already established for the green tier in
// utils/lead-format.ts's scoreColor on the frontend - reused here rather
// than inventing a second, different number for the same concept.
const HIGH_SCORE_THRESHOLD = 70;

// The names behind a lead's location ids, for every lead the API returns.
function locationNameColumns(alias: string): string {
  return `(SELECT name FROM states WHERE id = ${alias}.state_id) AS state_name,
          (SELECT name FROM districts WHERE id = ${alias}.district_id) AS city_name,
          (SELECT name FROM areas WHERE id = ${alias}.area_id) AS area_name`;
}

function toPublicLead(row: LeadRow) {
  return {
    id: row.id,
    leadNumber: row.lead_number,
    fullName: row.full_name,
    contactName: row.contact_name,
    profession: row.profession,
    startDate: row.start_date,
    qualifiedPerson: row.qualified_person,
    financialStatus: row.financial_status,
    status: row.status,
    prospectStatus: row.prospect_status,
    category: row.category,
    ownerId: row.owner_id,
    salesTeamId: row.sales_team_id,
    leadScore: row.lead_score === null ? null : Number(row.lead_score),
    phone: row.phone,
    altPhone: row.alt_phone,
    welcomeMessageSent: row.welcome_message_sent ?? false,
    email: row.email,
    website: row.website,
    preferredLanguage: row.preferred_language,
    pincode: row.pincode,
    zoneId: row.zone_id,
    stateId: row.state_id,
    districtId: row.district_id,
    areaId: row.area_id,
    stateName: row.state_name ?? null,
    cityName: row.city_name ?? null,
    areaName: row.area_name ?? null,
    addressLine1: row.address_line1,
    addressLine2: row.address_line2,
    territory: row.territory,
    companyName: row.company_name,
    source: row.source,
    inquiryCategory: row.inquiry_category,
    inquirySource: row.inquiry_source,
    captureChannel: row.capture_channel,
    utmTags: row.utm_tags,
    campaignId: row.campaign_id,
    expectedValue: row.expected_value === null ? null : Number(row.expected_value),
    receivedAt: row.received_at,
    internalNotes: row.internal_notes,
    rmRemark: row.rm_remark,
    lgRemark: row.lg_remark,
    hasStoreLocation: row.has_store_location,
    storeName: row.store_name,
    storeAddress: row.store_address,
    storePincode: row.store_pincode,
    storeCity: row.store_city,
    storeState: row.store_state,
    carpetArea: row.carpet_area_sqft === null ? null : Number(row.carpet_area_sqft),
    frontage: row.frontage_ft === null ? null : Number(row.frontage_ft),
    ownership: row.ownership,
    investmentCapacity: row.investment_capacity === null ? null : Number(row.investment_capacity),
    existingBusiness: row.existing_business,
    expectedOpening: row.expected_opening,
    gstNumber: row.gst_number,
    panNumber: row.pan_number,
    drugLicenceNumber: row.drug_licence_number,
    fssaiNumber: row.fssai_number,
    entityType: row.entity_type,
    aadhaarNumber: row.aadhaar_number,
    nearestCocoStore: row.nearest_coco_store,
    signageStatus: row.signage_status,
    securityDeposit: row.security_deposit === null ? null : Number(row.security_deposit),
    openingStock: row.opening_stock === null ? null : Number(row.opening_stock),
    marginSlab: row.margin_slab,
    creditLimitRequested: row.credit_limit_requested === null ? null : Number(row.credit_limit_requested),
    creditCategory: row.credit_category,
    paymentTerms: row.payment_days,
    targetGoLive: row.target_go_live,
    pushStatus: row.push_status,
    onboardingAppId: row.onboarding_app_id,
    pushedAt: row.pushed_at,
    callAttemptCount: row.call_attempt_count,
    lastCallOutcome: row.last_call_outcome,
    lastCallAt: row.last_call_at,
    createdBy: row.created_by,
    updatedBy: row.updated_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ownerName: row.owner_name,
    ownerRole: row.owner_role,
    duplicateOfLeadId: row.duplicate_of_lead_id ?? null,
    duplicateOfFullName: row.duplicate_of_full_name ?? undefined,
    duplicateOfLeadNumber: row.duplicate_of_lead_number ?? undefined,
    inOwnerScope: row.in_owner_scope,
    // Sent to Field Sales but nobody covers its pincode or city - waiting
    // for an admin/manager to pick a field person.
    fieldQueueSince: row.field_queue_since ?? null,
    fieldQueueReason: row.field_queue_reason ?? null,
    hasOverdueActivity: row.has_overdue_activity ?? undefined,
    nextActivityDueAt: row.next_activity_due_at ?? null,
  };
}

// Admin-only exception, added deliberately (not the blanket "admin sees
// everything" bypass this file's other comments warn against): an
// unassigned lead (owner_id IS NULL) can never match Rule A/B for anyone,
// Admin is a global role, not a node in the reporting chain - two admin
// accounts in different branches of the org (or with no manager relationship
// to each other at all) must still see the exact same company-wide data, not
// just whatever happens to sit in their own subtree. Unconditional for any
// requesting user whose role is admin, not scoped to unassigned leads only -
// checked inline via the requesting user's real role, no new parameter, so
// every existing caller of these functions picks it up automatically and
// stays consistent (list and detail can never disagree, since both read this
// same clause).
const UNASSIGNED_ADMIN_CLAUSE = `
  OR EXISTS (SELECT 1 FROM users ru WHERE ru.id = $1 AND ru.role = 'admin')
`;

// Client-confirmed, explicit: every active Call Center Executive can look up
// ANY lead at any time, for its entire lifetime - not just while it's still
// New/FLC/SLC (that's TIER_TEAMMATE_CLAUSE above, which ALSO grants real
// owner-scope/action rights while a lead is still on the Call Center floor).
// This one is read-only visibility ONLY - deliberately part of
// isLeadVisibleToUser/global search, never isLeadInOwnerScope, so a Call
// Center Executive can see what happened to a lead that's since gone to
// Field Sales or been Converted, but can't call/edit/qualify it any more
// once it's left their floor. Exported so global-search-service.ts's own
// copy of this visibility logic stays in sync instead of silently drifting.
export const CALL_CENTER_UNIVERSAL_VISIBILITY_CLAUSE = `
  OR EXISTS (SELECT 1 FROM users ru WHERE ru.id = $1 AND ru.role = 'call_center')
`;

export async function isLeadVisibleToUser(leadId: string, userId: string): Promise<boolean> {
  const result = await pool.query(
    `${SUBTREE_CTE}
     SELECT 1 FROM leads l
     WHERE l.id = $2
       AND l.is_deleted = false
       AND (
         l.owner_id IN (SELECT id FROM subtree)
         OR EXISTS (SELECT 1 FROM lead_shares ls WHERE ls.lead_id = l.id AND ls.shared_with_user_id = $1)
         ${UNASSIGNED_ADMIN_CLAUSE}
         ${TIER_TEAMMATE_CLAUSE}
         ${CALL_CENTER_UNIVERSAL_VISIBILITY_CLAUSE}
       )`,
    [userId, leadId]
  );
  return (result.rowCount ?? 0) > 0;
}

// Narrower than isLeadVisibleToUser: true only when the lead's owner is in
// the requesting user's own subtree (Rule A). Deliberately excludes
// lead_shares (Rule B) - a lead shared with someone grants them visibility
// only, not the right to update/delete/share it further. Used by the
// mutating operations below; isLeadVisibleToUser remains the check for
// read-only access (getLeadById, listLeadShares, getLeadConsent).
export async function isLeadInOwnerScope(leadId: string, userId: string): Promise<boolean> {
  const result = await pool.query(
    `${SUBTREE_CTE}
     SELECT 1 FROM leads l
     WHERE l.id = $2
       AND l.is_deleted = false
       AND (
         l.owner_id IN (SELECT id FROM subtree)
         ${UNASSIGNED_ADMIN_CLAUSE}
         ${TIER_TEAMMATE_CLAUSE}
       )`,
    [userId, leadId]
  );
  return (result.rowCount ?? 0) > 0;
}

// Builds column/placeholder/value triples from a { column: value } map,
// skipping any key whose value is undefined - avoids manual $N counting,
// which is easy to get wrong on a wide table like this one.
function buildInsert(fieldMap: Record<string, unknown>): { columns: string[]; placeholders: string[]; values: unknown[] } {
  const columns: string[] = [];
  const placeholders: string[] = [];
  const values: unknown[] = [];

  for (const [column, value] of Object.entries(fieldMap)) {
    if (value !== undefined) {
      columns.push(column);
      values.push(value);
      placeholders.push(`$${values.length}`);
    }
  }

  return { columns, placeholders, values };
}

// When the creator doesn't explicitly pick an owner, try to auto-assign the
// lead instead of defaulting it to themselves, by the state+category
// assignment_rules table. (Field Sales coverage is by location - a person's
// states/cities/areas -> pincodes, see lead-call-center-service.ts - not by
// the old free-text territory name, which no longer assigns anything.)
async function resolveAutoAssignee(input: CreateLeadInput, creatorId: string): Promise<string> {

  if (input.stateId) {
    const ruleMatch = await pool.query<{ assigned_user_id: string }>(
      // Skips a rule whose person has since been deactivated - a lead
      // auto-assigned to someone who can no longer log in just disappears.
      `SELECT ar.assigned_user_id FROM assignment_rules ar
       JOIN users u ON u.id = ar.assigned_user_id AND u.is_active = true
       WHERE ar.state_id = $1 AND ar.is_active = true AND (ar.category = $2 OR ar.category IS NULL)
       ORDER BY ar.category IS NULL ASC
       LIMIT 1`,
      [input.stateId, input.category ?? null]
    );
    if (ruleMatch.rows.length > 0) {
      return ruleMatch.rows[0].assigned_user_id;
    }
  }

  return creatorId;
}

// The two calling-tier stages a marketing lead walks through before
// reaching the existing Qualified stage, worked by every active Call Center
// Executive (see resolveTierAssignee below - no team split any more).
// Exported so lead-call-center-service.ts's escalation actions and the bulk-import path
// share one real source of truth instead of each hardcoding these strings.
// A third tier (TLC) was removed before any real lead or employee ever
// reached it - SLC is now the last calling tier before Qualified.
export const FLC_STAGE = "FLC";
export const SLC_STAGE = "SLC";
// The Source given to a lead a field person adds themselves (shown in the
// Source filter and reports next to website / QR / bulk import).
export const FIELD_SELF_SOURCED = "Field (self-sourced)";

// Lead sharing across the whole Call Center floor: any active Call Center
// Executive can see and work any lead still at New/FLC/SLC, not just the one
// person it happens to be assigned to. This is what lets a teammate cover
// someone else's leads on a day they're out, without reassigning ownership
// (the owner stays recorded as whoever it was originally given to; who
// actually worked it shows up correctly in the activity log via created_by/
// assigned_to, which already records the real actor, never the owner).
// Client-confirmed, explicit: EVERY active Call Center Executive can see and
// work ANY lead still at New, FLC, or SLC - there is no FLC/SLC team split
// any more (removed by explicit request; see resolveTierAssignee, and
// UserFormWizard.tsx no longer offers a Sales team field for this role). A
// freshly imported or manually created batch is visible to the whole Call
// Center floor immediately, however it was created.
//
// Client-confirmed, explicit: a Qualified lead also stays on the whole Call
// Center floor until it is actually sent to Field Sales - whoever qualified
// it (often an Admin) must not pull it out of every Call Center queue.
// sendToField never changes status, only owner, so "still on the floor"
// means Qualified with an owner who is not a Field Sales employee ('agent').
const TIER_TEAMMATE_CLAUSE = `
  OR (
    (
      l.status IN ('New', '${FLC_STAGE}', '${SLC_STAGE}')
      OR (
        l.status = 'Qualified'
        AND NOT EXISTS (SELECT 1 FROM users ou WHERE ou.id = l.owner_id AND ou.role = 'agent')
      )
    )
    AND EXISTS (SELECT 1 FROM users ru WHERE ru.id = $1 AND ru.role = 'call_center')
  )
`;

// A Field Sales Executive's own Leads list is a curated "ready to work"
// view, not Call Center's raw queue - a lead still sitting at New/FLC/SLC
// (never called yet, or still mid-qualification) stays out of it until it
// actually reaches Qualified or any stage beyond. The one exception is a
// lead the field rep added themselves via their own "New lead" button
// (starts at 'New', owned by its own creator) - hiding someone's own
// just-added lead the instant they create it would be a confusing
// regression, so a self-created lead always stays visible regardless of
// stage. A no-op for every other role: admin/manager/call_center keep
// seeing every stage, since working the raw stages is Call Center's job.
const AGENT_WORKED_STAGE_CLAUSE = `(
  NOT EXISTS (SELECT 1 FROM users ru WHERE ru.id = $1 AND ru.role = 'agent')
  OR l.created_by = $1
  OR l.status NOT IN ('New', '${FLC_STAGE}', '${SLC_STAGE}')
)`;

// Least-loaded round robin across EVERY active Call Center Executive - no
// team filter any more (the FLC/SLC team split was removed by explicit
// client request). A fresh FLC-bound lead actually starts at 'New', not
// 'FLC', until someone clicks "FLC" to start working it - so FLC's own
// workload count includes both statuses, otherwise round robin would never
// see today's real backlog and degrade into a coin flip. SLC has no such
// pre-stage; a lead only ever reaches it via an explicit escalation, so its
// count stays exact. Returns null when there's no active Call Center
// Executive at all - the lead is left unassigned rather than thrown away,
// same as every other "nobody matched" case in this file; it's still
// reachable afterward via the existing admin-sees-unassigned-leads rule.
export async function resolveTierAssignee(stage: string): Promise<string | null> {
  const workloadStatuses = stage === FLC_STAGE ? [FLC_STAGE, "New"] : [stage];
  const result = await pool.query<{ id: string }>(
    `SELECT u.id
     FROM users u
     WHERE u.role = 'call_center' AND u.is_active = true
     ORDER BY (
       SELECT COUNT(*) FROM leads l WHERE l.owner_id = u.id AND l.status = ANY($1) AND l.is_deleted = false
     ) ASC, random()
     LIMIT 1`,
    [workloadStatuses]
  );
  return result.rows[0]?.id ?? null;
}

// Resolves the bulk-import "Call Center Executive" column (an email) to an
// active Call Center Executive's id - case-insensitive, since spreadsheet
// data is never reliably cased. A typo'd/inactive/wrong-role email returns
// null rather than throwing, so that row just falls back to round robin
// like a blank cell would (client-confirmed: no reason to fail a whole
// import row over one bad email).
export async function resolveCallCenterExecutiveByEmail(email: string): Promise<string | null> {
  const result = await pool.query<{ id: string }>(
    "SELECT id FROM users WHERE LOWER(email) = LOWER($1) AND role = 'call_center' AND is_active = true",
    [email.trim()]
  );
  return result.rows[0]?.id ?? null;
}

// Distinct territory values actually in use across leads, for the
// Territory filter dropdown - territory is free text, not a managed list,
// so this is the closest thing to "the territories that exist" today.
export async function listDistinctTerritories(): Promise<string[]> {
  const result = await pool.query<{ territory: string }>(
    "SELECT DISTINCT territory FROM leads WHERE territory IS NOT NULL AND territory <> '' ORDER BY territory ASC"
  );
  return result.rows.map((row) => row.territory);
}

// One active lead per mobile number. A lead stops counting once it reaches
// one of the two terminal outcomes - a Converted or Closed Lost lead is a
// finished relationship, so a fresh inquiry from the same number later (e.g.
// the same owner opening a second franchise) is a genuinely new lead.
const TERMINAL_LEAD_STATUSES = ["Converted", "Closed Lost"];
const TERMINAL_STATUS_SQL = TERMINAL_LEAD_STATUSES.map((s) => `'${s}'`).join(", ");

// leads.phone_key is the stored SQL twin of last10Digits (a generated
// column with its own index, model.ts), so every match below is a plain
// indexed equality instead of re-computing the number on every row - which
// made the Duplicates count compare every lead with every other lead.

// Another active lead with the same mobile number as `alias`, oldest first.
function activeTwinCondition(alias: string, twin: string): string {
  return `${twin}.is_deleted = false AND ${twin}.id <> ${alias}.id
    AND ${twin}.status NOT IN (${TERMINAL_STATUS_SQL})
    AND ${alias}.status NOT IN (${TERMINAL_STATUS_SQL})
    AND length(${alias}.phone_key) = 10
    AND ${twin}.phone_key = ${alias}.phone_key`;
}

// The "Possible duplicate" tag: computed live, so it covers duplicates
// created before the block existed and clears itself once one of the pair is
// closed, converted or archived. Selects dl.id/full_name/lead_number.
const duplicateLeadJoin = (alias: string) => `
  LEFT JOIN LATERAL (
    SELECT dl.id, dl.full_name, dl.lead_number FROM leads dl
    WHERE ${activeTwinCondition(alias, "dl")}
    ORDER BY dl.created_at ASC
    LIMIT 1
  ) dl ON true`;
const DUPLICATE_LEAD_COLUMNS =
  "dl.id AS duplicate_of_lead_id, dl.full_name AS duplicate_of_full_name, dl.lead_number AS duplicate_of_lead_number";

// Backs the Leads page's "Duplicates" chip - the clean-up list for pairs
// that already exist.
const HAS_DUPLICATE_CONDITION = `EXISTS (SELECT 1 FROM leads d WHERE ${activeTwinCondition("l", "d")})`;

export interface ActiveLeadMatch {
  id: string;
  fullName: string;
  leadNumber: number | null;
  status: string;
  ownerName: string | null;
}

type Queryable = Pick<PoolClient, "query">;

async function findActiveLead(whereSql: string, value: string, excludeLeadId?: string, db: Queryable = pool): Promise<ActiveLeadMatch | null> {
  const result = await db.query<{ id: string; full_name: string; lead_number: number | null; status: string; owner_name: string | null }>(
    `SELECT l.id, l.full_name, l.lead_number, l.status, u.name AS owner_name
     FROM leads l
     LEFT JOIN users u ON u.id = l.owner_id
     WHERE l.is_deleted = false
       AND l.status NOT IN (${TERMINAL_STATUS_SQL})
       AND ${whereSql}
       AND ($2::uuid IS NULL OR l.id <> $2)
     ORDER BY l.created_at ASC
     LIMIT 1`,
    [value, excludeLeadId ?? null]
  );
  const row = result.rows[0];
  if (!row) return null;
  return { id: row.id, fullName: row.full_name, leadNumber: row.lead_number, status: row.status, ownerName: row.owner_name };
}

async function findActiveLeadByPhone(phone: string, excludeLeadId?: string, db: Queryable = pool): Promise<ActiveLeadMatch | null> {
  const normalized = last10Digits(phone);
  if (normalized.length < 10) return null;
  return findActiveLead("l.phone_key = $1", normalized, excludeLeadId, db);
}

async function findActiveLeadByEmail(email: string, excludeLeadId?: string): Promise<ActiveLeadMatch | null> {
  const normalized = email.trim().toLowerCase();
  if (!normalized) return null;
  return findActiveLead("lower(trim(l.email)) = $1", normalized, excludeLeadId);
}

function describeMatch(match: ActiveLeadMatch): string {
  const label = match.leadNumber ? `Lead #${match.leadNumber} - ${match.fullName}` : match.fullName;
  return `${label} (${match.status}, ${match.ownerName ? `with ${match.ownerName}` : "unassigned"})`;
}

// 409, with the same field-error shape as a 422 so the lead form puts the
// message right under the Phone field.
function duplicatePhoneError(match: ActiveLeadMatch): ApiError {
  const message = `This mobile number already belongs to ${describeMatch(match)}. Open that lead instead of creating a new one.`;
  return new ApiError(409, message, { phone: [message] });
}

// Live check behind the lead form: mobile matches block saving, email
// matches only warn (a family or a business can share one email).
export async function checkLeadDuplicates(input: { phone?: string; email?: string; excludeLeadId?: string }) {
  const [phone, email] = await Promise.all([
    input.phone ? findActiveLeadByPhone(input.phone, input.excludeLeadId) : null,
    input.email ? findActiveLeadByEmail(input.email, input.excludeLeadId) : null,
  ]);
  return { phone, email };
}

// A website/QR visitor whose number is already an active lead: no second
// lead - the enquiry is logged on the existing lead's History instead, so
// whoever already works it sees it.
async function recordRepeatInquiry(match: ActiveLeadMatch, input: CreateLeadInput, ipAddress: string | null | undefined, db: Queryable) {
  const details = [
    `Via: ${input.inquirySource ?? input.source ?? "unknown source"}`,
    input.fullName && input.fullName !== match.fullName ? `Name given: ${input.fullName}` : null,
    input.email ? `Email: ${input.email}` : null,
    input.addressLine1 ? `City / pin code: ${input.addressLine1}` : null,
    input.internalNotes ? `Message: ${input.internalNotes}` : null,
  ].filter(Boolean);
  await recordAuditEvent({
    entityType: "lead",
    entityId: match.id,
    entityLabel: match.fullName,
    action: "repeat_inquiry",
    summary: `Repeat enquiry from the same mobile number - ${match.fullName}`,
    oldValue: null,
    newValue: details.join("\n"),
    actorId: null,
    actorName: null,
    ipAddress,
  }, db);
}

// Used to route an inbound WhatsApp reply to the right lead. Unlike
// findActiveLeadByPhone above, this matches a lead regardless of status - a
// Converted or Closed Lost lead's contact can still text back, and it
// should still land somewhere. When more than one lead shares the number
// (an old finished lead plus a new one, or duplicates from before the
// one-active-lead-per-number block), the most recently updated one wins.
export async function findLeadIdByPhone(phone: string): Promise<string | null> {
  const normalized = last10Digits(phone);
  if (normalized.length < 10) return null;

  const result = await pool.query<{ id: string }>(
    `SELECT id FROM leads
     WHERE is_deleted = false
       AND phone_key = $1
     ORDER BY updated_at DESC
     LIMIT 1`,
    [normalized]
  );
  return result.rows[0]?.id ?? null;
}

export interface CreateLeadOptions {
  // Set only by the marketing-sourced entry points (bulk import, public
  // website form, QR campaign) - never by the manual "Create Lead" form a
  // field rep fills in themselves, which keeps today's instant-assign
  // behavior unchanged. A caller-supplied ownerId (e.g. a website source's
  // configured default owner) still wins over this, same as it already
  // bypasses resolveAutoAssignee below - an admin wiring a specific owner
  // into a campaign is a deliberate fast lane, not something this should
  // override.
  requiresQualification?: boolean;
  // Only meaningful alongside requiresQualification - used by the Call
  // Center workspace's own "Add lead" action (lead-call-center-service.ts's
  // createOwnQueueLead), where the agent logging this contact mid-call is
  // who should work it next, not whoever round-robin would hand it to.
  // Every other requiresQualification caller (bulk import, website form, QR
  // campaign) leaves this unset and keeps the round-robin behavior.
  assignToCreator?: boolean;
  // Set only by bulkImportLeads - a welcome WhatsApp blast on a 500-row
  // import is not wanted, unlike every other (single-lead) entry point this
  // function serves (manual form, Call Center's own queue lead, QR capture,
  // website capture), which all leave this unset and get the real send.
  skipWelcomeMessage?: boolean;
  // Set only by bulkImportLeads - it sends one "N new leads" alert per owner
  // at the end instead of one alert per row.
  skipAssignmentAlert?: boolean;
  // When the mobile number already belongs to an active lead:
  // "block" (default) - 409, pointing at the existing lead (manual form, Call
  //   Center "Add lead", bulk import - which reports the row as skipped).
  // "attach" - public website/QR forms, where nobody can act on an error: no
  //   new lead, the enquiry is logged on the existing lead and that lead is
  //   returned.
  onDuplicatePhone?: "block" | "attach";
  // Shown in the lead's History "created" entry (e.g. "bulk import") for
  // entry points capture_channel doesn't already describe.
  createdVia?: string;
}

export async function createLead(
  input: CreateLeadInput,
  creatorId: string,
  ipAddress?: string | null,
  options?: CreateLeadOptions
) {
  // Location checked and completed first (pincode -> area, city, state from
  // the India Post data; an unknown pincode is refused), so everything
  // below - including the state-based assignment rules - sees the real one.
  if (hasLocationInput(input)) {
    const loc = await resolveLeadLocation(input as LeadLocationInput);
    input = {
      ...input,
      pincode: loc.pincode ?? undefined,
      areaId: loc.areaId ?? undefined,
      districtId: loc.districtId ?? undefined,
      stateId: loc.stateId ?? undefined,
    };
  }

  // Who it goes to is worked out first (read-only lookups), so the
  // transaction below holds one connection briefly and never waits on another.
  const { ownerId, status, fieldSourced } = await resolveStartingOwner(input, creatorId, options);
  // Where it came from, for reports: a field person's own lead.
  if (fieldSourced && !input.source?.trim()) input = { ...input, source: FIELD_SELF_SOURCED };

  // The duplicate check, the lead, its consent and their History entries all
  // happen in one transaction. The per-number lock makes two people saving
  // the same mobile number at the same moment take turns, so the second one
  // sees the first one's lead instead of slipping past the check.
  const phoneKey = input.phone ? last10Digits(input.phone) : "";
  const client = await pool.connect();
  let existing: ActiveLeadMatch | null = null;
  let lead: LeadRow | null = null;
  try {
    await client.query("BEGIN");
    if (phoneKey.length === 10) {
      await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`lead-phone:${phoneKey}`]);
      existing = await findActiveLeadByPhone(phoneKey, undefined, client);
    }
    if (existing) {
      if (options?.onDuplicatePhone !== "attach") throw duplicatePhoneError(existing);
      await recordRepeatInquiry(existing, input, ipAddress, client);
    } else {
      lead = await insertLead(client, input, creatorId, ownerId, status, ipAddress, options?.createdVia);
    }
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }

  if (existing) return getLeadById(existing.id, creatorId, { skipVisibilityCheck: true });
  const saved = lead as LeadRow;

  // Fire-and-forget, after the lead is committed: sendWelcomeMessageForLead
  // never throws (it logs its own failures), so a WhatsApp outage never fails
  // lead creation, and nobody waits on WhatsApp's response time.
  // welcome_message_sent only flips true on a real confirmed send.
  if (saved.phone && !options?.skipWelcomeMessage) {
    const leadId = saved.id;
    whatsappService
      .sendWelcomeMessageForLead(leadId, saved.phone, saved.full_name, creatorId)
      .then((sent) => (sent ? pool.query("UPDATE leads SET welcome_message_sent = true WHERE id = $1", [leadId]) : undefined))
      .catch((err) => console.error(`Welcome message bookkeeping failed for lead ${leadId}:`, err));
  }

  // Tells the owner a new lead is theirs - unless they typed it in themselves.
  // A website/QR enquiry always alerts: nobody typed it in.
  const fromPublicForm = saved.capture_channel === "website" || saved.capture_channel === "qr";
  if (!options?.skipAssignmentAlert && saved.owner_id && (saved.owner_id !== creatorId || fromPublicForm)) {
    await notifyNewLeadOwner({
      leadId: saved.id,
      leadName: saved.full_name,
      ownerId: saved.owner_id,
      creatorId,
      captureChannel: saved.capture_channel,
    });
  }

  return toPublicLead(saved);
}

async function resolveStartingOwner(
  input: CreateLeadInput,
  creatorId: string,
  options?: CreateLeadOptions
): Promise<{ ownerId: string | null; status: string | undefined; fieldSourced: boolean }> {
  let ownerId: string | null;
  let fieldSourced = false;
  // input.status is only ever non-undefined for a trusted internal caller
  // (see CreateLeadInput's own comment on that field) - every real
  // HTTP-driven create omits it and gets the computed default below.
  let status = input.status;
  if (options?.requiresQualification && input.ownerId === undefined) {
    // Every new lead starts at 'New' - however it was created (Call Center's
    // own "Add lead", bulk import, website form, QR campaign). The stages
    // then go New -> FLC -> SLC -> Qualified -> Send to Field Sales, and
    // "Start FLC" is always a deliberate click, never an automatic landing
    // spot (client rule). assignToCreator only decides the owner: a lead a
    // Call Center agent adds stays in their own queue.
    ownerId = options.assignToCreator ? creatorId : await resolveTierAssignee(FLC_STAGE);
    status = status ?? "New";
  } else {
    ownerId = input.ownerId ?? (await resolveAutoAssignee(input, creatorId));
    // A lead typed in that starts with a field person - they added it
    // themselves, or an admin/manager gave it straight to one - is already
    // in Field Sales: the call center's New -> FLC -> SLC calling rounds
    // don't apply, so it starts Qualified (a deal can be created at once;
    // the location is asked for then). Leads from the call center, website,
    // QR codes and imports (requiresQualification) keep the normal path.
    if (!options?.requiresQualification && status === undefined && ownerId) {
      const owner = await pool.query<{ role: string }>("SELECT role FROM users WHERE id = $1", [ownerId]);
      if (owner.rows[0]?.role === "agent") {
        status = "Qualified";
        fieldSourced = ownerId === creatorId;
      }
    }
  }
  return { ownerId, status, fieldSourced };
}

async function insertLead(
  db: Queryable,
  input: CreateLeadInput,
  creatorId: string,
  ownerId: string | null,
  status: string | undefined,
  ipAddress?: string | null,
  createdVia?: string
): Promise<LeadRow> {
  const { columns, placeholders, values } = buildInsert({
    full_name: input.fullName,
    contact_name: input.contactName,
    profession: input.profession,
    start_date: input.startDate,
    qualified_person: input.qualifiedPerson,
    financial_status: input.financialStatus,
    // 'New' (capital N) matches pipeline_stages' real key for this stage -
    // the Title-Case value the Leads list's Stage filter and the
    // Dashboard's status breakdown group/filter by. A marketing lead
    // defaults to the FLC stage instead (set above), not 'New'.
    status: status ?? "New",
    prospect_status: input.prospectStatus,
    category: input.category,
    owner_id: ownerId,
    sales_team_id: input.salesTeamId,
    lead_score: input.leadScore,
    phone: input.phone,
    alt_phone: input.altPhone,
    email: input.email,
    website: input.website,
    preferred_language: input.preferredLanguage,
    pincode: input.pincode,
    zone_id: input.zoneId,
    state_id: input.stateId,
    district_id: input.districtId,
    area_id: input.areaId,
    address_line1: input.addressLine1,
    address_line2: input.addressLine2,
    territory: input.territory,
    company_name: input.companyName,
    source: input.source,
    inquiry_category: input.inquiryCategory,
    inquiry_source: input.inquirySource,
    capture_channel: input.captureChannel,
    utm_tags: input.utmTags,
    campaign_id: input.campaignId,
    expected_value: input.expectedValue,
    received_at: input.receivedAt,
    internal_notes: input.internalNotes,
    rm_remark: input.rmRemark,
    lg_remark: input.lgRemark,
    has_store_location: input.hasStoreLocation,
    store_name: input.storeName,
    store_address: input.storeAddress,
    store_pincode: input.storePincode,
    store_city: input.storeCity,
    store_state: input.storeState,
    carpet_area_sqft: input.carpetArea,
    frontage_ft: input.frontage,
    ownership: input.ownership,
    investment_capacity: input.investmentCapacity,
    existing_business: input.existingBusiness,
    expected_opening: input.expectedOpening,
    gst_number: input.gstNumber,
    pan_number: input.panNumber,
    drug_licence_number: input.drugLicenceNumber,
    fssai_number: input.fssaiNumber,
    entity_type: input.entityType,
    aadhaar_number: input.aadhaarNumber,
    nearest_coco_store: input.nearestCocoStore,
    signage_status: input.signageStatus,
    security_deposit: input.securityDeposit,
    opening_stock: input.openingStock,
    margin_slab: input.marginSlab,
    credit_limit_requested: input.creditLimitRequested,
    credit_category: input.creditCategory,
    payment_days: input.paymentTerms,
    target_go_live: input.targetGoLive,
    created_by: creatorId,
    updated_by: creatorId,
  });

  const result = await db.query<LeadRow>(
    `INSERT INTO leads (${columns.join(", ")}) VALUES (${placeholders.join(", ")}) RETURNING *, ${locationNameColumns("leads")}`,
    values
  );

  const lead = result.rows[0];

  // The first entry in the lead's History: who created it, how, at which
  // stage and for whom. Website/QR leads have no person behind them, so
  // they're shown as System.
  const isPublicForm = lead.capture_channel === "website" || lead.capture_channel === "qr";
  const via = lead.capture_channel === "website" ? "the website form" : lead.capture_channel === "qr" ? "a QR code" : createdVia;
  const ownerName = ownerId ? (await db.query<{ name: string }>("SELECT name FROM users WHERE id = $1", [ownerId])).rows[0]?.name : null;
  await recordAuditEvent({
    entityType: "lead",
    entityId: lead.id,
    entityLabel: lead.full_name,
    action: "created",
    summary: `created this lead${via ? ` via ${via}` : ""}`,
    oldValue: null,
    newValue: `${lead.status} · ${ownerName ?? "Unassigned"}`,
    actorId: isPublicForm ? null : creatorId,
    ipAddress,
  }, db);

  if (input.consent) {
    const captured = input.consent.captured ?? false;
    await db.query(
      `INSERT INTO consents (lead_id, captured, method, purposes, evidence_ref, notes, captured_at, status)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [
        lead.id,
        captured,
        input.consent.method ?? null,
        input.consent.purposes ?? null,
        input.consent.evidenceRef ?? null,
        input.consent.notes ?? null,
        captured ? new Date() : null,
        captured ? "captured" : "pending",
      ]
    );

    if (captured) {
      await recordAuditEvent({
        entityType: "consent",
        entityId: lead.id,
        entityLabel: lead.full_name,
        action: "consent_granted",
        summary: `Consent granted - ${lead.full_name}`,
        oldValue: null,
        newValue: input.consent.purposes ?? "Unspecified purpose",
        actorId: creatorId,
        ipAddress,
      }, db);
    }
  }

  return lead;
}

export interface BulkImportResult {
  created: number;
  skipped: { row: number; reason: string }[];
  errors: { row: number; message: string }[];
}

const MAX_BULK_IMPORT_ROWS = 5000;

// "560 048" -> "560048"; "560048.0" (Excel number cell) -> "560048".
export function cleanImportedPincode(value: string): string {
  return value.replace(/\s+/g, "").replace(/^(\d{6})\.0+$/, "$1");
}

// Reuses createLead for every row rather than re-implementing
// auto-assignment, the insert, or the duplicate-phone check - one call per
// row keeps each row's own write atomic (createLead's single INSERT) while
// letting one bad row get reported and skipped without aborting the rest
// of the batch. The only addition here is a within-this-file duplicate
// guard (same last10Digits used everywhere else), since two rows in the
// same spreadsheet can share a phone number in a way createLead's
// one-row-at-a-time duplicate check can't see on its own.
export async function bulkImportLeads(rows: Record<string, unknown>[], creatorId: string): Promise<BulkImportResult> {
  if (rows.length > MAX_BULK_IMPORT_ROWS) {
    throw new ApiError(422, `This file has ${rows.length} rows - the max is ${MAX_BULK_IMPORT_ROWS} per import`);
  }

  const result: BulkImportResult = { created: 0, skipped: [], errors: [] };
  const seenPhones = new Set<string>();
  // How many new leads each person got - one alert each at the end.
  const countsByOwner = new Map<string, number>();

  for (let i = 0; i < rows.length; i++) {
    const rowNumber = i + 2; // +1 for 1-indexing, +1 for the header row the frontend stripped off

    // Checked separately, ahead of the schema - a missing fullName is by
    // far the most common bad row (an empty cell under the mapped column),
    // and zod's default "expected string, received undefined" for a wholly
    // absent key reads like an internal error, not an actionable message.
    const fullName = rows[i].fullName;
    if (typeof fullName !== "string" || !fullName.trim()) {
      result.errors.push({ row: rowNumber, message: "Full name is required" });
      continue;
    }

    const parsed = bulkImportRowSchema.safeParse(rows[i]);
    if (!parsed.success) {
      result.errors.push({ row: rowNumber, message: parsed.error.issues[0]?.message ?? "Invalid row" });
      continue;
    }
    const row = parsed.data;

    // Spreadsheet pincodes often come as "560 048" or "560048.0" (a number
    // cell) - cleaned here. Still not 6 digits -> say which value, so a wrong
    // column picked for Pincode is obvious at once.
    if (row.pincode) {
      const pin = cleanImportedPincode(row.pincode);
      if (!/^\d{6}$/.test(pin)) {
        result.errors.push({ row: rowNumber, message: `Pincode "${row.pincode}" isn't a 6-digit pincode - check the Pincode column` });
        continue;
      }
      row.pincode = pin;
    }

    try {
      if (row.phone) {
        const normalized = last10Digits(row.phone);
        if (normalized.length === 10 && seenPhones.has(normalized)) {
          result.skipped.push({ row: rowNumber, reason: "Duplicate phone number within this file" });
          continue;
        }
        if (normalized.length === 10) seenPhones.add(normalized);
      }

      // A row can hand-pick a starting owner via the "Call Center Executive"
      // column (by email) - resolved here, not trusted as a raw id, and
      // falls back to the normal round-robin (ownerId left undefined) if the
      // email is blank or doesn't match an active Call Center Executive.
      // Either way the lead still lands on 'New' and stays visible to the
      // whole Call Center floor - see TIER_TEAMMATE_CLAUSE.
      const assignedOwnerId = row.assignedToEmail
        ? await resolveCallCenterExecutiveByEmail(row.assignedToEmail)
        : null;
      // Store the clean 10-digit form whenever one can be read, so these
      // leads match the format the Edit form requires instead of blocking
      // every later edit until someone retypes the number.
      const created = await createLead(
        { ...row, phone: cleanImportedMobile(row.phone), altPhone: cleanImportedMobile(row.altPhone), ownerId: assignedOwnerId ?? undefined },
        creatorId,
        undefined,
        { requiresQualification: true, skipWelcomeMessage: true, skipAssignmentAlert: true, createdVia: "bulk import" }
      );
      result.created++;
      if (created.ownerId && created.ownerId !== creatorId) {
        countsByOwner.set(created.ownerId, (countsByOwner.get(created.ownerId) ?? 0) + 1);
      }
    } catch (err) {
      if (err instanceof ApiError && err.statusCode === 409) {
        result.skipped.push({ row: rowNumber, reason: err.message });
      } else {
        result.errors.push({ row: rowNumber, message: err instanceof ApiError ? err.message : "Failed to import this row" });
      }
    }
  }

  await notifyLeadsBulkAssigned({ countsByOwner, actorId: creatorId, how: "from a bulk import" });
  return result;
}

// Backs the Source filter dropdown - real distinct values actually sitting
// on leads today, not a hardcoded guess list that'd drift from whatever's
// really been imported/typed. Unions two separate columns on purpose: a
// lead's source lives in `source` if it came through bulk import, or in
// `inquiry_source` if it came from the manual New Lead form / website / QR
// (see the matching comment on the filter condition above and
// getLeadSourceROI's own note on this same split) - so every real value,
// whichever column it landed in, shows up as one option here. Alphabetical,
// not by frequency - a filter list should be easy to scan, not reordering
// itself as counts change.
export async function getDistinctLeadSources(): Promise<string[]> {
  const result = await pool.query<{ value: string }>(
    `SELECT DISTINCT value FROM (
       SELECT source AS value FROM leads WHERE source IS NOT NULL AND source <> '' AND is_deleted = false
       UNION
       SELECT inquiry_source AS value FROM leads WHERE inquiry_source IS NOT NULL AND inquiry_source <> '' AND is_deleted = false
     ) t ORDER BY value ASC`
  );
  return result.rows.map((r) => r.value);
}

// Backs "My queue"'s own second section in CallCenterPage.tsx - without
// this, the moment a Call Center rep sends their last lead to Field Sales,
// their queue goes completely blank with no trace of what they'd actually
// handled, which read as the work having vanished rather than finished.
// lead_shares rows created by shareLeadBackToSender (lead-call-center-
// service.ts) are exactly "a lead that's left the Call Center floor" -
// nothing else writes that table for that reason today, so querying it
// directly needs no new column or flag. Each row still comes back with
// in_owner_scope: false (real, not assumed - computed the same way
// getLeadById does), since a rep can revisit these but never act on them
// again.
//
// Client-confirmed, explicit: every active Call Center Executive can look up
// ANY lead that's ever left the floor, not just the ones they personally
// handed off themselves - see CALL_CENTER_UNIVERSAL_VISIBILITY_CLAUSE's own
// comment. Scoped to call_center specifically (via the EXISTS check below)
// rather than broadened for every requester, so Admin/Manager keep seeing
// only their own personal hand-offs here, same as before - they already have
// full company-wide visibility through the normal Leads page, this section
// has never been their real workspace.
export async function listLeadsHandedOffByUser(requestingUserId: string) {
  const result = await pool.query<LeadRow>(
    `${SUBTREE_CTE}
     SELECT l.*, u.name AS owner_name, u.role AS owner_role, ${locationNameColumns("l")},
       ${DUPLICATE_LEAD_COLUMNS},
       (COALESCE(l.owner_id IN (SELECT id FROM subtree), false) ${UNASSIGNED_ADMIN_CLAUSE}) AS in_owner_scope
     FROM leads l
     LEFT JOIN users u ON u.id = l.owner_id
     ${duplicateLeadJoin("l")}
     WHERE l.is_deleted = false
       AND EXISTS (
         SELECT 1 FROM lead_shares ls
         WHERE ls.lead_id = l.id
           AND (
             ls.shared_with_user_id = $1
             OR EXISTS (SELECT 1 FROM users ru WHERE ru.id = $1 AND ru.role = 'call_center')
           )
       )
     ORDER BY l.updated_at DESC`,
    [requestingUserId]
  );
  return result.rows.map(toPublicLead);
}

// skipVisibilityCheck is a narrow, opt-in escape hatch for callers that have
// already made their own admin-sees-everything decision (see
// fofo-onboarding-service.ts's getHandoff). Every other caller is
// unaffected - the option defaults to off.
export async function getLeadById(
  leadId: string,
  requestingUserId: string,
  options?: { skipVisibilityCheck?: boolean }
) {
  if (!options?.skipVisibilityCheck) {
    const visible = await isLeadVisibleToUser(leadId, requestingUserId);
    if (!visible) {
      throw new ApiError(403, "You do not have access to this lead");
    }
  }

  const result = await pool.query<LeadRow>(
    `${SUBTREE_CTE}
     SELECT l.*, u.name AS owner_name, u.role AS owner_role, ${locationNameColumns("l")},
       ${DUPLICATE_LEAD_COLUMNS},
       -- Mirrors isLeadInOwnerScope exactly (same subtree membership +
       -- unassigned-admin clause) - the frontend's signal for "can I
       -- actually act on this lead" (Call/Email/Teams/WhatsApp/Edit), as
       -- opposed to merely being able to see it via a lead_shares grant.
       -- See smartflo-service.ts's initiateCallForLead for why that
       -- distinction exists at all.
       (COALESCE(l.owner_id IN (SELECT id FROM subtree), false) ${UNASSIGNED_ADMIN_CLAUSE} ${TIER_TEAMMATE_CLAUSE}) AS in_owner_scope
     FROM leads l
     LEFT JOIN users u ON u.id = l.owner_id
     ${duplicateLeadJoin("l")}
     WHERE l.id = $2 AND l.is_deleted = false`,
    [requestingUserId, leadId]
  );
  if (result.rows.length === 0) {
    throw new ApiError(404, "Lead not found");
  }

  return toPublicLead(result.rows[0]);
}

// Shared by listLeadsForUser (paginated, for the Leads page) and
// listLeadsForExport (unpaginated, for the Export button) - one place that
// decides what a filter means, so "Export" always matches exactly whatever
// the admin currently has filtered on screen instead of a second, drifting
// implementation of the same rules.
function buildLeadFilterConditions(
  requestingUserId: string,
  filters: Omit<ListLeadsFilters, "page" | "limit">
): { conditions: string[]; params: unknown[] } {
  const conditions: string[] = [filters.archived ? "l.is_deleted = true" : "l.is_deleted = false"];
  const params: unknown[] = [requestingUserId];

  conditions.push(`(
    l.owner_id IN (SELECT id FROM subtree)
    OR EXISTS (SELECT 1 FROM lead_shares ls WHERE ls.lead_id = l.id AND ls.shared_with_user_id = $1)
    ${UNASSIGNED_ADMIN_CLAUSE}
    ${TIER_TEAMMATE_CLAUSE}
  )`);
  conditions.push(AGENT_WORKED_STAGE_CLAUSE);

  if (filters.opportunityReady) {
    // Same rule convertLeadToOpportunity enforces: the lead has been handed
    // to Field Sales (its owner is a Field Sales Executive), whatever stage
    // it is at - and it isn't closed as lost.
    conditions.push(`EXISTS (SELECT 1 FROM users ou WHERE ou.id = l.owner_id AND ou.role = 'agent') AND l.status <> 'Closed Lost'`);
  }
  if (filters.status) {
    // Comma-separated accepted too (e.g. "New,FLC,SLC") - lets a caller like
    // the Call Center queue fetch every tier stage it cares about in one
    // request instead of one full paginated fetch per stage. A plain single
    // value still works exactly as before (ANY over a one-element array).
    params.push(filters.status.split(","));
    conditions.push(`l.status = ANY($${params.length})`);
  }
  if (filters.ownerId) {
    params.push(filters.ownerId);
    conditions.push(`l.owner_id = $${params.length}`);
  }
  if (filters.zoneId) {
    params.push(filters.zoneId);
    conditions.push(`l.zone_id = $${params.length}`);
  }
  if (filters.stateId) {
    params.push(filters.stateId);
    conditions.push(`l.state_id = $${params.length}`);
  }
  if (filters.districtId) {
    params.push(filters.districtId);
    conditions.push(`l.district_id = $${params.length}`);
  }
  if (filters.areaId) {
    params.push(filters.areaId);
    conditions.push(`l.area_id = $${params.length}`);
  }
  if (filters.search) {
    params.push(`%${filters.search}%`);
    const idx = params.length;
    conditions.push(`(l.full_name ILIKE $${idx} OR l.company_name ILIKE $${idx} OR l.phone ILIKE $${idx})`);
  }
  if (filters.category) {
    params.push(filters.category);
    conditions.push(`l.category = $${params.length}`);
  }
  if (filters.source) {
    // Two separate columns hold "where did this lead come from" depending
    // on how it was created - `source` (bulk import only) and
    // `inquiry_source` (the manual New Lead form, website, QR - see
    // getLeadSourceROI's own comment on this same split). A value picked
    // from the filter dropdown can legitimately live in either one
    // depending on the lead, so both are checked rather than just one.
    params.push(filters.source);
    conditions.push(`(l.source = $${params.length} OR l.inquiry_source = $${params.length})`);
  }
  if (filters.overdueOnly) {
    conditions.push(
      `EXISTS (SELECT 1 FROM activities a WHERE a.lead_id = l.id AND a.is_deleted = false AND a.due_date < now() AND a.status <> 'completed')`
    );
  }
  if (filters.highScoreOnly) {
    params.push(HIGH_SCORE_THRESHOLD);
    conditions.push(`l.lead_score >= $${params.length}`);
  }
  if (filters.unassignedOnly) {
    conditions.push(`l.owner_id IS NULL`);
  }
  if (filters.fieldQueueOnly) {
    conditions.push(`l.field_queue_since IS NOT NULL`);
  }
  if (filters.duplicatesOnly) {
    conditions.push(HAS_DUPLICATE_CONDITION);
  }
  // Calendar-date bounds on created_at (not a timestamp range) - createdTo's
  // own day counts in full, so "filter to 2 Nov" doesn't quietly exclude
  // everything created after midnight that day.
  if (filters.createdFrom) {
    params.push(filters.createdFrom);
    conditions.push(`l.created_at >= $${params.length}::date`);
  }
  if (filters.createdTo) {
    params.push(filters.createdTo);
    conditions.push(`l.created_at < ($${params.length}::date + INTERVAL '1 day')`);
  }

  return { conditions, params };
}

export async function listLeadsForUser(requestingUserId: string, filters: ListLeadsFilters) {
  const { conditions, params } = buildLeadFilterConditions(requestingUserId, filters);
  const whereClause = conditions.join(" AND ");

  const limit = filters.limit;
  const offset = (filters.page - 1) * filters.limit;
  const listParams = [...params, limit, offset];

  // The total (for "X of Y" and paging) and the page itself run at the same
  // time, not one after the other.
  const [countResult, result] = await Promise.all([
    pool.query<{ count: string }>(`${SUBTREE_CTE} SELECT COUNT(*) FROM leads l WHERE ${whereClause}`, params),
    pool.query<LeadRow>(
    `${SUBTREE_CTE}
     SELECT l.*, u.name AS owner_name, u.role AS owner_role, ${locationNameColumns("l")},
       ${DUPLICATE_LEAD_COLUMNS},
       EXISTS (
         SELECT 1 FROM activities a
         WHERE a.lead_id = l.id AND a.is_deleted = false AND a.due_date < now() AND a.status <> 'completed'
       ) AS has_overdue_activity,
       (
         SELECT MIN(a.due_date) FROM activities a
         WHERE a.lead_id = l.id AND a.is_deleted = false AND a.due_date IS NOT NULL AND a.status <> 'completed'
       ) AS next_activity_due_at,
       (COALESCE(l.owner_id IN (SELECT id FROM subtree), false) ${UNASSIGNED_ADMIN_CLAUSE} ${TIER_TEAMMATE_CLAUSE}) AS in_owner_scope
     FROM leads l
     LEFT JOIN users u ON u.id = l.owner_id
     ${duplicateLeadJoin("l")}
     WHERE ${whereClause}
     ORDER BY ${filters.duplicatesOnly ? "l.phone_key, l.created_at ASC" : "l.created_at DESC"}
     LIMIT $${listParams.length - 1} OFFSET $${listParams.length}`,
      listParams
    ),
  ]);

  return { leads: result.rows.map(toPublicLead), total: Number(countResult.rows[0].count) };
}

export interface ExportLeadRow {
  id: string;
  leadNumber: number;
  fullName: string;
  contactName: string | null;
  phone: string | null;
  altPhone: string | null;
  email: string | null;
  pincode: string | null;
  website: string | null;
  // Only when the lead is with a Call Center Executive - fills the import
  // template's "Call Center Executive (email)" column, so an exported file
  // can be re-imported unchanged.
  callCenterExecutiveEmail: string | null;
  companyName: string | null;
  category: string | null;
  status: string;
  source: string | null;
  territory: string | null;
  expectedValue: number | null;
  ownerId: string | null;
  ownerName: string | null;
  ownerRole: string | null;
  ownerTeamName: string | null;
  createdAt: string;
  updatedAt: string;
  internalNotes: string | null;
  rmRemark: string | null;
  lgRemark: string | null;
}

interface ExportLeadQueryRow {
  id: string;
  lead_number: number;
  full_name: string;
  contact_name: string | null;
  phone: string | null;
  alt_phone: string | null;
  email: string | null;
  pincode: string | null;
  website: string | null;
  owner_email: string | null;
  company_name: string | null;
  category: string | null;
  status: string;
  source: string | null;
  inquiry_source: string | null;
  territory: string | null;
  expected_value: string | null;
  owner_id: string | null;
  owner_name: string | null;
  owner_role: string | null;
  owner_team_name: string | null;
  created_at: string;
  updated_at: string;
  internal_notes: string | null;
  rm_remark: string | null;
  lg_remark: string | null;
}

// Mirrors bulkImportLeads' own MAX_BULK_IMPORT_ROWS precedent (5000) - a
// clear 422 asking the admin to narrow their filters, rather than silently
// truncating the file or hanging on an unbounded query/export.
const MAX_EXPORT_ROWS = 20000;

// Same filter rules as listLeadsForUser (via the shared
// buildLeadFilterConditions above), but every matching row at once, no
// pagination - "Export" always matches exactly what's currently filtered on
// the Leads page. owner_team_name (not selected by the paginated list) is
// what lets the export's own owner-trail reconstruction (lead-export-service.ts)
// tell "owner is call_center on FLC Team" apart from "...on SLC Team".
export async function listLeadsForExport(
  requestingUserId: string,
  filters: Omit<ListLeadsFilters, "page" | "limit">
): Promise<ExportLeadRow[]> {
  const { conditions, params } = buildLeadFilterConditions(requestingUserId, filters);
  const whereClause = conditions.join(" AND ");

  const countResult = await pool.query<{ count: string }>(`${SUBTREE_CTE} SELECT COUNT(*) FROM leads l WHERE ${whereClause}`, params);
  const total = Number(countResult.rows[0].count);
  if (total > MAX_EXPORT_ROWS) {
    throw new ApiError(422, `This export would include ${total} leads - narrow your filters to ${MAX_EXPORT_ROWS} or fewer and try again`);
  }

  const result = await pool.query<ExportLeadQueryRow>(
    `${SUBTREE_CTE}
     SELECT l.id, l.lead_number, l.full_name, l.contact_name, l.phone, l.alt_phone, l.email, l.pincode, l.website,
       l.company_name, l.category, l.status, u.email AS owner_email,
       COALESCE(l.source, l.inquiry_source) AS source, l.inquiry_source, l.territory, l.expected_value,
       l.owner_id, u.name AS owner_name, u.role AS owner_role,
       -- A person can sit on several teams (user_sales_teams).
       (SELECT string_agg(t.name, ', ' ORDER BY t.name) FROM user_sales_teams ust JOIN sales_teams t ON t.id = ust.sales_team_id WHERE ust.user_id = u.id) AS owner_team_name,
       l.created_at, l.updated_at, l.internal_notes, l.rm_remark, l.lg_remark
     FROM leads l
     LEFT JOIN users u ON u.id = l.owner_id
     WHERE ${whereClause}
     ORDER BY l.lead_number ASC`,
    params
  );

  return result.rows.map((row) => ({
    id: row.id,
    leadNumber: row.lead_number,
    fullName: row.full_name,
    contactName: row.contact_name,
    phone: row.phone,
    altPhone: row.alt_phone,
    email: row.email,
    pincode: row.pincode,
    website: row.website,
    callCenterExecutiveEmail: row.owner_role === "call_center" ? row.owner_email : null,
    companyName: row.company_name,
    category: row.category,
    status: row.status,
    source: row.source,
    territory: row.territory,
    expectedValue: row.expected_value === null ? null : Number(row.expected_value),
    ownerId: row.owner_id,
    ownerName: row.owner_name,
    ownerRole: row.owner_role,
    ownerTeamName: row.owner_team_name,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    internalNotes: row.internal_notes,
    rmRemark: row.rm_remark,
    lgRemark: row.lg_remark,
  }));
}

// Real per-bucket counts for the Leads quick-filter chips (My leads /
// Unassigned / Overdue / FOFO / High score), computed in one query via
// conditional aggregation over the exact same authorization scope
// listLeadsForUser uses - not six separate round trips, and never a second,
// looser visibility rule. "Unassigned" (owner_id IS NULL) reads 0 for
// everyone except admin: for anyone else the subtree/shared condition can
// never match a NULL owner_id, by definition - admin is the one deliberate,
// narrow exception (UNASSIGNED_ADMIN_CLAUSE above), so unassigned leads are
// still manageable by someone instead of permanently invisible to all.
export async function getQuickFilterCounts(requestingUserId: string) {
  const result = await pool.query<{
    all: string;
    my_leads: string;
    unassigned: string;
    overdue: string;
    fofo: string;
    high_score: string;
    duplicates: string;
    field_queue: string;
  }>(
    `${SUBTREE_CTE}
     SELECT
       COUNT(*) AS all,
       COUNT(*) FILTER (WHERE l.owner_id = $1) AS my_leads,
       COUNT(*) FILTER (WHERE l.owner_id IS NULL) AS unassigned,
       COUNT(*) FILTER (
         WHERE EXISTS (SELECT 1 FROM activities a WHERE a.lead_id = l.id AND a.is_deleted = false AND a.due_date < now() AND a.status <> 'completed')
       ) AS overdue,
       COUNT(*) FILTER (WHERE l.category = 'FOFO') AS fofo,
       COUNT(*) FILTER (WHERE l.lead_score >= $2) AS high_score,
       COUNT(*) FILTER (WHERE ${HAS_DUPLICATE_CONDITION}) AS duplicates,
       COUNT(*) FILTER (WHERE l.field_queue_since IS NOT NULL) AS field_queue
     FROM leads l
     WHERE l.is_deleted = false
       AND (
         l.owner_id IN (SELECT id FROM subtree)
         OR EXISTS (SELECT 1 FROM lead_shares ls WHERE ls.lead_id = l.id AND ls.shared_with_user_id = $1)
         ${UNASSIGNED_ADMIN_CLAUSE}
         ${TIER_TEAMMATE_CLAUSE}
       )
       AND ${AGENT_WORKED_STAGE_CLAUSE}`,
    [requestingUserId, HIGH_SCORE_THRESHOLD]
  );

  const row = result.rows[0];
  return {
    all: Number(row.all),
    myLeads: Number(row.my_leads),
    unassigned: Number(row.unassigned),
    overdue: Number(row.overdue),
    fofo: Number(row.fofo),
    highScore: Number(row.high_score),
    duplicates: Number(row.duplicates),
    fieldQueue: Number(row.field_queue),
  };
}

// Every plain, directly-editable lead field gets its own readable label here
// so a change to it shows up in History - this is what the client explicitly
// asked for ("whatever changes we do for a lead... needs to be visible in
// the history"), not just the handful of fields (category/status/owner/
// notes) that already had dedicated tracking below. Deliberately excludes:
// status/category/owner_id (already produce their own, more specific
// history entries further down - double-logging them here would show the
// same change twice), internal_notes/rm_remark/lg_remark (same reason, via
// the noteFields loop below), and every raw foreign-key id column
// (sales_team_id/zone_id/state_id/district_id/area_id/
// campaign_id) - showing "a1b2c3d4-... -> e5f6..." in History is worse than
// not tracking it at all; resolving those to real names is real further
// work, not something to fake here.
const FIELD_AUDIT_LABELS: Partial<Record<keyof LeadRow, string>> = {
  full_name: "Full name",
  contact_name: "Contact name",
  profession: "Profession",
  start_date: "Start date",
  qualified_person: "Qualified person",
  financial_status: "Financial status",
  welcome_message_sent: "Welcome message sent",
  prospect_status: "Prospect status",
  lead_score: "Lead score",
  phone: "Phone",
  alt_phone: "Alternate phone",
  email: "Email",
  website: "Website",
  preferred_language: "Preferred language",
  // pincode: logged with the rest of the location as one entry (see the
  // "updated the location" event in updateLead).
  address_line1: "Address line 1",
  address_line2: "Address line 2",
  territory: "Territory",
  company_name: "Company name",
  source: "Source",
  inquiry_category: "Inquiry category",
  inquiry_source: "Inquiry source",
  capture_channel: "Capture channel",
  utm_tags: "UTM tags",
  expected_value: "Expected value",
  received_at: "Received at",
  has_store_location: "Has store location",
  store_name: "Store name",
  store_address: "Store address",
  store_pincode: "Store pincode",
  store_city: "Store city",
  store_state: "Store state",
  carpet_area: "Carpet area",
  frontage: "Frontage",
  carpet_area_sqft: "Carpet area",
  frontage_ft: "Frontage",
  ownership: "Ownership",
  investment_capacity: "Investment capacity",
  existing_business: "Existing business",
  expected_opening: "Expected opening",
  gst_number: "GST number",
  pan_number: "PAN number",
  drug_licence_number: "Drug licence number",
  fssai_number: "FSSAI number",
  entity_type: "Entity type",
  aadhaar_number: "Aadhaar number",
  nearest_coco_store: "Nearest COCO store",
  signage_status: "Signage status",
  security_deposit: "Security deposit",
  opening_stock: "Opening stock",
  margin_slab: "Margin slab",
  credit_limit_requested: "Credit limit requested",
  credit_category: "Credit category",
  payment_terms: "Payment terms",
  payment_days: "Payment days",
  target_go_live: "Target go-live",
};

// Plain string/number/boolean columns only - render cleanly as a before/
// after Tag pair in HistoryTab.tsx's default AuditEntry branch. true/false
// shown as Yes/No, same as how LeadFormDrawer itself labels a boolean field
// on screen, not the raw JS value.
function formatAuditFieldValue(value: unknown): string | null {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value === "boolean") return value ? "Yes" : "No";
  return String(value);
}

export async function updateLead(
  leadId: string,
  // Widened beyond the public schema's own Partial<CreateLeadInput> on
  // purpose: status isn't a key the HTTP create/update endpoints accept
  // (see lead-validator.ts), but the dedicated lifecycle actions in
  // lead-call-center-service.ts (startFlc/escalateToSlc/qualifyLead/
  // sendToField) call this same function directly with an internal-only
  // { status } to actually perform their transition - that must keep
  // working, since this one function is also where the combined
  // status+owner "escalated" history entry and the auto-create-customer-
  // on-Converted side effect both live.
  updates: Partial<CreateLeadInput> & { status?: string },
  requestingUserId: string,
  ipAddress?: string | null,
  // Why the owner changed, written so it reads after the actor's name in
  // History ("sent this lead to Field Sales - Covers pincode 560048 · 3
  // open leads"). Without it, the generic reassignment line is used.
  options?: { ownerChangeSummary?: string }
) {
  const inScope = await isLeadInOwnerScope(leadId, requestingUserId);
  if (!inScope) {
    throw new ApiError(403, "You do not have access to this lead");
  }

  // Full row, not just a handful of columns - captured before the UPDATE
  // runs because the generic dynamic-SET approach here never reads the old
  // row otherwise (unlike updateUser's manager_id change, which already does
  // this same before/after read for manager_change_log). Every plain field
  // edit (name, email, phone, address, ...) now gets its own History entry
  // via the generic FIELD_AUDIT_LABELS loop further down, not just the
  // handful of fields (category/status/owner/notes) that already had
  // dedicated tracking - this is what the full row read is for.
  const beforeResult = await pool.query<LeadRow>("SELECT * FROM leads WHERE id = $1", [leadId]);
  const before = beforeResult.rows[0] ?? null;

  // Any location field sent -> the whole location is re-checked and
  // completed, starting from what's saved (so sending just a new pincode
  // re-derives its area, city and state; the pincode always wins).
  if (before && hasLocationInput(updates)) {
    const sent = updates as LeadLocationInput;
    const explicit = new Set((["pincode", "areaId", "districtId", "stateId"] as const).filter((k) => sent[k] !== undefined));
    const loc = await resolveLeadLocation(
      {
        pincode: sent.pincode !== undefined ? sent.pincode : before.pincode,
        areaId: sent.areaId !== undefined ? sent.areaId : before.area_id,
        districtId: sent.districtId !== undefined ? sent.districtId : before.district_id,
        stateId: sent.stateId !== undefined ? sent.stateId : before.state_id,
      },
      explicit
    );
    updates = { ...updates, ...(loc as unknown as Partial<CreateLeadInput>) };
  }

  // Same one-active-lead-per-number rule as createLead, checked only when
  // the number really changes - so editing other fields of an older
  // duplicate pair (from before this rule) is never blocked.
  const statusAfter = updates.status ?? before?.status;
  if (
    updates.phone &&
    last10Digits(updates.phone) !== last10Digits(before?.phone ?? "") &&
    statusAfter &&
    !TERMINAL_LEAD_STATUSES.includes(statusAfter)
  ) {
    const existing = await findActiveLeadByPhone(updates.phone, leadId);
    if (existing) throw duplicatePhoneError(existing);
  }

  const fieldMap: Record<string, unknown> = {
    full_name: updates.fullName,
    contact_name: updates.contactName,
    profession: updates.profession,
    start_date: updates.startDate,
    qualified_person: updates.qualifiedPerson,
    financial_status: updates.financialStatus,
    status: updates.status,
    prospect_status: updates.prospectStatus,
    category: updates.category,
    owner_id: updates.ownerId,
    sales_team_id: updates.salesTeamId,
    lead_score: updates.leadScore,
    phone: updates.phone,
    alt_phone: updates.altPhone,
    email: updates.email,
    website: updates.website,
    preferred_language: updates.preferredLanguage,
    pincode: updates.pincode,
    zone_id: updates.zoneId,
    state_id: updates.stateId,
    district_id: updates.districtId,
    area_id: updates.areaId,
    address_line1: updates.addressLine1,
    address_line2: updates.addressLine2,
    territory: updates.territory,
    company_name: updates.companyName,
    source: updates.source,
    inquiry_category: updates.inquiryCategory,
    inquiry_source: updates.inquirySource,
    capture_channel: updates.captureChannel,
    utm_tags: updates.utmTags,
    campaign_id: updates.campaignId,
    expected_value: updates.expectedValue,
    received_at: updates.receivedAt,
    internal_notes: updates.internalNotes,
    rm_remark: updates.rmRemark,
    lg_remark: updates.lgRemark,
    has_store_location: updates.hasStoreLocation,
    store_name: updates.storeName,
    store_address: updates.storeAddress,
    store_pincode: updates.storePincode,
    store_city: updates.storeCity,
    store_state: updates.storeState,
    carpet_area_sqft: updates.carpetArea,
    frontage_ft: updates.frontage,
    ownership: updates.ownership,
    investment_capacity: updates.investmentCapacity,
    existing_business: updates.existingBusiness,
    expected_opening: updates.expectedOpening,
    gst_number: updates.gstNumber,
    pan_number: updates.panNumber,
    drug_licence_number: updates.drugLicenceNumber,
    fssai_number: updates.fssaiNumber,
    entity_type: updates.entityType,
    aadhaar_number: updates.aadhaarNumber,
    nearest_coco_store: updates.nearestCocoStore,
    signage_status: updates.signageStatus,
    security_deposit: updates.securityDeposit,
    opening_stock: updates.openingStock,
    margin_slab: updates.marginSlab,
    credit_limit_requested: updates.creditLimitRequested,
    credit_category: updates.creditCategory,
    payment_days: updates.paymentTerms,
    target_go_live: updates.targetGoLive,
  };

  const setClauses: string[] = [];
  const params: unknown[] = [];

  for (const [column, value] of Object.entries(fieldMap)) {
    if (value !== undefined) {
      params.push(value);
      setClauses.push(`${column} = $${params.length}`);
    }
  }

  if (setClauses.length === 0) {
    return getLeadById(leadId, requestingUserId);
  }

  // Handed to a field person (by any path - Send to Field Sales, Reassign, or
  // the edit form's owner field) = no longer waiting for one.
  if (updates.ownerId) {
    params.push(updates.ownerId);
    const ownerIdx = params.length;
    const toField = `EXISTS (SELECT 1 FROM users fu WHERE fu.id = $${ownerIdx} AND fu.role = 'agent')`;
    setClauses.push(`field_queue_since = CASE WHEN ${toField} THEN NULL ELSE field_queue_since END`);
    setClauses.push(`field_queue_reason = CASE WHEN ${toField} THEN NULL ELSE field_queue_reason END`);
  }

  params.push(requestingUserId);
  setClauses.push(`updated_by = $${params.length}`);
  params.push(new Date());
  setClauses.push(`updated_at = $${params.length}`);

  // Own placeholder (not reusing updated_by's) purely for readability - this
  // one feeds the in_owner_scope computation below, a different purpose
  // than attributing the edit.
  params.push(requestingUserId);
  const scopeUserIdx = params.length;

  params.push(leadId);
  const leadIdIdx = params.length;

  // Computing in_owner_scope here (not just leaving it to the next
  // getLeadById/listLeadsForUser read) matters specifically for sendToField/
  // reassignLead - both return this exact object straight to the frontend,
  // and an ownership-changing update is exactly the moment the caller's own
  // in_owner_scope can flip from true to false (e.g. a Call Center rep
  // handing a lead to Field Sales loses owner-scope on their own very next
  // action). Same mirror of isLeadInOwnerScope as getLeadById/
  // listLeadsForUser use.
  // The UPDATE's own RETURNING only ever had leads' own columns - owner_name/
  // owner_role/duplicate_of_full_name/duplicate_of_lead_number (all joined
  // columns toPublicLead expects, same as getLeadById's own query builds
  // them) came back undefined from here, on every single updateLead call,
  // not just an owner change. Harmless as long as the caller re-fetches
  // afterward (the old frontend's full-page reload masked it completely),
  // but sendToField/reassignLead/qualifyLead/escalateToSlc/startFlc all
  // return this object directly to the frontend as the real, current lead -
  // a caller that (correctly) trusts that response instead of re-fetching
  // would show a just-reassigned lead as "Owner: Unassigned" with its old
  // action button still enabled. Added via a writable CTE (not folded into
  // the UPDATE's own RETURNING, which can't reach other tables) so the
  // existing in_owner_scope computation above - deliberately narrower than
  // isLeadVisibleToUser's, see this function's own comment on why - stays
  // exactly as it is.
  const result = await pool.query<LeadRow>(
    `WITH RECURSIVE subtree AS (
       SELECT id FROM users WHERE id = $${scopeUserIdx}
       UNION
       SELECT u.id FROM users u INNER JOIN subtree s ON u.manager_id = s.id
     ),
     updated AS (
       UPDATE leads SET ${setClauses.join(", ")} WHERE id = $${leadIdIdx}
       RETURNING *, (
         COALESCE(owner_id IN (SELECT id FROM subtree), false)
         OR EXISTS (SELECT 1 FROM users ru WHERE ru.id = $${scopeUserIdx} AND ru.role = 'admin')
       ) AS in_owner_scope
     )
     SELECT updated.*, u.name AS owner_name, u.role AS owner_role, ${locationNameColumns("updated")},
       ${DUPLICATE_LEAD_COLUMNS}
     FROM updated
     LEFT JOIN users u ON u.id = updated.owner_id
     ${duplicateLeadJoin("updated")}`,
    params
  );
  const after = result.rows[0];

  if (before) {
    if (updates.category !== undefined && updates.category !== before.category) {
      await recordAuditEvent({
        entityType: "lead",
        entityId: leadId,
        entityLabel: after.full_name,
        action: "category_changed",
        summary: `Category changed - ${after.full_name}`,
        oldValue: before.category,
        newValue: after.category,
        actorId: requestingUserId,
        ipAddress,
      });
    }

    // Internal Notes/RM Remark/LG Remark (LeadFormDrawer's "Visible only to
    // your team" section) are plain mutable text with no change-log of their
    // own, unlike everything else in the lead's History - this is what gives
    // them one going forward, each field its own event so the History tab
    // can show exactly which note changed, by whom, and when.
    const noteFields: { key: "internalNotes" | "rmRemark" | "lgRemark"; column: "internal_notes" | "rm_remark" | "lg_remark"; action: string; label: string }[] = [
      { key: "internalNotes", column: "internal_notes", action: "internal_notes_updated", label: "Internal notes" },
      { key: "rmRemark", column: "rm_remark", action: "rm_remark_updated", label: "RM remark" },
      { key: "lgRemark", column: "lg_remark", action: "lg_remark_updated", label: "LG remark" },
    ];
    for (const field of noteFields) {
      if (updates[field.key] !== undefined && updates[field.key] !== before[field.column]) {
        await recordAuditEvent({
          entityType: "lead",
          entityId: leadId,
          entityLabel: after.full_name,
          action: field.action,
          summary: `${field.label} updated - ${after.full_name}`,
          oldValue: before[field.column],
          newValue: after[field.column],
          actorId: requestingUserId,
          ipAddress,
        });
      }
    }

    const statusChanged = updates.status !== undefined && updates.status !== before.status;
    const ownerChanged = updates.ownerId !== undefined && updates.ownerId !== before.owner_id;

    // Owner names resolved once, up front, since both the combined entry
    // below and the owner-only entry further down need them - was
    // previously only looked up inside the owner block, duplicating this
    // query if a combined entry needed it too.
    let oldOwnerName = "Unassigned";
    let newOwnerName = "Unassigned";
    if (ownerChanged) {
      const ownerIds = [before.owner_id, updates.ownerId].filter((id): id is string => id !== null);
      const namesResult = ownerIds.length
        ? await pool.query<{ id: string; name: string }>("SELECT id, name FROM users WHERE id = ANY($1)", [ownerIds])
        : { rows: [] as { id: string; name: string }[] };
      const nameById = new Map(namesResult.rows.map((r) => [r.id, r.name]));
      oldOwnerName = before.owner_id ? nameById.get(before.owner_id) ?? "Unassigned" : "Unassigned";
      newOwnerName = updates.ownerId ? nameById.get(updates.ownerId) ?? "Unassigned" : "Unassigned";
    }

    // A single action (today, only escalateTier - FLC->SLC) that changes
    // both stage and owner together gets one combined history
    // entry instead of two separate ones that happened to fire at the same
    // moment - "Lead stage changed" immediately followed by "Salesperson
    // reassigned" read like two unrelated events when they were actually
    // one. Anything that changes only one of the two (a plain status edit,
    // Send to Field Sales, Reassign) keeps its own existing single entry
    // below, unaffected.
    if (statusChanged && ownerChanged) {
      await recordAuditEvent({
        entityType: "lead",
        entityId: leadId,
        entityLabel: after.full_name,
        action: "escalated",
        summary: `Escalated - ${after.full_name}`,
        oldValue: `${before.status} · ${oldOwnerName}`,
        newValue: `${after.status} · ${newOwnerName}`,
        actorId: requestingUserId,
        ipAddress,
      });
    } else if (statusChanged) {
      await recordAuditEvent({
        entityType: "lead",
        entityId: leadId,
        entityLabel: after.full_name,
        action: "status_changed",
        summary: `Lead stage changed - ${after.full_name}`,
        oldValue: before.status,
        newValue: after.status,
        actorId: requestingUserId,
        ipAddress,
      });
    }

    if (statusChanged) {
      // A customer is never created directly - it's auto-created the moment
      // a lead reaches 'Converted', whether that happens here (a direct
      // status edit) or via opportunity-service.ts's convertLeadToOpportunity
      // (which calls createCustomerFromLead itself, since its own status
      // UPDATE is a separate raw-SQL write that never reaches this
      // function). 'Converted' - capital C - matches pipeline_stages' real
      // key for this stage, the same value the generic status dropdown
      // writes. Idempotent (ON CONFLICT (lead_id) DO NOTHING inside
      // createCustomerFromLead), so re-saving an already-converted lead is
      // a no-op, not a duplicate. Caught, not rethrown: the lead's own
      // status UPDATE above already committed by this point, so a failure
      // here must not turn into a 500 that tells the caller the conversion
      // failed when it actually succeeded - it would just mean the
      // customer row needs a retry.
      if (after.status === "Converted") {
        try {
          await createCustomerFromLead(after);
        } catch (err) {
          console.error(`Failed to auto-create customer for converted lead ${leadId}:`, err);
        }
      }
    }
    if (ownerChanged && updates.ownerId !== undefined) {
      // The field person who just got a lead goes to the back of the
      // round-robin line (see field-assignment-service.ts).
      if (updates.ownerId) {
        await pool.query(`UPDATE users SET last_field_lead_at = now() WHERE id = $1 AND role = 'agent'`, [updates.ownerId]);
      }
      if (!statusChanged) {
        await recordAuditEvent({
          entityType: "lead",
          entityId: leadId,
          entityLabel: after.full_name,
          action: "owner_reassigned",
          summary: options?.ownerChangeSummary ?? `Salesperson reassigned - ${after.full_name}`,
          oldValue: oldOwnerName,
          newValue: newOwnerName,
          actorId: requestingUserId,
          ipAddress,
        });
      }

      // Keeps an already-converted customer's ownership in step with its
      // lead - see syncCustomerOwnerFromLead's own comment for why this
      // matters (a no-op when this lead never converted). Runs regardless
      // of whether statusChanged too - ownership syncing isn't tied to the
      // audit-entry combining above.
      await syncCustomerOwnerFromLead(leadId, updates.ownerId);

      // Alerts: the new owner ("New lead: ..."), the previous owner when
      // someone else moved it, and the managers' "waiting" alert is closed.
      await notifyOwnerChange({
        leadId,
        leadName: after.full_name,
        cityName: after.city_name ?? null,
        oldOwnerId: before.owner_id,
        newOwnerId: updates.ownerId,
        newOwnerName,
        newStatus: statusChanged ? after.status : null,
        actorId: requestingUserId,
        reason: options?.ownerChangeSummary,
      });
    }

    // Generic field-level history - one entry per plain field that actually
    // changed in this edit (a form save touching several fields at once
    // produces several entries, same as this file's existing precedent of
    // one entry per real change rather than one combined blob). No AUDIT_VERB
    // entry needed on the frontend for the shared "lead_field_updated" action
    // - HistoryTab.tsx already falls back to showing `summary` verbatim
    // right after the actor's name when an action has no dedicated verb, and
    // the phrasing below ("updated the X") already reads correctly there.
    for (const [column, label] of Object.entries(FIELD_AUDIT_LABELS) as [keyof LeadRow, string][]) {
      // No separate "was this field even part of the edit" check needed -
      // the UPDATE above only ever SETs columns that were actually provided
      // (see fieldMap's own `value !== undefined` filter), so any untouched
      // column's before/after is identical by construction and is skipped
      // by the display-value comparison below anyway.
      const oldDisplay = formatAuditFieldValue(before[column]);
      const newDisplay = formatAuditFieldValue(after[column]);
      if (oldDisplay === newDisplay) continue;
      await recordAuditEvent({
        entityType: "lead",
        entityId: leadId,
        entityLabel: after.full_name,
        action: "lead_field_updated",
        summary: `updated the ${label.toLowerCase()}`,
        oldValue: oldDisplay,
        newValue: newDisplay,
        actorId: requestingUserId,
        ipAddress,
      });
    }

    // The location as one History entry, in words ("560048 · Hoodi B.O ·
    // Bengaluru Urban, Karnataka") - its parts are ids, and a new pincode
    // moves all four together anyway.
    const locationKey = (r: LeadRow) => [r.pincode, r.area_id, r.district_id, r.state_id].join("|");
    if (locationKey(before) !== locationKey(after)) {
      const [oldText, newText] = await Promise.all([describeLeadLocation(before), describeLeadLocation(after)]);
      await recordAuditEvent({
        entityType: "lead",
        entityId: leadId,
        entityLabel: after.full_name,
        action: "lead_field_updated",
        summary: "updated the location",
        oldValue: oldText,
        newValue: newText,
        actorId: requestingUserId,
        ipAddress,
      });
    }
  }

  return toPublicLead(after);
}

export async function deleteLead(leadId: string, requestingUserId: string, ipAddress?: string | null): Promise<void> {
  const inScope = await isLeadInOwnerScope(leadId, requestingUserId);
  if (!inScope) {
    throw new ApiError(403, "You do not have access to this lead");
  }

  const leadResult = await pool.query<{ full_name: string }>("SELECT full_name FROM leads WHERE id = $1", [leadId]);

  await pool.query(
    "UPDATE leads SET is_deleted = true, updated_by = $1, updated_at = now() WHERE id = $2",
    [requestingUserId, leadId]
  );

  if (leadResult.rows[0]) {
    await recordAuditEvent({
      entityType: "lead",
      entityId: leadId,
      entityLabel: leadResult.rows[0].full_name,
      action: "deleted",
      summary: `Lead deleted - ${leadResult.rows[0].full_name}`,
      oldValue: "Active",
      newValue: "Deleted",
      actorId: requestingUserId,
      ipAddress,
    });
  }
  // An archived lead is nobody's to-do any more (e.g. "waiting for a field person").
  await resolveAllNotificationsFor(leadId);
}

// Mirrors deleteLead's own owner-scope check, but against archived leads
// (is_deleted = true) rather than isLeadInOwnerScope's active-only one -
// that helper would always report "not in scope" for something already
// archived, which would make restoring it impossible for exactly the person
// who's allowed to.
export async function restoreLead(leadId: string, requestingUserId: string, ipAddress?: string | null): Promise<void> {
  const scopeCheck = await pool.query(
    `${SUBTREE_CTE}
     SELECT 1 FROM leads l
     WHERE l.id = $2
       AND l.is_deleted = true
       AND (
         l.owner_id IN (SELECT id FROM subtree)
         ${UNASSIGNED_ADMIN_CLAUSE}
         ${TIER_TEAMMATE_CLAUSE}
       )`,
    [requestingUserId, leadId]
  );
  if ((scopeCheck.rowCount ?? 0) === 0) {
    throw new ApiError(403, "You do not have access to this archived lead");
  }

  const leadResult = await pool.query<{ full_name: string }>("SELECT full_name FROM leads WHERE id = $1", [leadId]);

  await pool.query(
    "UPDATE leads SET is_deleted = false, updated_by = $1, updated_at = now() WHERE id = $2",
    [requestingUserId, leadId]
  );

  if (leadResult.rows[0]) {
    await recordAuditEvent({
      entityType: "lead",
      entityId: leadId,
      entityLabel: leadResult.rows[0].full_name,
      action: "restored",
      summary: `Lead restored - ${leadResult.rows[0].full_name}`,
      oldValue: "Deleted",
      newValue: "Active",
      actorId: requestingUserId,
      ipAddress,
    });
  }
}

// Who a share was given to / taken from, for the lead's History entry.
async function shareHistoryLabels(leadId: string, targetUserId: string) {
  const result = await pool.query<{ full_name: string; target_name: string | null }>(
    "SELECT l.full_name, (SELECT name FROM users WHERE id = $2) AS target_name FROM leads l WHERE l.id = $1",
    [leadId, targetUserId]
  );
  return { leadLabel: result.rows[0]?.full_name ?? "Unknown lead", targetName: result.rows[0]?.target_name ?? "Unknown user" };
}

export async function shareLead(leadId: string, targetUserId: string, sharedByUserId: string, ipAddress?: string | null): Promise<void> {
  const inScope = await isLeadInOwnerScope(leadId, sharedByUserId);
  if (!inScope) {
    throw new ApiError(403, "You do not have access to this lead");
  }

  const inserted = await pool.query(
    `INSERT INTO lead_shares (lead_id, shared_with_user_id, shared_by_user_id)
     VALUES ($1, $2, $3)
     ON CONFLICT (lead_id, shared_with_user_id) DO NOTHING`,
    [leadId, targetUserId, sharedByUserId]
  );
  if ((inserted.rowCount ?? 0) === 0) return; // already shared - nothing changed
  const { leadLabel, targetName } = await shareHistoryLabels(leadId, targetUserId);
  await recordAuditEvent({
    entityType: "lead",
    entityId: leadId,
    entityLabel: leadLabel,
    action: "shared",
    summary: `shared this lead with ${targetName}`,
    oldValue: null,
    newValue: targetName,
    actorId: sharedByUserId,
    ipAddress,
  });
  await notifyLeadShared(leadId, leadLabel, targetUserId, sharedByUserId);
}

export async function unshareLead(leadId: string, targetUserId: string, requestingUserId: string, ipAddress?: string | null): Promise<void> {
  const inScope = await isLeadInOwnerScope(leadId, requestingUserId);
  if (!inScope) {
    throw new ApiError(403, "You do not have access to this lead");
  }

  const removed = await pool.query("DELETE FROM lead_shares WHERE lead_id = $1 AND shared_with_user_id = $2", [leadId, targetUserId]);
  if ((removed.rowCount ?? 0) === 0) return;
  const { leadLabel, targetName } = await shareHistoryLabels(leadId, targetUserId);
  await recordAuditEvent({
    entityType: "lead",
    entityId: leadId,
    entityLabel: leadLabel,
    action: "unshared",
    summary: `stopped sharing this lead with ${targetName}`,
    oldValue: targetName,
    newValue: null,
    actorId: requestingUserId,
    ipAddress,
  });
}

export async function listLeadShares(leadId: string, requestingUserId: string) {
  const visible = await isLeadVisibleToUser(leadId, requestingUserId);
  if (!visible) {
    throw new ApiError(403, "You do not have access to this lead");
  }

  const result = await pool.query(
    `SELECT ls.shared_with_user_id AS "userId", u.name, u.email, ls.created_at AS "sharedAt"
     FROM lead_shares ls
     JOIN users u ON u.id = ls.shared_with_user_id
     WHERE ls.lead_id = $1`,
    [leadId]
  );

  return result.rows;
}

export interface LeadTimelineEntry {
  kind: "activity" | "comment" | "audit";
  id: string;
  date: string;
  activity: Awaited<ReturnType<typeof listActivitiesForLead>>[number] | null;
  comment:
    | (Awaited<ReturnType<typeof listCommentsForActivities>>[number] & {
        activityType: string;
        activitySubject: string | null;
      })
    | null;
  event: Awaited<ReturnType<typeof listAuditLogForEntity>>[number] | null;
}

// Powers the lead detail page's single "History" tab - every real
// communication (calls/emails/meetings/site visits/WhatsApp/internal,
// scheduled or completed), every remark anyone left on one, and every real
// owner/status/category change, merged into one chronological feed. Read-only,
// same visibility rule as viewing the lead itself (not owner-scope - anyone
// who can see this lead can see its full history), matching
// listOpportunityHistory's/getCustomerTimeline's own reasoning. Replaces the
// old split Logs tab + History drawer, which each showed a different partial
// slice of this same story.
export async function getLeadTimeline(leadId: string, requestingUserId: string): Promise<LeadTimelineEntry[]> {
  const visible = await isLeadVisibleToUser(leadId, requestingUserId);
  if (!visible) {
    throw new ApiError(403, "You do not have access to this lead");
  }

  // Consent events are stored under entity "consent" with the lead's own id.
  const [activities, leadEvents, consentEvents] = await Promise.all([
    listActivitiesForLead(leadId, requestingUserId),
    listAuditLogForEntity("lead", leadId),
    listAuditLogForEntity("consent", leadId),
  ]);
  const auditEvents = [...leadEvents, ...consentEvents];
  const comments = await listCommentsForActivities(activities.map((a) => a.id));
  const activityById = new Map(activities.map((a) => [a.id, a]));

  const entries: LeadTimelineEntry[] = [
    ...activities.map((a) => ({
      kind: "activity" as const,
      id: a.id,
      date: a.status === "completed" ? a.updatedAt : a.createdAt,
      activity: a,
      comment: null,
      event: null,
    })),
    ...comments.map((c) => {
      const parent = activityById.get(c.activityId);
      return {
        kind: "comment" as const,
        id: c.id,
        date: c.createdAt,
        activity: null,
        comment: { ...c, activityType: parent?.type ?? "internal", activitySubject: parent?.subject ?? null },
        event: null,
      };
    }),
    ...auditEvents.map((e) => ({
      kind: "audit" as const,
      id: e.id,
      date: e.createdAt,
      activity: null,
      comment: null,
      event: e,
    })),
  ];

  entries.sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime());
  return entries;
}

// skipVisibilityCheck mirrors getLeadById's own escape hatch, for the exact
// same reason (see that function's comment): fofo-onboarding-service.ts's
// getHandoff fetches both the lead and its consent record for an admin
// viewing a FOFO handoff whose owner may have since left that admin's
// subtree. The generic /leads/:id/consent controller never passes this -
// only getHandoff does, so every other caller keeps the normal check.
export async function getLeadConsent(
  leadId: string,
  requestingUserId: string,
  options?: { skipVisibilityCheck?: boolean }
) {
  if (!options?.skipVisibilityCheck) {
    const visible = await isLeadVisibleToUser(leadId, requestingUserId);
    if (!visible) {
      throw new ApiError(403, "You do not have access to this lead");
    }
  }

  const result = await pool.query(
    `SELECT id, captured, method, purposes, evidence_ref AS "evidenceRef", notes, status, captured_at AS "capturedAt"
     FROM consents WHERE lead_id = $1 ORDER BY created_at DESC LIMIT 1`,
    [leadId]
  );

  return result.rows[0] ?? null;
}
