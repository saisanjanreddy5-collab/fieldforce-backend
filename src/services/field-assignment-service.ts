import { pool } from "../config/db";

// Who should get a lead that's going to Field Sales - the same idea as
// Salesforce/Zoho assignment rules and ServiceNow's dispatch: every eligible
// field person is ranked, the best one is recommended with the reason, and a
// human confirms or picks someone else. Nothing is ever assigned at random.
//
// Ranking, most important first:
//   1. How close their territory is to the lead:
//        pincode - they cover the lead's exact pincode
//        city    - they work somewhere in the lead's city
//        state   - they work somewhere in the lead's state
//        other   - elsewhere (only offered, never recommended over a closer one)
//   2. Availability - someone on leave sorts after everyone available.
//   3. Load - fewest open leads first, so work spreads evenly.
export type FieldMatch = "pincode" | "city" | "state" | "other";

export interface FieldCandidate {
  id: string;
  name: string;
  email: string;
  designation: string | null;
  match: FieldMatch;
  reason: string;
  openLeads: number;
  onLeave: boolean;
  recommended: boolean;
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
    m_city: boolean;
    m_state: boolean;
    open_leads: number;
  }>(
    `SELECT u.id, u.name, u.email, u.designation, u.status,
            ($1::text IS NOT NULL AND EXISTS (
              SELECT 1 FROM employee_pincodes ep WHERE ep.user_id = u.id AND TRIM(ep.pincode) = $1
            )) AS m_pin,
            ($2::uuid IS NOT NULL AND (
              EXISTS (SELECT 1 FROM user_territories ut WHERE ut.user_id = u.id AND ut.district_id = $2)
              OR EXISTS (
                SELECT 1 FROM employee_pincodes ep JOIN areas a ON a.pincode = TRIM(ep.pincode)
                WHERE ep.user_id = u.id AND a.district_id = $2
              )
            )) AS m_city,
            ($3::uuid IS NOT NULL AND (
              EXISTS (SELECT 1 FROM user_territories ut WHERE ut.user_id = u.id AND ut.state_id = $3)
              OR EXISTS (
                SELECT 1 FROM employee_pincodes ep
                JOIN areas a ON a.pincode = TRIM(ep.pincode)
                JOIN districts d ON d.id = a.district_id
                WHERE ep.user_id = u.id AND d.state_id = $3
              )
            )) AS m_state,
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
    const reason =
      match === "pincode"
        ? `Covers pincode ${pincode}`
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
      reason,
      openLeads: r.open_leads,
      onLeave: r.status === "on_leave",
      recommended: false,
    };
  });

  candidates.sort(
    (a, b) =>
      MATCH_RANK[a.match] - MATCH_RANK[b.match] ||
      Number(a.onLeave) - Number(b.onLeave) ||
      a.openLeads - b.openLeads ||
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
