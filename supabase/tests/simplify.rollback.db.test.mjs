// PLAT-0013: the migration is REVERSIBLE and its recovery path is rehearsed on disposable PostgreSQL servers (nothing hosted): a database built from every migration BEFORE this one
// is compared with the same database after the migration and the rollback script. The rollback refuses to destroy data the new workflow created, does so only on an explicit
// confirmation, and in every case leaves every existing record untouched.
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

const MIGRATION = "20261208120000_admin_simplification.sql";
// a later release (PLAT-0014, rehearsed in refinements.rollback.db.test.mjs) is built on this one: its migration is left out of every database of this rehearsal
const LATER = "20261209120000_owner_refinements.sql";
const ROLLBACK = readFileSync(join(ROOT, "supabase/release/admin_simplification_rollback.sql"), "utf8");
const lines = (out) => out.split("\n").map((l) => l.trim()).filter(Boolean);

suite("the simplified-workflow migration can be rolled back, and the rollback is rehearsed (PLAT-0013)", () => {
  let before_;
  let after_;
  const out = (db, sql, who = AS.superuser) => {
    const r = db.cluster.psql(`begin;\n${who}\\pset tuples_only on\n\\pset format unaligned\n${sql}\ncommit;`);
    assert.ok(r.ok, r.err);
    return lines(r.out).filter((l) => l !== "BEGIN" && l !== "COMMIT");
  };
  const shape = (db) => ({
    registry: out(db, "select md5(pg_get_functiondef('private.record_registry()'::regprocedure));")[0],
    adminFunctions: out(db, "select proname||'('||pg_get_function_identity_arguments(oid)||')' from pg_proc where pronamespace='admin'::regnamespace order by 1;"),
    tables: out(db, "select schemaname||'.'||tablename from pg_tables where schemaname in ('public','private') order by 1;"),
    orderColumns: out(db, "select column_name from information_schema.columns where table_schema='public' and table_name='orders' order by 1;"),
    costColumns: out(db, "select column_name from information_schema.columns where table_schema='private' and table_name='order_costs' order by 1;"),
  });
  const rollback = (db, confirm = "") => db.cluster.psql(`begin;\n${confirm ? `set m1.confirm_phase3_rollback = '${confirm}';\n` : ""}${ROLLBACK}\ncommit;`);

  before(() => {
    before_ = startDatabase({ schedule: "confirmed", before: MIGRATION });
    after_ = startDatabase({ schedule: "confirmed", before: LATER });
  });
  after(() => {
    before_?.stop();
    after_?.stop();
  });

  it("the migration adds, and the rollback removes, exactly its own objects: the rolled-back database has the shape of the one built without it", () => {
    const base = shape(before_);
    const migrated = shape(after_);
    assert.notDeepEqual(migrated.tables, base.tables, "the migration added tables");
    assert.ok(migrated.orderColumns.includes("order_type") && migrated.costColumns.includes("vendor"));
    const r = rollback(after_);
    assert.ok(r.ok, r.err);
    assert.deepEqual(shape(after_), base, "tables, columns, admin functions and the deletion registry are exactly what they were");
  });

  it("the rollback refuses while the new workflow's data exists, changes nothing, and on an explicit confirmation discards only that data", () => {
    const db = startDatabase({ schedule: "confirmed", before: LATER });
    try {
      const orders = () => out(db, "select count(*)||'/'||coalesce(md5(string_agg((to_jsonb(o) - 'order_type')::text, ',' order by o.id)), '') from public.orders o;")[0];
      const dep = "(admin.preview_deposit(100000) ->> 'amount_minor')::bigint";
      const created = out(db, `select admin.create_simple_order('${ID.custA}', 'bundle', 'Rehearsal bundle', 2, 100000, 'rollback-1', ${dep});`, AS.olivia).pop();
      assert.ok(created);
      const existing = orders();
      const refused = rollback(db);
      assert.ok(!refused.ok);
      assert.match(refused.err, /rolling back would destroy them/);
      assert.equal(out(db, "select count(*) from public.order_packages;")[0], "2", "nothing was changed by the refusal");
      assert.equal(orders(), existing);
      const done = rollback(db, "discard-new-data");
      assert.ok(done.ok, done.err);
      assert.equal(orders(), existing, "every order row is exactly what it was (apart from the dropped order_type column)");
      assert.equal(out(db, "select to_regclass('public.order_packages') is null;")[0], "t");
    } finally {
      db.stop();
    }
  });

  it("the snapshot script copies every table and function definition into closed schemas, records checksums that match the live tables, and never overwrites a snapshot", () => {
    const db = startDatabase({ schedule: "confirmed", before: MIGRATION });
    try {
      const script = readFileSync(join(ROOT, "supabase/release/admin_simplification_backup.sql"), "utf8");
      const run = () => db.cluster.psql(`begin;\n${script}\ncommit;`);
      const first = run();
      assert.ok(first.ok, first.err);
      assert.equal(out(db, "select count(*) from backup_phase3._checksums c where c.source like 'public.%';")[0], out(db, "select count(*) from pg_tables where schemaname = 'public';")[0]);
      for (const source of ["public.orders", "public.customers", "private.audit_log", "public.payments"]) {
        const [schema, table] = source.split(".");
        const live = out(db, `select count(*) || '/' || coalesce(md5(string_agg(x::text, ',' order by x::text)), '') from ${schema}.${table} x;`)[0];
        const kept = out(db, `select row_count || '/' || checksum from backup_phase3._checksums where source = '${source}';`)[0];
        assert.equal(kept, live, source);
      }
      assert.ok(Number(out(db, "select count(*) from backup_phase3_private._function_defs where schema_name = 'admin';")[0]) > 50);
      assert.deepEqual(out(db, "select has_schema_privilege('anon','backup_phase3','usage')::text || has_schema_privilege('authenticated','backup_phase3_private','usage')::text;"), ["falsefalse"]);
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
