import { Request, Response } from "express";
import { asyncHandler } from "../utils/async-handler";
import { sendSuccess } from "../utils/response";
import * as geographyService from "../services/geography-service";

export const listZones = asyncHandler(async (req: Request, res: Response) => {
  const { page, limit } = req.validatedQuery as unknown as { page: number; limit: number };
  const result = await geographyService.listZones(page, limit);
  sendSuccess(res, result);
});

export const listStates = asyncHandler(async (req: Request, res: Response) => {
  const { zoneId, page, limit } = req.validatedQuery as unknown as { zoneId?: string; page: number; limit: number };
  const result = await geographyService.listStates(zoneId, page, limit);
  sendSuccess(res, result);
});

export const listCities = asyncHandler(async (req: Request, res: Response) => {
  const { stateId, stateIds, search } = req.validatedQuery as unknown as { stateId?: string; stateIds?: string[]; search?: string };
  const ids = [...new Set([...(stateIds ?? []), ...(stateId ? [stateId] : [])])];
  const cities = await geographyService.listCities(ids, search);
  sendSuccess(res, { cities });
});

export const listAreas = asyncHandler(async (req: Request, res: Response) => {
  const q = req.validatedQuery as unknown as {
    cityId?: string;
    cityIds?: string[];
    pincode?: string;
    search?: string;
    page: number;
    limit?: number;
  };
  const cityIds = q.cityId || q.cityIds ? [...new Set([...(q.cityIds ?? []), ...(q.cityId ? [q.cityId] : [])])] : undefined;
  const result = await geographyService.listAreas({ cityIds, pincode: q.pincode, search: q.search, page: q.page, limit: q.limit });
  sendSuccess(res, result);
});
