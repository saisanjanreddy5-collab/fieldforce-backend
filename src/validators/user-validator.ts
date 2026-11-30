import { z } from "zod";
import { paginationQuerySchema } from "./pagination";

// Same shape and reasoning as registerSchema's own mobileNumber in
// auth-validator.ts (kept as a separate local copy, not a shared import -
// these two validator files have deliberately stayed independent of each
// other everywhere else in this codebase).
const mobileNumber = z
  .union([z.literal(""), z.string().regex(/^(\+91[\s-]?)?\d{10}$/, "Enter a valid 10-digit mobile number")])
  .optional();

// Deliberately narrow - self-service profile editing must never let a
// user touch their own role, permissions, manager, level, or territory.
// Only the one field a person legitimately needs to self-correct (their
// own Smartflo calling number, e.g. after switching phones) is exposed
// here, unlike the full admin-only updateUserSchema below.
export const updateOwnProfileSchema = z.object({
  smartfloAgentNumber: z.string().min(1, "Enter a phone number").optional(),
});

// One location a person covers (see user-territory-service.ts). An area
// needs its city, so the API can check the area really is in that city.
const territorySchema = z
  .object({
    stateId: z.string().uuid(),
    cityId: z.string().uuid().optional(),
    areaId: z.string().uuid().optional(),
  })
  .refine((t) => !t.areaId || t.cityId, { message: "cityId is required with areaId", path: ["cityId"] });

export const updateUserSchema = z.object({
  name: z.string().min(1, "Name is required").optional(),
  managerId: z.string().uuid().or(z.literal("")).optional(),
  smartfloAgentNumber: z.string().optional(),
  mobile: mobileNumber,
  territory: z.string().optional(),
  // A Call Center Executive can be staffed on more than one team at once
  // (see user_sales_teams) - an array, not a single id. [] clears every
  // team this person is staffed on, same convention as pincodes below.
  salesTeamIds: z.array(z.string().uuid()).optional(),
  employeeCode: z.string().optional(),
  status: z.enum(["active", "on_leave", "onboarding", "exited"]).optional(),
  levelId: z.string().uuid().or(z.literal("")).optional(),
  // Login access toggle - Administrator only (same users.update gate as
  // every other field here). true/false, not a tri-state - there's no
  // separate "deleted" state in the app itself, only this.
  isActive: z.boolean().optional(),
  // Field employees only. A full replace, not a diff: submitting [] clears
  // every pincode this person covers.
  pincodes: z.array(z.string().trim().min(1)).optional(),
  // Full replace, [] clears. When sent, the person's pincodes are rebuilt
  // from these locations (plus any `pincodes` sent in the same request).
  territories: z.array(territorySchema).max(500).optional(),
});

export const listUsersQuerySchema = paginationQuerySchema;

// POST /users/territories/preview - what a set of locations would cover,
// before saving it.
export const previewTerritoriesSchema = z.object({
  territories: z.array(territorySchema).max(500),
});

// GET /users/availability - is this email / mobile already someone's?
export const accountAvailabilityQuerySchema = z
  .object({
    email: z.string().trim().max(255).optional(),
    mobile: z.string().trim().max(20).optional(),
    excludeUserId: z.string().uuid().optional(),
  })
  .refine((q) => q.email || q.mobile, { message: "email or mobile is required", path: ["email"] });

export const listUserTerritoriesQuerySchema = z.object({
  userId: z.string().uuid().optional(),
});

// Admin-initiated - no currentPassword proof needed here (unlike
// changePasswordSchema in auth-validator.ts): the admin is proving their
// own identity via their own session/permission, not standing in for the
// target user.
export const adminResetPasswordSchema = z.object({
  newPassword: z.string().min(8, "New password must be at least 8 characters"),
});
