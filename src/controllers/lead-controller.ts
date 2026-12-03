import { Request, Response } from "express";
import { asyncHandler } from "../utils/async-handler";
import { sendSuccess } from "../utils/response";
import * as leadService from "../services/lead-service";
import * as leadCallCenterService from "../services/lead-call-center-service";
import * as leadExportService from "../services/lead-export-service";
import * as leadMergeService from "../services/lead-merge-service";
import { ROLES } from "../utils/roles";

export const create = asyncHandler(async (req: Request, res: Response) => {
  // Call Center creating from the Leads page gets exactly the same result as
  // their queue's own "Add lead": the lead lands in their own queue - they
  // can't pick another owner or skip qualification this way.
  if (req.user!.role === ROLES.CALL_CENTER) {
    const lead = await leadCallCenterService.createOwnQueueLead(req.body, req.user!.id, req.ip);
    sendSuccess(res, lead, "Lead added to your queue", 201);
    return;
  }
  const lead = await leadService.createLead(req.body, req.user!.id, req.ip);
  sendSuccess(res, lead, "Lead created", 201);
});

// Call Center's own "Add lead" action - a contact who called in directly,
// not from a marketing import. Always lands in the creator's own Call
// Center queue (see createOwnQueueLead's own comment) - deliberately not
// the same createLead path the generic "+ New Lead" form uses above.
export const createOwnQueueLead = asyncHandler(async (req: Request, res: Response) => {
  const lead = await leadCallCenterService.createOwnQueueLead(req.body, req.user!.id, req.ip);
  sendSuccess(res, lead, "Lead added to your queue", 201);
});

export const bulkImport = asyncHandler(async (req: Request, res: Response) => {
  const { rows } = req.body as { rows: Record<string, unknown>[] };
  const result = await leadService.bulkImportLeads(rows, req.user!.id);
  sendSuccess(res, result, "Import complete");
});

export const duplicateCheck = asyncHandler(async (req: Request, res: Response) => {
  const query = req.validatedQuery as unknown as { phone?: string; email?: string; excludeLeadId?: string };
  const result = await leadService.checkLeadDuplicates(query);
  sendSuccess(res, result);
});

export const listTerritories = asyncHandler(async (_req: Request, res: Response) => {
  const territories = await leadService.listDistinctTerritories();
  sendSuccess(res, territories);
});

export const listHandedOff = asyncHandler(async (req: Request, res: Response) => {
  const leads = await leadService.listLeadsHandedOffByUser(req.user!.id);
  sendSuccess(res, leads);
});

export const listSources = asyncHandler(async (_req: Request, res: Response) => {
  const sources = await leadService.getDistinctLeadSources();
  sendSuccess(res, sources);
});

export const quickFilterCounts = asyncHandler(async (req: Request, res: Response) => {
  const counts = await leadService.getQuickFilterCounts(req.user!.id);
  sendSuccess(res, counts);
});

export const list = asyncHandler(async (req: Request, res: Response) => {
  const query = req.validatedQuery as unknown as {
    status?: string;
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
    fieldQueueOnly?: boolean;
    duplicatesOnly?: boolean;
    createdFrom?: string;
    createdTo?: string;
    archived?: boolean;
    page: number;
    limit: number;
  };
  const result = await leadService.listLeadsForUser(req.user!.id, query);
  sendSuccess(res, result);
});

export const exportLeads = asyncHandler(async (req: Request, res: Response) => {
  const query = req.validatedQuery as unknown as {
    status?: string;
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
    fieldQueueOnly?: boolean;
    duplicatesOnly?: boolean;
    createdFrom?: string;
    createdTo?: string;
  };
  const result = await leadExportService.getLeadsExportData(req.user!.id, query);
  sendSuccess(res, result);
});

export const getById = asyncHandler(async (req: Request, res: Response) => {
  const lead = await leadService.getLeadById(String(req.params.id), req.user!.id);
  sendSuccess(res, lead);
});

export const update = asyncHandler(async (req: Request, res: Response) => {
  const lead = await leadService.updateLead(String(req.params.id), req.body, req.user!.id, req.ip);
  sendSuccess(res, lead, "Lead updated");
});

// Only the location (the body is already narrowed by updateLeadLocationSchema);
// same lead-scope check as any edit, inside updateLead.
export const updateLocation = asyncHandler(async (req: Request, res: Response) => {
  const lead = await leadService.updateLead(String(req.params.id), req.body, req.user!.id, req.ip);
  sendSuccess(res, lead, "Location saved");
});

export const remove = asyncHandler(async (req: Request, res: Response) => {
  await leadService.deleteLead(String(req.params.id), req.user!.id, req.ip);
  sendSuccess(res, null, "Lead deleted");
});

export const restore = asyncHandler(async (req: Request, res: Response) => {
  await leadService.restoreLead(String(req.params.id), req.user!.id, req.ip);
  sendSuccess(res, null, "Lead restored");
});

export const merge = asyncHandler(async (req: Request, res: Response) => {
  const lead = await leadMergeService.mergeLeads(String(req.params.id), req.body.duplicateLeadId, req.user!.id, req.ip);
  sendSuccess(res, lead, "Leads merged");
});

export const share = asyncHandler(async (req: Request, res: Response) => {
  await leadService.shareLead(String(req.params.id), req.body.userId, req.user!.id, req.ip);
  sendSuccess(res, null, "Lead shared", 201);
});

export const unshare = asyncHandler(async (req: Request, res: Response) => {
  await leadService.unshareLead(String(req.params.id), String(req.params.userId), req.user!.id, req.ip);
  sendSuccess(res, null, "Share removed");
});

export const listShares = asyncHandler(async (req: Request, res: Response) => {
  const shares = await leadService.listLeadShares(String(req.params.id), req.user!.id);
  sendSuccess(res, shares);
});

export const getConsent = asyncHandler(async (req: Request, res: Response) => {
  const consent = await leadService.getLeadConsent(String(req.params.id), req.user!.id);
  sendSuccess(res, consent);
});

export const getTimeline = asyncHandler(async (req: Request, res: Response) => {
  const timeline = await leadService.getLeadTimeline(String(req.params.id), req.user!.id);
  sendSuccess(res, timeline);
});

export const logCallDisposition = asyncHandler(async (req: Request, res: Response) => {
  const lead = await leadCallCenterService.logCallDisposition(String(req.params.id), req.body, req.user!.id);
  sendSuccess(res, lead, "Call logged", 201);
});

export const qualify = asyncHandler(async (req: Request, res: Response) => {
  const lead = await leadCallCenterService.qualifyLead(String(req.params.id), req.user!.id, req.ip);
  sendSuccess(res, lead, "Lead marked Qualified");
});

export const startFlc = asyncHandler(async (req: Request, res: Response) => {
  const lead = await leadCallCenterService.startFlc(String(req.params.id), req.user!.id, req.ip);
  sendSuccess(res, lead, "Moved to FLC");
});

export const claim = asyncHandler(async (req: Request, res: Response) => {
  const lead = await leadCallCenterService.claimLead(String(req.params.id), req.user!.id, req.ip);
  sendSuccess(res, lead, "Lead picked up");
});

export const escalateToSlc = asyncHandler(async (req: Request, res: Response) => {
  const lead = await leadCallCenterService.escalateToSlc(String(req.params.id), req.user!.id, req.ip);
  sendSuccess(res, lead, "Escalated to SLC");
});

export const getSwapCandidates = asyncHandler(async (req: Request, res: Response) => {
  const candidates = await leadCallCenterService.getSwapCandidates(String(req.params.id), req.user!.id);
  sendSuccess(res, candidates);
});

export const getFieldRecommendations = asyncHandler(async (req: Request, res: Response) => {
  const mode = req.query.mode === "reassign" ? "reassign" : "send";
  const result = await leadCallCenterService.getFieldRecommendations(String(req.params.id), req.user!.id, mode);
  sendSuccess(res, result);
});

export const sendToField = asyncHandler(async (req: Request, res: Response) => {
  const result = await leadCallCenterService.sendToField(String(req.params.id), req.user!.id, req.body.ownerId, req.ip);
  sendSuccess(res, result, result.assignment.status === "assigned" ? "Sent to Field Sales" : "Waiting for a field person");
});

export const reassign = asyncHandler(async (req: Request, res: Response) => {
  const lead = await leadCallCenterService.reassignLead(String(req.params.id), req.body.ownerId, req.user!.id, req.ip);
  sendSuccess(res, lead, "Lead reassigned");
});
