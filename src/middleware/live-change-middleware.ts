import { NextFunction, Request, Response } from "express";
import { announceDataChange, type DataChange } from "../services/notification-service";

// Keeps every open screen up to date: after ANY successful change (a person
// editing a lead, a webhook from WhatsApp/Smartflo, a website/QR enquiry, an
// import...), every open browser tab is told "this kind of record changed"
// and the screens showing it reload it - no refresh button needed. Done once
// here, for every route, so no module can be forgotten.
//
// Only the kind of record and its id travel - never its data. Each screen
// reloads through the normal APIs, which apply the usual permission checks.

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Routes that change nothing other screens show.
const IGNORED = new Set(["auth", "sso", "notifications", "notification-settings", "search", "health", "test-access", "reports"]);

function idFrom(value: unknown): string | undefined {
  return typeof value === "string" && UUID.test(value) ? value : undefined;
}

// The record ids a screen may care about, read from the response
// ({ data: { id, leadId, customerId, ... } }) when the URL doesn't say.
function idsFromBody(body: unknown): Partial<DataChange> {
  const data = (body as { data?: unknown } | undefined)?.data;
  const record = (Array.isArray(data) ? undefined : (data as Record<string, unknown> | null)) ?? undefined;
  if (!record || typeof record !== "object") return {};
  const nested = (key: string) => idFrom((record[key] as { id?: unknown } | undefined)?.id);
  return {
    leadId: idFrom(record.leadId) ?? idFrom(record.lead_id) ?? nested("lead"),
    customerId: idFrom(record.customerId) ?? idFrom(record.customer_id) ?? nested("customer"),
    opportunityId: idFrom(record.opportunityId) ?? idFrom(record.opportunity_id) ?? nested("opportunity"),
    id: idFrom(record.id),
  };
}

export function describeChange(path: string, body: unknown, origin?: string): DataChange | null {
  const parts = path.split("?")[0].replace(/^\/?api\//, "").split("/").filter(Boolean);
  if (parts.length === 0 || IGNORED.has(parts[0])) return null;
  let topic = parts[0];
  let pathId = idFrom(parts[1]);
  if (topic === "public") {
    // Website / QR enquiry forms create leads.
    if (parts[1] !== "qr" && parts[1] !== "website-leads") return null;
    topic = "leads";
    pathId = undefined;
  } else if (topic === "integrations") {
    // WhatsApp messages, Smartflo calls, Microsoft emails/meetings.
    if (parts[1] === "whatsapp") topic = "whatsapp";
    else if (parts[1] === "smartflo") topic = "calls";
    else if (parts[1] === "microsoft") topic = "activities";
    else return null;
    pathId = undefined;
  }
  const fromBody = idsFromBody(body);
  const change: DataChange = { topic };
  const id = pathId ?? fromBody.id;
  if (id) change.id = id;
  const leadId = topic === "leads" ? (pathId ?? fromBody.leadId ?? fromBody.id) : fromBody.leadId;
  if (leadId) change.leadId = leadId;
  const customerId = topic === "customers" ? (pathId ?? fromBody.customerId ?? fromBody.id) : fromBody.customerId;
  if (customerId) change.customerId = customerId;
  const opportunityId = topic === "opportunities" ? (pathId ?? fromBody.id) : fromBody.opportunityId;
  if (opportunityId) change.opportunityId = opportunityId;
  if (origin && /^[\w-]{8,64}$/.test(origin)) change.origin = origin;
  return change;
}

export function announceDataChanges(req: Request, res: Response, next: NextFunction): void {
  if (req.method === "GET" || req.method === "HEAD" || req.method === "OPTIONS") return next();
  let body: unknown;
  const json = res.json.bind(res);
  res.json = (payload: unknown) => {
    body = payload;
    return json(payload);
  };
  res.on("finish", () => {
    if (res.statusCode >= 400) return;
    const change = describeChange(req.originalUrl, body, req.header("x-client-id"));
    if (change) void announceDataChange(change);
  });
  next();
}
