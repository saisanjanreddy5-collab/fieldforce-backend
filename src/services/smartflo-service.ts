import { pool } from "../config/db";
import { secretsMatch } from "../utils/safe-compare";
import { externalFetch } from "../utils/external-fetch";
import { ApiError } from "../utils/api-error";
import { SMARTFLO_BASE_URL, isSmartfloConfigured } from "../config/smartflo";
import { env } from "../config/env";
import { createActivityForLead, mergeActivityDetailsByExternalRefId } from "./activity-service";
import { getLeadById, isLeadInOwnerScope } from "./lead-service";

interface ClickToCallResponse {
  success: boolean;
  message: string;
  ref_id?: string;
}

// Shape of the payload Smartflo posts to our webhook when a call hangs up
// (configured in their dashboard as "Call hangup (Missed or Answered)").
// Only ref_id is guaranteed - it is the same value returned as ref_id from
// click_to_call, which is how we match the callback back to our Activity.
export interface SmartfloWebhookPayload {
  ref_id?: string;
  recording_url?: string;
  duration?: string | number;
  billsec?: string | number;
  call_status?: string;
  call_connected?: boolean | string;
  hangup_cause?: string;
}

function assertConfigured(): void {
  if (!isSmartfloConfigured()) {
    throw new ApiError(503, "Smartflo (calling) integration is not configured yet");
  }
}

// The phone Smartflo rings first: the calling number someone set on their
// own Profile, else their Mobile from their user record (stored as typed,
// e.g. "+91 98xxx xxxxx" - sent as its last 10 digits).
async function getAgentNumber(userId: string): Promise<string | null> {
  const result = await pool.query<{ smartflo_agent_number: string | null; mobile: string | null }>(
    "SELECT smartflo_agent_number, mobile FROM users WHERE id = $1",
    [userId]
  );
  const row = result.rows[0];
  const own = row?.smartflo_agent_number?.trim();
  if (own) return own;
  const mobileDigits = (row?.mobile ?? "").replace(/\D/g, "").slice(-10);
  return mobileDigits.length === 10 ? mobileDigits : null;
}

// overridePhone/contactName let this dial a specific contact's own number
// (e.g. a Customer's secondary contact) instead of the lead's registered
// phone - the call is still logged against the same lead/customer, just
// with the real contact's name in the subject so the record shows who was
// actually reached, not just "Click-to-call" with no way to tell which
// contact that was.
export async function initiateCallForLead(
  leadId: string,
  requestingUserId: string,
  overridePhone?: string,
  contactName?: string
): Promise<{ refId: string }> {
  assertConfigured();

  // Deliberately the strict owner-scope check, not getLeadById's own
  // broader visibility one - a lead merely shared with this person (e.g.
  // the Call Center rep who handed it to Field Sales - see
  // shareLeadBackToSender in lead-call-center-service.ts) should still be
  // visible to look back on, but placing a real phone call is an action,
  // not a view. Two people calling the same customer after a handoff is a
  // real business problem, not just a technicality.
  const inScope = await isLeadInOwnerScope(leadId, requestingUserId);
  if (!inScope) {
    throw new ApiError(403, "You do not have access to this lead");
  }

  const agentNumber = await getAgentNumber(requestingUserId);
  if (!agentNumber) {
    throw new ApiError(409, "Add your mobile number, or set a calling number from your profile (top right), first");
  }

  let destinationNumber = overridePhone;
  if (!destinationNumber) {
    const lead = await getLeadById(leadId, requestingUserId);
    destinationNumber = lead.phone ?? undefined;
  }
  if (!destinationNumber) {
    throw new ApiError(422, "No phone number on file to call");
  }

  const response = await externalFetch(`${SMARTFLO_BASE_URL}/click_to_call`, {
    method: "POST",
    headers: { Authorization: `Bearer ${env.SMARTFLO_API_TOKEN}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      agent_number: agentNumber,
      destination_number: destinationNumber,
      async: 1,
    }),
  });

  const body = (await response.json()) as ClickToCallResponse;

  if (!response.ok || !body.success) {
    throw new ApiError(502, `Smartflo rejected the call: ${body.message}`);
  }

  await createActivityForLead(
    leadId,
    {
      type: "call",
      subject: contactName ? `Click-to-call - ${contactName}` : "Click-to-call",
      status: "completed",
      externalRefId: body.ref_id,
    },
    requestingUserId
  );

  return { refId: body.ref_id ?? "" };
}

// Fails closed, not open, when the secret isn't configured - this route has
// no requireAuth (Smartflo's servers call it directly, see smartflo-routes.ts),
// so the shared secret is the only thing standing between it and a fully
// anonymous POST that could inject fabricated call events. An unset secret
// means the integration isn't set up yet, not that it should be unguarded.
export function isWebhookSecretValid(providedSecret: string | undefined): boolean {
  if (!env.SMARTFLO_WEBHOOK_SECRET) return false;
  return secretsMatch(providedSecret, env.SMARTFLO_WEBHOOK_SECRET);
}

function parseSeconds(value: string | number | undefined): number | undefined {
  if (value === undefined) return undefined;
  const seconds = Number(value);
  return Number.isFinite(seconds) ? seconds : undefined;
}

function formatDuration(totalSeconds: number): string {
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = Math.round(totalSeconds % 60);
  return minutes > 0 ? `${minutes}m ${seconds}s` : `${seconds}s`;
}

export async function handleWebhookEvent(payload: SmartfloWebhookPayload): Promise<void> {
  if (!payload.ref_id) return;

  const durationSeconds = parseSeconds(payload.billsec) ?? parseSeconds(payload.duration);
  const connected =
    payload.call_connected === true ||
    payload.call_connected === "true" ||
    payload.call_status?.toLowerCase() === "answered";

  const patch: Record<string, unknown> = {
    outcome:
      connected && durationSeconds !== undefined
        ? `Connected · ${formatDuration(durationSeconds)}`
        : connected
          ? "Connected"
          : `Not answered${payload.hangup_cause ? ` (${payload.hangup_cause})` : ""}`,
  };
  if (payload.recording_url) patch.recordingUrl = payload.recording_url;
  if (durationSeconds !== undefined) patch.durationSeconds = durationSeconds;

  await mergeActivityDetailsByExternalRefId(payload.ref_id, patch);
}
