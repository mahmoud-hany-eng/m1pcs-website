// PLAT-0014: the refinements migration is REVERSIBLE and its recovery path is rehearsed on disposable PostgreSQL servers (nothing hosted): a database built from every migration BEFORE
// this one is compared with the same database after the migration and the rollback script. The rollback refuses to destroy cashback or package locations, does so only on an explicit
// confirmation, restores every function body exactly, and in every case leaves every existing record untouched.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { findPgBin } from "./harness.mjs";
import { AS, ID, startDatabase } from "./fixtures.mjs";
import { ROOT } from "./support/browser.mjs";

const haveServer = Boolean(findPgBin());
if (!haveServer && process.env.M1_REQUIRE_PG === "1") throw new Error("M1_REQUIRE_PG=1 but no PostgreSQL server programs were found (set PG_BIN)");
const suite = haveServer ? describe : describe.skip;

const MIGRATION = "20261209120000_owner_refinements.sql";
/** The release after this one (order status and nested live tracking) changes functions this migration also touches; it is rehearsed on its own. */
const NEWER = "20261210120000_order_status_and_tracking.sql";
const ROLLBACK = readFileSync(join(ROOT, "supabase/release/owner_refinements_rollback.sql"), "utf8");
const lines = (out) => out.split("\n").map((l) => l.trim()).filter(Boolean);

suite("the owner-refinements migration can be rolled back, and the rollback is rehearsed (PLAT-0014)", () => {
  let before_;
  let after_;
  const out = (db, sql, who = AS.superuser) => {
    const r = db.cluster.psql(`begin;\n${who}\\pset tuples_only on\n\\pset format unaligned\n${sql}\ncommit;`);
    assert.ok(r.ok, r.err);
    return lines(r.out).filter((l) => l !== "BEGIN" && l !== "COMMIT");
  };
  const shape = (db) => ({
    // every function of the three schemas, by signature AND body: a restored function must be the same text it was
    functions: out(db, "select n.nspname||'.'||p.proname||'('||pg_get_function_identity_arguments(p.oid)||'):'||md5(pg_get_functiondef(p.oid)) from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname in ('admin','private') and p.prokind='f' order by 1;"),
    tables: out(db, "select schemaname||'.'||tablename from pg_tables where schemaname in ('public','private') order by 1;"),
    eventColumns: out(db, "select column_name from information_schema.columns where table_schema='public' and table_name='order_package_events' order by 1;"),
  });
  const rollback = (db, confirm = "") => db.cluster.psql(`begin;\n${confirm ? `set m1.confirm_phase4_rollback = '${confirm}';\n` : ""}${ROLLBACK}\ncommit;`);

  before(() => {
    before_ = startDatabase({ schedule: "confirmed", before: MIGRATION });
    after_ = startDatabase({ schedule: "confirmed", before: NEWER });
  });
  after(() => {
    before_?.stop();
    after_?.stop();
  });

  it("the migration adds, and the rollback removes, exactly its own objects: every function body, table and column is what it was before the migration", () => {
    const base = shape(before_);
    const migrated = shape(after_);
    assert.notDeepEqual(migrated.tables, base.tables, "the migration added the cashback table");
    assert.ok(migrated.eventColumns.includes("location"));
    const r = rollback(after_);
    assert.ok(r.ok, r.err);
    assert.deepEqual(shape(after_), base, "functions (by body), tables, columns and the deletion registry are exactly what they were");
  });

  it("the rollback refuses while cashback or a location exists, changes nothing, and on an explicit confirmation discards only that data and restores the purchase-cost totals", () => {
    const db = startDatabase({ schedule: "confirmed", before: NEWER });
    try {
      const dep = "(admin.preview_deposit(100000) ->> 'amount_minor')::bigint";
      const order = out(db, `select admin.create_simple_order('${ID.custA}', 'bundle', 'Rehearsal bundle', 2, 100000, 'rollback-v2-1', ${dep});`, AS.olivia).pop();
      out(db, `select admin.add_order_cost_simple('${order}', gen_random_uuid(), 'Amazon US', 'a part', 40000);`, AS.olivia);
      out(db, `select admin.add_order_cashback('${order}', gen_random_uuid(), 'Amazon US', 'cashback', 3000);`, AS.olivia);
      const pack = out(db, `select id from public.order_packages where order_id = '${order}' and position = 1;`).pop();
      out(db, `select admin.update_order_package('${pack}', 'T1', 'Aramex', 'shipped', null, 'Doha');`, AS.olivia);
      const rows = () => out(db, "select (select count(*) from public.orders)||'/'||(select count(*) from private.order_costs)||'/'||(select count(*) from public.order_package_events)||'/'||(select md5(string_agg(to_jsonb(c)::text, ',' order by c.id)) from private.order_costs c);")[0];
      const existing = rows();
      assert.equal(out(db, `select actual_minor from private.order_cost_rollup() where order_id = '${order}';`)[0], "37000", "the net, with cashback");
      const refused = rollback(db);
      assert.ok(!refused.ok);
      assert.match(refused.err, /rolling back would destroy them/);
      assert.equal(out(db, "select count(*) from private.order_cashback;")[0], "1", "nothing was changed by the refusal");
      assert.equal(rows(), existing);
      const done = rollback(db, "discard-new-data");
      assert.ok(done.ok, done.err);
      assert.equal(rows(), existing, "orders, purchase costs and package updates are exactly what they were");
      assert.equal(out(db, `select actual_minor from private.order_cost_rollup() where order_id = '${order}';`)[0], "40000", "without cashback the cost is the purchase cost again");
      assert.equal(out(db, "select to_regclass('private.order_cashback') is null;")[0], "t");
      // the first release's own 5-argument update still works on the rolled-back database
      assert.ok(out(db, `select admin.update_order_package('${pack}', 'T1', 'Aramex', 'in_transit', 'moving');`, AS.olivia).length > 0);
    } finally {
      db.stop();
    }
  });

  it("the migration can be applied again after a rollback (the rollback leaves nothing behind that blocks it)", () => {
    const db = startDatabase({ schedule: "confirmed", before: NEWER });
    try {
      assert.ok(rollback(db).ok);
      const sql = readFileSync(join(ROOT, "supabase/migrations", MIGRATION), "utf8");
      const r = db.cluster.psql(`begin;\n${sql}\ncommit;`);
      assert.ok(r.ok, r.err);
      assert.equal(out(db, "select to_regclass('private.order_cashback') is not null;")[0], "t");
    } finally {
      db.stop();
    }
  });

  it("the snapshot script copies every table and function definition into closed schemas, records checksums that match the live tables, and never overwrites a snapshot", () => {
    const db = startDatabase({ schedule: "confirmed", before: MIGRATION });
    try {
      const script = readFileSync(join(ROOT, "supabase/release/owner_refinements_backup.sql"), "utf8");
      const run = () => db.cluster.psql(`begin;\n${script}\ncommit;`);
      const first = run();
      assert.ok(first.ok, first.err);
      assert.equal(out(db, "select count(*) from backup_v2._checksums c where c.source like 'public.%';")[0], out(db, "select count(*) from pg_tables where schemaname = 'public';")[0]);
      for (const source of ["public.orders", "public.customers", "private.audit_log", "private.order_costs"]) {
        const [schema, table] = source.split(".");
        const live = out(db, `select count(*) || '/' || coalesce(md5(string_agg(x::text, ',' order by x::text)), '') from ${schema}.${table} x;`)[0];
        const kept = out(db, `select row_count || '/' || checksum from backup_v2._checksums where source = '${source}';`)[0];
        assert.equal(kept, live, source);
      }
      assert.ok(Number(out(db, "select count(*) from backup_v2_private._function_defs where schema_name = 'admin';")[0]) > 50);
      assert.deepEqual(out(db, "select has_schema_privilege('anon','backup_v2','usage')::text || has_schema_privilege('authenticated','backup_v2_private','usage')::text;"), ["falsefalse"]);
      const again = run();
      assert.ok(!again.ok);
      assert.match(again.err, /never overwritten/);
    } finally {
      db.stop();
    }
  });

  it("a database that never had the migration says so instead of failing half way", () => {
    const r = rollback(before_);
    assert.ok(!r.ok);
    assert.match(r.err, /not applied: nothing to roll back/);
  });
});
