import { z } from "zod";
import { paginationQuerySchema } from "./pagination";

export const listZonesQuerySchema = paginationQuerySchema;

export const listStatesQuerySchema = paginationQuerySchema.extend({
  zoneId: z.string().uuid().optional(),
});

const searchSchema = z.string().trim().min(1).max(100).optional();

// "a,b,c" -> ["a","b","c"], each a UUID - for picking several states or
// cities at once in one request.
const uuidListSchema = (max: number) =>
  z
    .string()
    .transform((s) => [...new Set(s.split(",").map((v) => v.trim()).filter(Boolean))])
    .pipe(z.array(z.string().uuid()).min(1).max(max))
    .optional();

// Cities of one state (stateId) or of several (stateIds=a,b,c). Not paged:
// even all 36 states together are ~750 cities.
export const listCitiesQuerySchema = z
  .object({
    stateId: z.string().uuid().optional(),
    stateIds: uuidListSchema(40),
    search: searchSchema,
  })
  .refine((q) => q.stateId || q.stateIds, { message: "stateId or stateIds is required", path: ["stateId"] });

// Areas of one city (cityId), several (cityIds=a,b,c) or one pincode.
// Send limit (and page) to get one page plus the total - a whole state's
// cities can hold 10,000+ areas; without limit, every match comes back.
export const listAreasQuerySchema = z
  .object({
    cityId: z.string().uuid().optional(),
    cityIds: uuidListSchema(200),
    pincode: z.string().regex(/^\d{6}$/, "Pincode must be 6 digits").optional(),
    search: searchSchema,
    page: z.coerce.number().int().positive().default(1),
    limit: z.coerce.number().int().positive().max(200).optional(),
  })
  .refine((q) => q.cityId || q.cityIds || q.pincode, { message: "cityId, cityIds or pincode is required", path: ["cityId"] });
