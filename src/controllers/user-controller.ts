import { Request, Response } from "express";
import { asyncHandler } from "../utils/async-handler";
import { sendSuccess } from "../utils/response";
import * as userService from "../services/user-service";
import * as authService from "../services/auth-service";
import * as userTerritoryService from "../services/user-territory-service";

export const list = asyncHandler(async (req: Request, res: Response) => {
  const query = req.validatedQuery as unknown as { page: number; limit: number };
  const result = await userService.listUsers(req.user!.id, req.user!.role, query);
  sendSuccess(res, result);
});

export const update = asyncHandler(async (req: Request, res: Response) => {
  const user = await userService.updateUser(String(req.params.id), req.body, req.user!.id);
  sendSuccess(res, user, "User updated");
});

export const resetPassword = asyncHandler(async (req: Request, res: Response) => {
  await authService.adminResetPassword(String(req.params.id), req.body.newPassword, req.user!.id, req.ip);
  sendSuccess(res, null, "Password reset");
});

// Preview only - registerUser assigns the real one itself at creation time
// (whatever the highest real code is +1 at that exact moment), so this is
// just what the Create user form shows while someone's filling it out, not
// a reservation. If two admins happen to create a user in the same instant,
// whichever request's INSERT lands first gets this exact code; the other
// gets the next one up, same as the preview would show if they'd refreshed.
export const nextEmployeeCode = asyncHandler(async (_req: Request, res: Response) => {
  sendSuccess(res, { employeeCode: await userService.getNextEmployeeCode() });
});

// Whether an email / mobile is already on another account - the form's
// check as you type, before Create / Save.
export const accountAvailability = asyncHandler(async (req: Request, res: Response) => {
  const q = req.validatedQuery as unknown as { email?: string; mobile?: string; excludeUserId?: string };
  const conflicts = await userService.findAccountConflicts(q);
  sendSuccess(res, {
    email: conflicts.email ? { taken: true, takenBy: conflicts.email.name } : { taken: false },
    mobile: conflicts.mobile ? { taken: true, takenBy: conflicts.mobile.name } : { taken: false },
  });
});

// How many pincodes a set of locations covers - the form's live count. Same
// checks (and 422s) as saving them.
export const previewTerritories = asyncHandler(async (req: Request, res: Response) => {
  const { pincodes } = await userTerritoryService.resolveTerritories(req.body.territories);
  sendSuccess(res, { pincodeCount: pincodes.length });
});

// Each person's locations (state/city/area with names + pincode) and the
// pincodes they give them. ?userId= narrows it to one person.
export const listTerritories = asyncHandler(async (req: Request, res: Response) => {
  const { userId } = req.validatedQuery as unknown as { userId?: string };
  sendSuccess(res, await userTerritoryService.listUserTerritories(userId, req.user!.id));
});

// Self-service - always targets the authenticated caller's own id, never
// req.params, so the narrow updateOwnProfileSchema is the only thing
// standing between this and the admin-only update() above.
export const updateOwnProfile = asyncHandler(async (req: Request, res: Response) => {
  const user = await userService.updateUser(req.user!.id, req.body, req.user!.id);
  sendSuccess(res, user, "Profile updated");
});
