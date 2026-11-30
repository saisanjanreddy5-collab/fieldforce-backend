import bcrypt from "bcryptjs";
import { randomUUID } from "crypto";
import { NextFunction, Request, Response } from "express";
import { pool } from "../config/db";
import { requirePermission } from "../middleware/permission-middleware";
import { ApiError } from "../utils/api-error";
import { ROLES } from "../utils/roles";

let failures = 0;

function assertEqual(label: string, actual: unknown, expected: unknown): void {
  const pass = actual === expected;
  console.log(`${pass ? "PASS" : "FAIL"} - ${label} (expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)})`);
  if (!pass) failures += 1;
}

interface FakeUser {
  id: string;
  role: string;
  managerId: string | null;
}

async function runMiddleware(permission: string, user?: FakeUser): Promise<{ nextCalled: boolean; error: unknown }> {
  const middleware = requirePermission(permission);
  const req = { user } as unknown as Request;
  const res = {} as Response;

  let nextCalled = false;
  let error: unknown = null;
  const next = ((err?: unknown) => {
    if (err) {
      error = err;
    } else {
      nextCalled = true;
    }
  }) as NextFunction;

  await middleware(req, res, next);
  return { nextCalled, error };
}

// The middleware resolves permissions from the real users row (by id), not
// from req.user.role - so each role needs a real (throwaway) account.
async function createUser(role: string, runTag: string, createdUserIds: string[]): Promise<FakeUser> {
  const passwordHash = await bcrypt.hash("Password123", 4);
  const inserted = await pool.query<{ id: string }>(
    `INSERT INTO users (name, email, password_hash, role, is_active, status)
     VALUES ($1, $2, $3, $4, true, 'active') RETURNING id`,
    [`Perm Middleware Test ${role}`, `perm-mw-${role}-${runTag}@test.local`, passwordHash, role]
  );
  createdUserIds.push(inserted.rows[0].id);
  return { id: inserted.rows[0].id, role, managerId: null };
}

async function main(): Promise<void> {
  const runTag = String(Date.now());
  const createdUserIds: string[] = [];

  try {
    const admin = await createUser(ROLES.ADMIN, runTag, createdUserIds);
    const manager = await createUser(ROLES.MANAGER, runTag, createdUserIds);
    const agent = await createUser(ROLES.AGENT, runTag, createdUserIds);

    console.log("--- 1. Admin + existing valid permission -> next() ---");
    let r = await runMiddleware("leads.view", admin);
    assertEqual("admin + leads.view calls next()", r.nextCalled, true);

    console.log("\n--- 2. Manager + permission they have -> next() ---");
    r = await runMiddleware("leads.view", manager);
    assertEqual("manager + leads.view calls next()", r.nextCalled, true);

    console.log("\n--- 3. Agent + permission they have -> next() ---");
    r = await runMiddleware("leads.view", agent);
    assertEqual("agent + leads.view calls next()", r.nextCalled, true);

    console.log("\n--- 4. Agent + permission they do NOT have -> 403 ---");
    r = await runMiddleware("users.create", agent);
    assertEqual("agent + users.create does not call next()", r.nextCalled, false);
    assertEqual("agent + users.create yields an ApiError", r.error instanceof ApiError, true);
    assertEqual("agent + users.create -> 403", (r.error as ApiError)?.statusCode, 403);

    console.log("\n--- 5. Manager + permission they do NOT have -> 403 ---");
    r = await runMiddleware("users.create", manager);
    assertEqual("manager + users.create does not call next()", r.nextCalled, false);
    assertEqual("manager + users.create -> 403", (r.error as ApiError)?.statusCode, 403);

    // Roles are now read from the DB (whose CHECK constraint allows only the
    // four real roles), so an "unknown role" can only arrive as a forged
    // req.user.role claim or as an id with no users row - both must be denied.
    console.log("\n--- 6. Unknown role claim / nonexistent user -> safely denied ---");
    r = await runMiddleware("users.create", { ...agent, role: "superuser" });
    assertEqual("forged role claim on req.user is ignored (agent still denied users.create)", r.nextCalled, false);
    assertEqual("forged role claim -> 403", (r.error as ApiError)?.statusCode, 403);
    r = await runMiddleware("leads.view", { id: randomUUID(), role: "superuser", managerId: null });
    assertEqual("nonexistent user does not call next()", r.nextCalled, false);
    assertEqual("nonexistent user yields an ApiError", r.error instanceof ApiError, true);

    console.log("\n--- 7. Missing authenticated user/role -> safely denied ---");
    r = await runMiddleware("leads.view", undefined);
    assertEqual("missing user does not call next()", r.nextCalled, false);
    assertEqual("missing user -> 401", (r.error as ApiError)?.statusCode, 401);

    console.log("\n--- 8. Permission service/database failure -> safely denied, no internal error exposed ---");
    // A fresh user id so the permission cache can't answer without the DB.
    const uncachedAdmin = await createUser(ROLES.ADMIN, `${runTag}-b`, createdUserIds);
    const originalQuery = pool.query.bind(pool);
    pool.query = (() => {
      throw new Error("simulated DB connection failure - internal detail");
    }) as typeof pool.query;
    try {
      r = await runMiddleware("leads.view", uncachedAdmin);
    } finally {
      pool.query = originalQuery;
    }
    assertEqual("DB failure does not call next()", r.nextCalled, false);
    assertEqual("DB failure yields an ApiError", r.error instanceof ApiError, true);
    assertEqual("DB failure -> 403", (r.error as ApiError)?.statusCode, 403);
    assertEqual(
      "DB failure message does not leak internal detail",
      (r.error as ApiError)?.message.includes("simulated"),
      false
    );
  } finally {
    if (createdUserIds.length > 0) {
      await pool.query("DELETE FROM audit_log WHERE entity_id = ANY($1::uuid[])", [createdUserIds]);
      await pool.query("DELETE FROM users WHERE id = ANY($1::uuid[])", [createdUserIds]);
    }
  }

  console.log(`\n${failures === 0 ? "ALL ASSERTIONS PASSED" : `${failures} ASSERTION(S) FAILED`}`);
  if (failures > 0) {
    process.exitCode = 1;
  }
}

main()
  .then(() => pool.end())
  .catch((err) => {
    console.error(err);
    pool.end().finally(() => process.exit(1));
  });
