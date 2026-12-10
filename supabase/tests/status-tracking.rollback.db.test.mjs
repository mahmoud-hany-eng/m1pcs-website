// PLAT-0015: the order-status-and-tracking migration is REVERSIBLE and its recovery path is rehearsed on disposable PostgreSQL servers (nothing hosted): a database built from every
// migration BEFORE this one is compared with the same database after the migration and the rollback script (every function body, table, column, trigger and customer wording). The
// rollback refuses to destroy corrections, does so only on an explicit confirmation, and in every case leaves every order, payment, status history and shipment event untouched.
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

const MIGRATION = "20261210120000_order_status_and_tracking.sql";
const read = (rel) => readFileSync(join(ROOT, rel), "utf8");
const ROLLBACK = read("supabase/release/order_status_tracking_rollback.sql");
const BACKUP = read("supabase/release/order_status_tracking_backup.sql");
const lines = (out) => out.split("\n").map((l) => l.trim()).filter(Boolean);

suite("the order-status-and-tracking migration can be rolled back, and the rollback is rehearsed (PLAT-0015)", () => {
  let before_;
  let after_;
  const out = (db, sql, who = AS.superuser) => {
    const r = db.cluster.psql(`begin;\n${who}\\pset tuples_only on\n\\pset format unaligned\n${sql}\ncommit;`);
    assert.ok(r.ok, r.err);
    return lines(r.out).filter((l) => l !== "BEGIN" && l !== "COMMIT");
  };
  const shape = (db) => ({
    // every function of the schemas, by signature AND body: a restored function must be the same text it was
    functions: out(db, "select n.nspname||'.'||p.proname||'('||pg_get_function_identity_arguments(p.oid)||'):'||md5(pg_get_functiondef(p.oid)) from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname in ('admin','private') and p.prokind='f' order by 1;"),
    tables: out(db, "select schemaname||'.'||tablename from pg_tables where schemaname in ('public','private') order by 1;"),
    columns: out(db, "select table_schema||'.'||table_name||'.'||column_name from information_schema.columns where table_schema in ('public','private') and table_name in ('order_package_events','order_package_event_authors','orders','order_packages') order by 1;"),
    triggers: out(db, "select c.relname||'.'||t.tgname from pg_trigger t join pg_class c on c.oid = t.tgrelid where not t.tgisinternal and c.relnamespace = 'public'::regnamespace and c.relname in ('orders','order_packages','order_package_events') order by 1;"),
    wording: out(db, "select code||'|'||customer_label||'|'||customer_description from public.order_statuses order by code;"),
  });
  const rollback = (db, confirm = "") => db.cluster.psql(`begin;\n${confirm ? `set m1.confirm_status_tracking_rollback = '${confirm}';\n` : ""}${ROLLBACK}\ncommit;`);
  const create = (db, type, total, key) => out(db, `select admin.create_simple_order('${ID.custA}', '${type}', 'Rehearsal order', 2, ${total}, '${key}', (admin.preview_deposit(${total}) ->> 'amount_minor')::bigint);`, AS.olivia).pop();
  const toLive = (db, id) => {
    out(db, `select admin.transition_order('${id}', 'awaiting_deposit');`, AS.olivia);
    out(db, `select admin.record_payment('${id}', 'deposit', (select deposit_required_minor from public.orders where id='${id}'), 'cash');`, AS.olivia);
    for (const to of ["deposit_received", "order_confirmed", "live_tracking"]) out(db, `select admin.transition_order('${id}', '${to}');`, AS.olivia);
  };

  before(() => {
    before_ = startDatabase({ schedule: "confirmed", before: MIGRATION });
    after_ = startDatabase({ schedule: "confirmed", before: "20261211120000_account_unlink_and_tracking_visibility.sql" });
  });
  after(() => {
    before_?.stop();
    after_?.stop();
  });

  it("the migration changes exactly what it says, and the rollback restores every function body, column, trigger and customer wording to what it was before the migration", () => {
    const base = shape(before_);
    const migrated = shape(after_);
    assert.notDeepEqual(migrated.functions, base.functions);
    assert.ok(migrated.columns.includes("public.order_package_events.event_kind"));
    assert.ok(migrated.triggers.includes("orders.orders_guard_packages"), "the guard trigger is on orders");
    assert.ok(!base.triggers.includes("orders.orders_guard_packages"));
    assert.notDeepEqual(migrated.wording, base.wording);
    // additive: nothing the earlier release had is gone (only these objects are new)
    const added = migrated.functions.map((f) => f.split(":")[0]).filter((f) => !base.functions.map((g) => g.split(":")[0]).includes(f)).sort();
    assert.deepEqual(added, [
      "admin.correct_package_update(p_package_id uuid, p_tracking_number text, p_carrier text, p_status text, p_message text, p_location text, p_reason text)",
      "admin.order_test_mark(p_order_id uuid)",
      "admin.set_test_order(p_order_id uuid, p_is_test boolean)",
      "admin.transition_order_override(p_order_id uuid, p_to_status text, p_reason text, p_override_reason text)",
      "private.guard_packages_in_transit()",
      "private.is_test_order(p_order_id uuid)",
      "private.test_deletion_enabled()",
    ]);
    const r = rollback(after_);
    assert.ok(r.ok, r.err);
    assert.deepEqual(shape(after_), base, "functions (by body), tables, columns, triggers and the customer wording are exactly what they were");
  });

  it("the rollback refuses while a correction exists, changes nothing, and on an explicit confirmation discards only that data; orders, payments, history and ordinary events are exactly what they were", () => {
    const db = startDatabase({ schedule: "confirmed", before: "20261211120000_account_unlink_and_tracking_visibility.sql" });
    try {
      const order = create(db, "whole_pc", 100000, "rollback-v3-order-1");
      toLive(db, order);
      const pack = out(db, `select id from public.order_packages where order_id = '${order}' and position = 1;`).pop();
      out(db, `select admin.update_order_package('${pack}', 'T1', 'Aramex', 'shipped', 'Left the warehouse', 'Doha');`, AS.olivia);
      // a second order whose Live Tracking has ended takes the audited correction
      const done = create(db, "component", 80000, "rollback-v3-order-2");
      toLive(db, done);
      const donePack = out(db, `select id from public.order_packages where order_id = '${done}' and position = 1;`).pop();
      out(db, `select admin.update_order_package('${donePack}', 'T2', 'Aramex', 'arrived_in_qatar', 'Arrived', 'Doha');`, AS.olivia);
      out(db, `select admin.update_order_package('${out(db, `select id from public.order_packages where order_id = '${done}' and position = 2;`).pop()}', 'T3', 'Aramex', 'arrived_in_qatar', 'Arrived', 'Doha');`, AS.olivia);
      out(db, `select admin.transition_order('${done}', 'arrived_in_qatar');`, AS.olivia);
      out(db, `select admin.correct_package_update('${donePack}', 'T2', 'Aramex', 'arrived_in_qatar', 'Arrival corrected', 'Doha', 'the scan was late');`, AS.olivia);
      const rows = () => out(db, "select (select count(*) from public.orders)||'/'||(select count(*) from public.payments)||'/'||(select count(*) from private.order_status_history)||'/'||(select count(*) from public.order_package_events where message is not null and message <> 'Arrival corrected')||'/'||(select md5(string_agg(o::text, ',' order by o.id)) from public.orders o);")[0];
      const existing = rows();
      const refused = rollback(db);
      assert.ok(!refused.ok);
      assert.match(refused.err, /rolling back would destroy them/);
      assert.equal(out(db, "select count(*) from public.order_package_events where event_kind = 'correction';")[0], "1", "nothing was changed by the refusal");
      assert.equal(rows(), existing);
      const confirmed = rollback(db, "discard-new-data");
      assert.ok(confirmed.ok, confirmed.err);
      assert.equal(rows(), existing, "orders, payments, status history and ordinary shipment events are exactly what they were");
      assert.equal(out(db, "select count(*) from public.order_package_events where message = 'Arrival corrected';")[0], "1", "the correction row stays as a plain shipment update (its mark and reason are what is discarded)");
      assert.equal(out(db, "select count(*) from information_schema.columns where table_name = 'order_package_events' and column_name = 'event_kind';")[0], "0");
      // the earlier functions work on the rolled-back database, including on an order created while the release was live (a version-2 order)
      assert.equal(out(db, `select workflow_version from public.orders where id = '${order}';`)[0], "2");
      assert.ok(out(db, `select admin.update_order_package('${pack}', 'T1', 'Aramex', 'in_transit', 'moving', 'Dubai');`, AS.olivia).length > 0);
      assert.equal(out(db, `select count(*) from private.audit_log where action = 'order.package_correction';`)[0], "1", "the audit entry of the correction stays: the audit log is append-only");
      // the guard is gone with the release: an order can leave Live Tracking as it could before (the earlier behaviour)
      out(db, `select admin.transition_order('${order}', 'arrived_in_qatar');`, AS.olivia);
    } finally {
      db.stop();
    }
  });

  it("the snapshot script copies every table and function definition into closed schemas, records checksums that match the live tables, and never overwrites a snapshot", () => {
    const db = startDatabase({ schedule: "confirmed", before: MIGRATION });
    try {
      const run = () => db.cluster.psql(`begin;\n${BACKUP}\ncommit;`);
      const first = run();
      assert.ok(first.ok, first.err);
      assert.equal(out(db, "select count(*) from backup_v3._checksums c where c.source like 'public.%';")[0], out(db, "select count(*) from pg_tables where schemaname = 'public';")[0]);
      for (const source of ["public.orders", "public.customers", "public.order_package_events", "private.audit_log", "private.order_costs"]) {
        const [schema, table] = source.split(".");
        const live = out(db, `select count(*) || '/' || coalesce(md5(string_agg(x::text, ',' order by x::text)), '') from ${schema}.${table} x;`)[0];
        const kept = out(db, `select row_count || '/' || checksum from backup_v3._checksums where source = '${source}';`)[0];
        assert.equal(kept, live, source);
      }
      assert.ok(Number(out(db, "select count(*) from backup_v3_private._function_defs where schema_name = 'admin';")[0]) > 50);
      assert.deepEqual(out(db, "select has_schema_privilege('anon','backup_v3','usage')::text || has_schema_privilege('authenticated','backup_v3_private','usage')::text;"), ["falsefalse"]);
      // the earlier snapshots (backup_v2) are a different name: this script never touches them
      const again = run();
      assert.ok(!again.ok);
      assert.match(again.err, /never overwritten/);
    } finally {
      db.stop();
    }
  });

  it("a database that never had the migration says so instead of failing half way; the scripts are operator scripts, never migrations", () => {
    const r = rollback(before_);
    assert.ok(!r.ok);
    assert.match(r.err, /not applied: nothing to roll back/);
    for (const name of ["order_status_tracking_rollback.sql", "order_status_tracking_backup.sql"]) assert.doesNotMatch(name, /^\d{12,}_/);
    assert.match(read("supabase/release/README.md"), /order_status_tracking_backup\.sql/);
    assert.match(read("supabase/release/README.md"), /order_status_tracking_rollback\.sql/);
  });
});
