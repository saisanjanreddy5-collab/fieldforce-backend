import { PoolClient } from "pg";
import { pool } from "../config/db";
import { ApiError } from "../utils/api-error";

// A lead's location: pincode -> area (post office) -> city (district) ->
// state. The pincode is the source of truth: when there is one, the area,
// city and state are taken from the India Post master (areas / districts /
// states), so the four can never disagree. Without a pincode, a city (and
// with it its state) or just a state can be given.
export interface LeadLocation {
  pincode: string | null;
  areaId: string | null;
  districtId: string | null;
  stateId: string | null;
}

export type LeadLocationInput = Partial<Record<keyof LeadLocation, string | null | undefined>>;

const LOCATION_KEYS: (keyof LeadLocation)[] = ["pincode", "areaId", "districtId", "stateId"];

export function hasLocationInput(input: object): boolean {
  return LOCATION_KEYS.some((k) => k in input && (input as Record<string, unknown>)[k] !== undefined);
}

const clean = (v: string | null | undefined) => {
  const t = typeof v === "string" ? v.trim() : v;
  return t ? t : null;
};

const bad = (message: string, field: keyof LeadLocation) => new ApiError(422, message, { [field]: [message] });

// Checks and completes a location. `explicit` = the keys the caller actually
// sent; anything else in `input` came from the lead's saved values, so a
// saved area that no longer fits a new pincode is dropped instead of being
// reported as the caller's mistake.
export async function resolveLeadLocation(
  input: LeadLocationInput,
  explicit: Set<keyof LeadLocation> = new Set(LOCATION_KEYS),
  db: PoolClient | typeof pool = pool
): Promise<LeadLocation> {
  const pincode = clean(input.pincode);
  let areaId = clean(input.areaId);
  const districtId = clean(input.districtId);
  const stateId = clean(input.stateId);

  if (pincode) {
    if (!/^\d{6}$/.test(pincode)) throw bad("Enter a valid 6-digit pincode", "pincode");
    const areas = await db.query<{ id: string; district_id: string; state_id: string }>(
      `SELECT a.id, a.district_id, d.state_id FROM areas a JOIN districts d ON d.id = a.district_id WHERE a.pincode = $1`,
      [pincode]
    );
    if (areas.rows.length === 0) throw bad(`${pincode} isn't a valid Indian pincode - please check it`, "pincode");
    if (areaId && !areas.rows.some((a) => a.id === areaId)) {
      if (explicit.has("areaId")) throw bad(`That area isn't in pincode ${pincode}`, "areaId");
      areaId = null;
    }
    // One post office for the pincode -> it is the area.
    const area = areaId ? areas.rows.find((a) => a.id === areaId)! : areas.rows.length === 1 ? areas.rows[0] : undefined;
    const districts = [...new Set(areas.rows.map((a) => a.district_id))];
    const states = [...new Set(areas.rows.map((a) => a.state_id))];
    // A pincode spanning two cities settles on one once its area is picked -
    // or when the city given is one of them (e.g. the mobile app sends the
    // pincode + city without an area). A city outside the pincode is ignored:
    // the pincode wins.
    const givenCity = !area && districtId ? areas.rows.find((a) => a.district_id === districtId) : undefined;
    return {
      pincode,
      areaId: area?.id ?? null,
      districtId: area?.district_id ?? givenCity?.district_id ?? (districts.length === 1 ? districts[0] : null),
      stateId: area?.state_id ?? givenCity?.state_id ?? (states.length === 1 ? states[0] : null),
    };
  }

  if (areaId) {
    // An area on its own carries its pincode, city and state.
    const area = await db.query<{ pincode: string | null; district_id: string; state_id: string }>(
      `SELECT a.pincode, a.district_id, d.state_id FROM areas a JOIN districts d ON d.id = a.district_id WHERE a.id = $1`,
      [areaId]
    );
    if (!area.rows[0]) throw bad("That area doesn't exist", "areaId");
    return { pincode: area.rows[0].pincode, areaId, districtId: area.rows[0].district_id, stateId: area.rows[0].state_id };
  }

  if (districtId) {
    const district = await db.query<{ state_id: string }>(`SELECT state_id FROM districts WHERE id = $1`, [districtId]);
    if (!district.rows[0]) throw bad("That city doesn't exist", "districtId");
    if (stateId && stateId !== district.rows[0].state_id && explicit.has("stateId") && explicit.has("districtId")) {
      throw bad("That city isn't in the selected state", "districtId");
    }
    return { pincode: null, areaId: null, districtId, stateId: district.rows[0].state_id };
  }

  if (stateId) {
    const state = await db.query(`SELECT 1 FROM states WHERE id = $1`, [stateId]);
    if (!state.rowCount) throw bad("That state doesn't exist", "stateId");
    return { pincode: null, areaId: null, districtId: null, stateId };
  }

  return { pincode: null, areaId: null, districtId: null, stateId: null };
}

// Free text from a public form's "City / pincode" box -> the pincode, when
// it is (or ends with) a real 6-digit Indian pincode; otherwise undefined.
// Never throws: a visitor's typo must not stop their enquiry arriving.
export async function knownPincodeIn(text: string | null | undefined): Promise<string | undefined> {
  const match = (text ?? "").match(/\b(\d{6})\b/);
  if (!match) return undefined;
  const found = await pool.query("SELECT 1 FROM areas WHERE pincode = $1 LIMIT 1", [match[1]]);
  return found.rowCount ? match[1] : undefined;
}

// A location in words for History: "560048 · Hoodi B.O · Bengaluru Urban,
// Karnataka" (whatever parts it has). null when there's none.
export async function describeLeadLocation(row: {
  pincode: string | null;
  area_id: string | null;
  district_id: string | null;
  state_id: string | null;
}): Promise<string | null> {
  if (!row.pincode && !row.area_id && !row.district_id && !row.state_id) return null;
  const names = await pool.query<{ area: string | null; city: string | null; state: string | null }>(
    `SELECT (SELECT name FROM areas WHERE id = $1) AS area,
            (SELECT name FROM districts WHERE id = $2) AS city,
            (SELECT name FROM states WHERE id = $3) AS state`,
    [row.area_id, row.district_id, row.state_id]
  );
  const n = names.rows[0];
  const place = [n?.city, n?.state].filter(Boolean).join(", ");
  return [row.pincode, n?.area, place].filter(Boolean).join(" · ") || null;
}

// A lead needs at least its city before it can be Qualified or sent to Field
// Sales - that's what picks the right field person.
export function assertLeadHasCity(location: { districtId: string | null }, action: string): void {
  if (!location.districtId) {
    throw new ApiError(422, `Add the lead's city (or pincode) before ${action}`, { districtId: ["City is required"] });
  }
}
