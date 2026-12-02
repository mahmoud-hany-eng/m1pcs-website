// The database the Test data pages are drawn from, shared by the page-render test and the browser test: a real PostgreSQL 16 with the real migrations, the DEV-only SQL installed
// and switched on exactly as on DEV (supabase/dev-only/synthetic-cleanup), the repository's synthetic historical import COMMITTED (25 orders, 19 customers, 10,632 points), and
// three more customers: an ordinary synthetic one, one that does NOT look synthetic (built from parts so no scanned file holds a real-looking number), and one linked to a
// STAFF account. Every name and amount is synthetic.
//
// The caller must have registered support/page-render-loader.mjs (or alias-loader.mjs) first: the import uses the website's own TypeScript parser and payload builder.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { AS, ID, startDatabase } from "../fixtures.mjs";
import { ROOT } from "./browser.mjs";
import { lines, seedIdempotencyFixtures } from "./idempotency-helpers.mjs";

export const lit = (v) => (v === null || v === undefined ? "null" : `'${String(v).replaceAll("'", "''")}'`);
const SQL_DIR = join(ROOT, "supabase", "dev-only", "synthetic-cleanup");
const ATTEST = `select set_config('m1.install_synthetic_cleanup', 'this-is-the-synthetic-dev-database', true);\n`;
const sql = (name) => readFileSync(join(SQL_DIR, name), "utf8");

// Ids that cannot collide with the base fixture's customers.
export const U = (n) => `00000000-0000-4000-8000-5a5a5a0000${n}`;
export const CLEANUP_IDS = { plain: U("c1"), real: U("c2"), linked: U("c3") };
export const REAL_PHONE = ["+974", "33", "440011"].join("");
export const REAL_EMAIL = ["real.person", "mail.invalid"].join("@");

/** Switches the tool on or off in the database (the marker row), as the owner does on DEV with enable.sql / disable.sql. */
export const setEnabled = (db, on) => db.commit(sql(on ? "enable.sql" : "disable.sql"));

/** Starts the database and prepares everything described above. Returns { db, batch, ids, read, q, perms }. Call db.stop() when done. */
export async function startCleanupDatabase() {
  const db = startDatabase({ schedule: "confirmed" });
  try {
    seedIdempotencyFixtures(db, { probes: false });
    const installed = db.cluster.psql(`begin;\n${ATTEST}${sql("install.sql")}\ncommit;\n${sql("enable.sql")}`);
    assert.ok(installed.ok, installed.err);
    // These suites test the DEV-only cleanup's OWN gates: the owner of this database does not hold the administrative deletion permission (records.delete, PLAT-0012, tested in records.delete.db.test.mjs).
    assert.ok(db.cluster.psql("delete from private.role_permissions where permission_code = 'records.delete';").ok);

    const parse = await import("../../../src/lib/staff/historical/parse.ts");
    const payload = await import("../../../src/lib/staff/historical/payload.ts");
    const csv = readFileSync(join(ROOT, "supabase/tests/fixtures/historical/synthetic-historical-orders.csv"), "utf8");
    const qatar = new Date(Date.now() + 3 * 3_600_000);
    const analysis = parse.analyzeHistoricalCsv(csv, { today: { y: qatar.getUTCFullYear(), m: qatar.getUTCMonth() + 1, d: qatar.getUTCDate() }, ratePerPointMinor: 1000 });
    const body = JSON.stringify(payload.stagePayload(analysis, "synthetic-historical-orders.csv"));
    const batch = JSON.parse(lines(db.commit(`${AS.olivia}select admin.hist_stage_batch($j$${body}$j$::jsonb)::text;`)).pop()).batch_id;
    const got = JSON.parse(lines(db.commit(`${AS.olivia}select admin.hist_get_batch('${batch}')::text;`)).pop());
    const confirm = {
      phrase: `IMPORT ${got.totals.orders} ORDERS`,
      attest: { date_is_completion_date: true, revenue_is_final_payable: true, orders_fully_paid: true, costs_complete: true },
      expected: { orders: got.totals.orders, revenue_minor: got.totals.revenue_minor, cost_minor: got.totals.cost_minor, points: got.totals.points },
    };
    db.commit(`${AS.olivia}select admin.hist_commit_batch('${batch}', $c$${JSON.stringify(confirm)}$c$::jsonb, false);`);

    const ids = CLEANUP_IDS;
    db.commit(`insert into public.customers (id, full_name, phone, email, source) values
      ('${ids.plain}', 'Plain Page Customer', '+97455558801', 'plain.page@example.test', 'website'),
      ('${ids.real}', 'Genuine Looking Person', '${REAL_PHONE}', '${REAL_EMAIL}', 'website'),
      ('${ids.linked}', 'Staff Linked Page Customer', '+97455558802', 'linked.page@example.test', 'website');
      insert into public.customer_accounts (user_id, customer_id, linked_via) values ('${ID.sam}', '${ids.linked}', 'admin');`);

    const read = (statement, as = "") => lines(db.ok(/;\s*$/.test(statement) ? statement : `${statement};`, as)).pop() ?? "";
    const q = (statement, as = AS.olivia) => JSON.parse(read(statement, as));
    const perms = (as) => new Set(q("select coalesce(jsonb_agg(p), '[]'::jsonb)::text from admin.my_permissions() p", as));
    return { db, batch, ids, read, q, perms };
  } catch (error) {
    db.stop();
    throw error;
  }
}
