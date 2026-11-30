import { pool } from "../config/db";

interface ZoneRow {
  id: string;
  name: string;
}

function toPublicZone(row: ZoneRow) {
  return { id: row.id, name: row.name };
}

export async function listZones(page: number, limit: number) {
  const countResult = await pool.query<{ count: string }>("SELECT COUNT(*) FROM zones");
  const offset = (page - 1) * limit;
  const result = await pool.query<ZoneRow>("SELECT * FROM zones ORDER BY name ASC LIMIT $1 OFFSET $2", [limit, offset]);
  return { zones: result.rows.map(toPublicZone), total: Number(countResult.rows[0].count) };
}

interface StateRow {
  id: string;
  name: string;
  zone_id: string;
  gst_code: string | null;
}

function toPublicState(row: StateRow) {
  return { id: row.id, name: row.name, zoneId: row.zone_id, gstCode: row.gst_code };
}

export async function listStates(zoneId: string | undefined, page: number, limit: number) {
  const whereClause = zoneId ? "WHERE zone_id = $1" : "";
  const baseParams = zoneId ? [zoneId] : [];

  const countResult = await pool.query<{ count: string }>(`SELECT COUNT(*) FROM states ${whereClause}`, baseParams);

  const offset = (page - 1) * limit;
  const listParams = [...baseParams, limit, offset];
  const result = await pool.query<StateRow>(
    `SELECT * FROM states ${whereClause} ORDER BY name ASC LIMIT $${listParams.length - 1} OFFSET $${listParams.length}`,
    listParams
  );
  return { states: result.rows.map(toPublicState), total: Number(countResult.rows[0].count) };
}

// "Cities" in the API are rows of the districts table (India Post districts).
interface CityRow {
  id: string;
  name: string;
  state_id: string;
  state_name: string;
}

// Typed text matched literally - a "%" or "_" in it is not a wildcard.
const likeContains = (text: string) => `%${text.replace(/[\\%_]/g, "\\$&")}%`;

export async function listCities(stateIds: string[], search: string | undefined) {
  const params: unknown[] = [stateIds];
  let where = "WHERE d.state_id = ANY($1::uuid[])";
  if (search) {
    params.push(likeContains(search));
    where += ` AND d.name ILIKE $${params.length}`;
  }
  const result = await pool.query<CityRow>(
    `SELECT d.id, d.name, d.state_id, s.name AS state_name
     FROM districts d
     JOIN states s ON s.id = d.state_id
     ${where}
     ORDER BY s.name ASC, d.name ASC`,
    params
  );
  return result.rows.map((r) => ({ id: r.id, name: r.name, stateId: r.state_id, stateName: r.state_name }));
}

interface AreaRow {
  id: string;
  name: string;
  pincode: string | null;
  latitude: string | null;
  longitude: string | null;
  city_id: string;
  city_name: string;
  state_id: string;
  state_name: string;
  total: string;
}

export interface ListAreasFilters {
  cityIds?: string[];
  pincode?: string;
  search?: string;
  page: number;
  limit?: number;
}

// By city/cities (the location pickers) or by pincode (typing a pincode
// fills in its area, city and state). limit -> one page plus the total.
export async function listAreas(filters: ListAreasFilters) {
  const params: unknown[] = [];
  const conditions: string[] = [];
  if (filters.cityIds?.length) {
    params.push(filters.cityIds);
    conditions.push(`a.district_id = ANY($${params.length}::uuid[])`);
  }
  if (filters.pincode) {
    params.push(filters.pincode);
    conditions.push(`a.pincode = $${params.length}`);
  }
  if (filters.search) {
    params.push(likeContains(filters.search));
    conditions.push(`(a.name ILIKE $${params.length} OR a.pincode LIKE $${params.length})`);
  }
  let paging = "";
  if (filters.limit) {
    params.push(filters.limit, (filters.page - 1) * filters.limit);
    paging = `LIMIT $${params.length - 1} OFFSET $${params.length}`;
  }
  const result = await pool.query<AreaRow>(
    `SELECT a.id, a.name, a.pincode, a.latitude, a.longitude,
            d.id AS city_id, d.name AS city_name, s.id AS state_id, s.name AS state_name,
            count(*) OVER () AS total
     FROM areas a
     JOIN districts d ON d.id = a.district_id
     JOIN states s ON s.id = d.state_id
     WHERE ${conditions.join(" AND ")}
     ORDER BY a.name ASC, a.pincode ASC, a.id ASC
     ${paging}`,
    params
  );
  // A page past the end has no rows to read the total from - count again.
  let total = result.rows.length > 0 ? Number(result.rows[0].total) : 0;
  if (result.rows.length === 0 && filters.limit && filters.page > 1) {
    const counted = await pool.query<{ n: string }>(
      `SELECT count(*) AS n FROM areas a WHERE ${conditions.join(" AND ")}`,
      params.slice(0, params.length - 2)
    );
    total = Number(counted.rows[0].n);
  }
  return {
    areas: result.rows.map((r) => ({
      id: r.id,
      name: r.name,
      pincode: r.pincode,
      latitude: r.latitude === null ? null : Number(r.latitude),
      longitude: r.longitude === null ? null : Number(r.longitude),
      cityId: r.city_id,
      cityName: r.city_name,
      stateId: r.state_id,
      stateName: r.state_name,
    })),
    total,
  };
}
