import { pool } from "../config/db";

// Shared teardown for the test*.ts scripts. The local DB holds real people's
// data, so every helper here deletes ONLY by the exact ids a script passes
// in (the records it created itself) - never by name or pattern.
//
// audit_log is polymorphic (entity_type + entity_id, no FK), so deleting a
// record never removes its History rows - they have to be deleted by id
// explicitly, for the record AND every child row created alongside it
// (opportunity, customer, contact, address, quote, consent, ...). entity_id
// values are UUIDs, so matching on entity_id alone (any entity_type) can
// only ever hit rows about these exact records.

export async function deleteAuditRowsFor(entityIds: string[]): Promise<void> {
  if (entityIds.length === 0) return;
  await pool.query("DELETE FROM audit_log WHERE entity_id = ANY($1::uuid[])", [entityIds]);
}

// Deletes the given leads plus everything hanging off them: opportunities,
// customers (+ contacts/addresses/invoices/... via cascade), activities,
// comments, quotes + versions, consents, shares, documents, tickets, and
// every audit_log row about any of those ids. One transaction, so a failure
// part-way never leaves a half-deleted lead behind.
export async function deleteLeadsCompletely(leadIds: string[]): Promise<void> {
  const ids = leadIds.filter(Boolean);
  if (ids.length === 0) return;

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const related = await client.query<{ id: string }>(
      `WITH opp AS (SELECT id FROM opportunities WHERE lead_id = ANY($1::uuid[])),
            cust AS (SELECT id FROM customers WHERE lead_id = ANY($1::uuid[])),
            act AS (SELECT id FROM activities WHERE lead_id = ANY($1::uuid[]) OR opportunity_id IN (SELECT id FROM opp)),
            quo AS (SELECT id FROM quotes WHERE lead_id = ANY($1::uuid[]) OR opportunity_id IN (SELECT id FROM opp)),
            tix AS (SELECT id FROM support_tickets WHERE lead_id = ANY($1::uuid[]))
       SELECT id FROM opp
       UNION SELECT id FROM cust
       UNION SELECT id FROM act
       UNION SELECT id FROM activity_comments WHERE activity_id IN (SELECT id FROM act)
       UNION SELECT id FROM quo
       UNION SELECT id FROM quote_versions WHERE quote_id IN (SELECT id FROM quo)
       UNION SELECT id FROM tix
       UNION SELECT id FROM support_ticket_messages WHERE ticket_id IN (SELECT id FROM tix)
       UNION SELECT id FROM customer_contacts WHERE customer_id IN (SELECT id FROM cust)
       UNION SELECT id FROM customer_addresses WHERE customer_id IN (SELECT id FROM cust)
       UNION SELECT id FROM invoices WHERE customer_id IN (SELECT id FROM cust)
       UNION SELECT id FROM payments WHERE customer_id IN (SELECT id FROM cust)
       UNION SELECT id FROM sales_orders WHERE customer_id IN (SELECT id FROM cust)
       UNION SELECT id FROM consents WHERE lead_id = ANY($1::uuid[])
       UNION SELECT id FROM lead_shares WHERE lead_id = ANY($1::uuid[])
       UNION SELECT id FROM lead_documents WHERE lead_id = ANY($1::uuid[])
       UNION SELECT id FROM lead_document_archive WHERE lead_id = ANY($1::uuid[])
       UNION SELECT id FROM whatsapp_messages WHERE lead_id = ANY($1::uuid[])`,
      [ids]
    );
    const allIds = [...ids, ...related.rows.map((r) => r.id)];
    await client.query("DELETE FROM audit_log WHERE entity_id = ANY($1::uuid[])", [allIds]);
    // Alerts about these leads (or their activities / deals) - they point at
    // records that are about to be gone.
    await client.query("DELETE FROM notifications WHERE entity_id = ANY($1::uuid[])", [allIds]);
    // customers.lead_id is ON DELETE RESTRICT, so customers go first (their
    // contacts/addresses/invoices/payments/... cascade from there). Every
    // other lead child (opportunities -> activities/quotes, consents,
    // shares, documents, tickets, ...) cascades from the lead itself.
    await client.query("DELETE FROM customers WHERE lead_id = ANY($1::uuid[])", [ids]);
    await client.query("DELETE FROM leads WHERE id = ANY($1::uuid[])", [ids]);
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

// Deletes throwaway users the script itself registered, plus every audit_log
// row they authored or that is about them. Only pass users created by THIS
// run - never a pre-existing/shared fixture account.
export async function deleteUsersCompletely(userIds: string[]): Promise<void> {
  const ids = userIds.filter(Boolean);
  if (ids.length === 0) return;
  await pool.query("DELETE FROM audit_log WHERE actor_id = ANY($1::uuid[]) OR entity_id = ANY($1::uuid[])", [ids]);
  await pool.query("DELETE FROM users WHERE id = ANY($1::uuid[])", [ids]);
}
