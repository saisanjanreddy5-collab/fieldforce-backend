import { pool } from "../config/db";

// Who gets a lead that's going to Field Sales - automatic, the way
// Salesforce/Zoho assignment rules, Dynamics 365 lead distribution and
// ServiceNow auto-assignment work: every eligible field person is ranked and
// the best one gets the lead straight away, with the reason in History.
// pickAutomatically() decides when that's safe: only someone who covers the
// lead's pincode or works in its city, and isn't on leave. Anything less
// (they only work elsewhere in the state, or nobody) waits for an
// admin/manager to choose, using the same ranked list. Nothing is ever
// assigned at random.
//
// Ranking, most important first:
//   1. How close their territory is to the lead:
//        pincode - their territory covers the lead's pincode; the most
//                  specific coverage first (Salesforce/Zoho/Odoo territory
//                  rules - the local person before the generalist):
//                    that area/pincode itself > the whole city > the whole state
//        city    - they work somewhere else in the lead's city
//        state   - they work somewhere else in the lead's state
//        other   - elsewhere (only offered, never recommended over a closer one)
//   2. Availability - someone on leave sorts after everyone available.
//   3. Load - fewest open leads first, so work spreads evenly.
//   4. Round robin - whoever got a field lead longest ago (never = first).
export type FieldMatch = "pincode" | "city" | "state" | "other";

export interface FieldCandidate {
  id: string;
  name: string;
  email: string;
  designation: string | null;
  match: FieldMatch;
  // For a pincode match, how specific their coverage is: 0 = that area or
  // pincode itself, 1 = the whole city, 2 = the whole state.
  coverage: number;
  reason: string;
  openLeads: number;
  onLeave: boolean;
  recommended: boolean;
  // When they last got a field lead (round-robin tie-break); null = never.
  lastFieldLeadAt: string | null;
  // Where they work, in words - "Bengaluru Urban, Hoodi B.O +2 more" - so
  // whoever picks by hand can see who is nearest. Null = no territory set.
  territory: string | null;
}

export interface FieldRecommendations {
  location: { pincode: string | null; areaName: string | null; cityName: string | null; stateName: string | null; summary: string };
  candidates: FieldCandidate[];
  // How many cover the exact pincode (0 = nobody does - say so).
  exactMatches: number;
}

interface LeadPlace {
  pincode: string | null;
  areaId: string | null;
  districtId: string | null;
  stateId: string | null;
}

const MATCH_RANK: Record<FieldMatch, number> = { pincode: 0, city: 1, state: 2, other: 3 };

// Their saved locations in words; someone with only pincodes typed in by
// hand (from before locations existed) shows those instead.
// (Only the first two pincodes + how many there are come from the database -
// someone covering a whole state has thousands.)
function territoryText(labels: string[], firstPincodes: string[], pincodeCount: number): string | null {
  const list = labels.length > 0 ? labels : firstPincodes;
  const total = labels.length > 0 ? labels.length : pincodeCount;
  if (total === 0) return null;
  const shown = list.slice(0, 2).join(", ");
  const text = total > 2 ? `${shown} +${total - 2} more` : shown;
  return labels.length > 0 ? text : `pincode${total === 1 ? "" : "s"} ${text}`;
}

export async function rankFieldPeople(lead: LeadPlace, options: { excludeUserId?: string | null } = {}): Promise<FieldRecommendations> {
  const pincode = lead.pincode?.trim() || null;
  const names = await pool.query<{ area: string | null; city: string | null; state: string | null }>(
    `SELECT (SELECT name FROM areas WHERE id = $1) AS area,
            (SELECT name FROM districts WHERE id = $2) AS city,
            (SELECT name FROM states WHERE id = $3) AS state`,
    [lead.areaId, lead.districtId, lead.stateId]
  );
  const { area, city, state } = names.rows[0];

  // Every active Field Sales person (access tier AND level both Field
  // Sales; nobody who has left), with how their territory relates to the
  // lead and how many open leads they hold. A territory counts through its
  // saved locations or through pincodes typed in by hand before those existed.
  const result = await pool.query<{
    id: string;
    name: string;
    email: string;
    designation: string | null;
    status: string;
    m_pin: boolean;
    cov_area: boolean;
    cov_city: boolean;
    cov_state: boolean;
    m_city: boolean;
    m_state: boolean;
    open_leads: number;
    last_field_lead_at: Date | null;
    territory_labels: string[];
    pincodes: string[];
    pincode_count: number;
  }>(
    // Who works anywhere in the lead's city / state is worked out ONCE (from
    // the city's / state's pincodes via the pincode index), not person by
    // person - someone covering a whole state has thousands of pincodes, and
    // checking each against the city took ~0.5 s with 100 field people.
    `WITH city_pins AS (
       SELECT DISTINCT pincode FROM areas WHERE $2::uuid IS NOT NULL AND district_id = $2 AND pincode IS NOT NULL
     ), state_pins AS (
       SELECT DISTINCT a.pincode FROM areas a JOIN districts d ON d.id = a.district_id
       WHERE $3::uuid IS NOT NULL AND d.state_id = $3 AND a.pincode IS NOT NULL
     ), city_people AS (
       SELECT user_id FROM user_territories WHERE district_id = $2
       UNION SELECT ep.user_id FROM employee_pincodes ep JOIN city_pins cp ON cp.pincode = ep.pincode
     ), state_people AS (
       SELECT user_id FROM user_territories WHERE state_id = $3
       UNION SELECT ep.user_id FROM employee_pincodes ep JOIN state_pins sp ON sp.pincode = ep.pincode
     )
     SELECT u.id, u.name, u.email, u.designation, u.status, u.last_field_lead_at,
            ARRAY(
              SELECT COALESCE(a.name, d.name, s.name)
              FROM user_territories ut
              JOIN states s ON s.id = ut.state_id
              LEFT JOIN districts d ON d.id = ut.district_id
              LEFT JOIN areas a ON a.id = ut.area_id
              WHERE ut.user_id = u.id
              ORDER BY (ut.area_id IS NULL), (ut.district_id IS NULL), COALESCE(a.name, d.name, s.name)
            ) AS territory_labels,
            -- Typed-in pincodes are only shown for someone with no saved
            -- locations: the first two and how many.
            CASE WHEN EXISTS (SELECT 1 FROM user_territories ut WHERE ut.user_id = u.id) THEN '{}'::text[]
                 ELSE ARRAY(SELECT ep.pincode FROM employee_pincodes ep WHERE ep.user_id = u.id ORDER BY 1 LIMIT 2) END AS pincodes,
            CASE WHEN EXISTS (SELECT 1 FROM user_territories ut WHERE ut.user_id = u.id) THEN 0
                 ELSE (SELECT count(*) FROM employee_pincodes ep WHERE ep.user_id = u.id)::int END AS pincode_count,
            ($1::text IS NOT NULL AND EXISTS (
              SELECT 1 FROM employee_pincodes ep WHERE ep.user_id = u.id AND ep.pincode = $1
            )) AS m_pin,
            EXISTS (
              SELECT 1 FROM user_territories ut JOIN areas a ON a.id = ut.area_id
              WHERE ut.user_id = u.id AND a.pincode = $1
            ) AS cov_area,
            ($2::uuid IS NOT NULL AND EXISTS (
              SELECT 1 FROM user_territories ut WHERE ut.user_id = u.id AND ut.area_id IS NULL AND ut.district_id = $2
            )) AS cov_city,
            ($3::uuid IS NOT NULL AND EXISTS (
              SELECT 1 FROM user_territories ut WHERE ut.user_id = u.id AND ut.district_id IS NULL AND ut.state_id = $3
            )) AS cov_state,
            ($2::uuid IS NOT NULL AND u.id IN (SELECT user_id FROM city_people)) AS m_city,
            ($3::uuid IS NOT NULL AND u.id IN (SELECT user_id FROM state_people)) AS m_state,
            (SELECT count(*) FROM leads l
             WHERE l.owner_id = u.id AND l.is_deleted = false AND l.status NOT IN ('Converted', 'Closed Lost'))::int AS open_leads
     FROM users u
     LEFT JOIN levels lv ON lv.id = u.level_id
     WHERE u.role = 'agent' AND u.is_active = true
       AND (lv.id IS NULL OR lv.security_tier = 'agent')
       AND u.status <> 'exited'
       AND ($4::uuid IS NULL OR u.id <> $4)`,
    [pincode, lead.districtId, lead.stateId, options.excludeUserId ?? null]
  );

  const candidates: FieldCandidate[] = result.rows.map((r) => {
    const match: FieldMatch = r.m_pin ? "pincode" : r.m_city ? "city" : r.m_state ? "state" : "other";
    // A pincode typed in by hand (no saved location behind it) counts as
    // covering that pincode itself.
    const coverage = match !== "pincode" ? 0 : r.cov_area || (!r.cov_city && !r.cov_state) ? 0 : r.cov_city ? 1 : 2;
    const reason =
      match === "pincode"
        ? coverage === 0
          ? `Covers pincode ${pincode}`
          : coverage === 1
            ? `Covers all of ${city}`
            : `Covers all of ${state}`
        : match === "city"
          ? `Works in ${city}`
          : match === "state"
            ? `Works in ${state}`
            : state
              ? `Outside ${state}`
              : "No territory match";
    return {
      id: r.id,
      name: r.name,
      email: r.email,
      designation: r.designation,
      match,
      coverage,
      reason,
      openLeads: r.open_leads,
      onLeave: r.status === "on_leave",
      recommended: false,
      lastFieldLeadAt: r.last_field_lead_at ? r.last_field_lead_at.toISOString() : null,
      territory: territoryText(r.territory_labels, r.pincodes, r.pincode_count),
    };
  });

  candidates.sort(
    (a, b) =>
      MATCH_RANK[a.match] - MATCH_RANK[b.match] ||
      a.coverage - b.coverage ||
      Number(a.onLeave) - Number(b.onLeave) ||
      a.openLeads - b.openLeads ||
      (a.lastFieldLeadAt ?? "").localeCompare(b.lastFieldLeadAt ?? "") ||
      a.name.localeCompare(b.name)
  );
  // The best available person; someone on leave only when nobody else is.
  const best = candidates.find((c) => !c.onLeave) ?? candidates[0];
  if (best) best.recommended = true;

  const place = [city, state].filter(Boolean).join(", ");
  return {
    location: {
      pincode,
      areaName: area,
      cityName: city,
      stateName: state,
      summary: [pincode, area, place].filter(Boolean).join(" · ") || "No location",
    },
    candidates,
    exactMatches: candidates.filter((c) => c.match === "pincode").length,
  };
}

// The one line History shows for why someone got the lead:
// "Covers pincode 560048 · 3 open leads".
export function assignmentReason(c: FieldCandidate): string {
  return `${c.reason} · ${c.openLeads} open lead${c.openLeads === 1 ? "" : "s"}${c.onLeave ? " · on leave" : ""}`;
}

// The person a lead goes to without anyone choosing: the top-ranked one who
// covers its pincode or works in its city and is available. Undefined = no
// safe automatic choice - the lead waits for an admin/manager, with
// waitingReason() saying why.
export function pickAutomatically(candidates: FieldCandidate[]): FieldCandidate | undefined {
  return candidates.find((c) => (c.match === "pincode" || c.match === "city") && !c.onLeave);
}

export function waitingReason(r: FieldRecommendations): string {
  const near = r.candidates.filter((c) => c.match === "pincode" || c.match === "city");
  const where = r.location.pincode && r.location.cityName
    ? `pincode ${r.location.pincode} or ${r.location.cityName}`
    : r.location.cityName ?? r.location.pincode ?? "this location";
  if (r.candidates.length === 0) return "There are no active field people yet";
  if (near.length > 0) return `Everyone who covers ${where} is on leave`;
  return `No field person covers ${where}`;
}
