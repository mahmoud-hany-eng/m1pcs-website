// PLAT-0016: the account-unlink-and-tracking-visibility migration is REVERSIBLE; the snapshot and the rollback are rehearsed on disposable PostgreSQL servers (nothing hosted).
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
const MIGRATION = "20261211120000_account_unlink_and_tracking_visibility.sql";
const read = (rel) => readFileSync(join(ROOT, rel), "utf8");
const ROLLBACK = read("supabase/release/account_unlink_visibility_rollback.sql");
const BACKUP = read("supabase/release/account_unlink_visibility_backup.sql");
const lines = (out) => out.split("\n").map((l) => l.trim()).filter(Boolean);

suite("the account-unlink-and-visibility migration can be rolled back, and the rollback is rehearsed (PLAT-0016)", () => {
  let before_;
  let after_;
  const out = (db, sql, who = AS.superuser) => {
    const r = db.cluster.psql(`begin;\n${who}\\pset tuples_only on\n\\pset format unaligned\n${sql}\ncommit;`);
    assert.ok(r.ok, r.err);
    return lines(r.out).filter((l) => l !== "BEGIN" && l !== "COMMIT");
  };
  const shape = (db) => ({
    functions: out(db, "select n.nspname||'.'||p.proname||'('||pg_get_function_identity_arguments(p.oid)||'):'||md5(pg_get_functiondef(p.oid)) from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname in ('admin','private') and p.prokind='f' order by 1;"),
    columns: out(db, "select table_name||'.'||column_name from information_schema.columns where table_schema='public' and table_name in ('order_packages') order by 1;"),
    triggers: out(db, "select t.tgname from pg_trigger t join pg_class c on c.oid=t.tgrelid where not t.tgisinternal and c.relname='order_packages' order by 1;"),
    permissions: out(db, "select code from private.permissions order by 1;"),
    customerGrant: out(db, "select has_table_privilege('authenticated','public.order_packages','select')::text;"),
  });
  const rollback = (db, confirm = "") => db.cluster.psql(`begin;\n${confirm ? `set m1.confirm_visibility_rollback = '${confirm}';\n` : ""}${ROLLBACK}\ncommit;`);

  before(() => {
    before_ = startDatabase({ schedule: "confirmed", before: MIGRATION });
    after_ = startDatabase({ schedule: "confirmed", before: "20261212120000_customer_unification_and_receipts.sql" });
  });
  after(() => {
    before_?.stop();
    after_?.stop();
  });

  it("the rollback restores every function body, column, trigger, permission and the customer's table-wide read to what they were before the migration", () => {
    const base = shape(before_);
    assert.notDeepEqual(shape(after_), base);
    const r = rollback(after_);
    assert.ok(r.ok, r.err);
    assert.deepEqual(shape(after_), base);
  });

  it("the rollback refuses while a package keeps its tracking private (the customer could read it again), changes nothing, and on explicit confirmation restores the earlier behaviour without touching any record", () => {
    const db = startDatabase({ schedule: "confirmed", before: "20261212120000_customer_unification_and_receipts.sql" });
    try {
      const order = out(db, `select admin.create_simple_order('${ID.custA}', 'component', 'Rehearsal', 1, 100000, 'rollback-v4-order-1', (admin.preview_deposit(100000) ->> 'amount_minor')::bigint);`, AS.olivia).pop();
      out(db, `select admin.transition_order('${order}', 'awaiting_deposit');`, AS.olivia);
      out(db, `select admin.record_payment('${order}', 'deposit', (select deposit_required_minor from public.orders where id='${order}'), 'cash');`, AS.olivia);
      for (const to of ["deposit_received", "order_confirmed", "live_tracking"]) out(db, `select admin.transition_order('${order}', '${to}');`, AS.olivia);
      const pack = out(db, `select id from public.order_packages where order_id = '${order}';`).pop();
      out(db, `select admin.update_order_package('${pack}', 'SECRET-1', 'Aramex', 'shipped', 'Left', 'Doha', null);`, AS.olivia);
      const rows = () => out(db, "select (select count(*) from public.orders)||'/'||(select count(*) from public.payments)||'/'||(select count(*) from public.order_package_events)||'/'||(select md5(string_agg(o::text, ',' order by o.id)) from public.orders o);")[0];
      const existing = rows();
      const refused = rollback(db);
      assert.ok(!refused.ok);
      assert.match(refused.err, /keep their tracking number or carrier private/);
      assert.equal(rows(), existing);
      assert.equal(out(db, "select count(*) from information_schema.columns where table_name = 'order_packages' and column_name = 'share_tracking';")[0], "1", "nothing was changed by the refusal");
      const done = rollback(db, "expose-private-tracking");
      assert.ok(done.ok, done.err);
      assert.equal(rows(), existing);
      assert.equal(out(db, `select tracking_number from public.order_packages where id = '${pack}';`, AS.alice)[0], "SECRET-1", "after the rollback the owner of the order can read it again (the documented, confirmed consequence)");
      assert.equal(out(db, `select count(*) from public.order_packages where id = '${pack}';`, AS.bob)[0], "0", "row-level security is unchanged: nobody else can");
      assert.equal(out(db, `select tracking_number from public.order_packages where id = '${pack}';`)[0], "SECRET-1", "the stored value was never touched");
    } finally {
      db.stop();
    }
  });

  it("the snapshot script copies every table and function definition into closed schemas with matching checksums and never overwrites; a database without the migration says so", () => {
    const db = startDatabase({ schedule: "confirmed", before: MIGRATION });
    try {
      const first = db.cluster.psql(`begin;\n${BACKUP}\ncommit;`);
      assert.ok(first.ok, first.err);
      assert.equal(out(db, "select count(*) from backup_v4._checksums c where c.source like 'public.%';")[0], out(db, "select count(*) from pg_tables where schemaname = 'public';")[0]);
      const live = out(db, "select count(*) || '/' || coalesce(md5(string_agg(x::text, ',' order by x::text)), '') from public.order_packages x;")[0];
      assert.equal(out(db, "select row_count || '/' || checksum from backup_v4._checksums where source = 'public.order_packages';")[0], live);
      assert.deepEqual(out(db, "select has_schema_privilege('anon','backup_v4','usage')::text || has_schema_privilege('authenticated','backup_v4_private','usage')::text;"), ["falsefalse"]);
      const again = db.cluster.psql(`begin;\n${BACKUP}\ncommit;`);
      assert.ok(!again.ok);
      assert.match(again.err, /never overwritten/);
    } finally {
      db.stop();
    }
    const r = rollback(before_);
    assert.ok(!r.ok);
    assert.match(r.err, /not applied: nothing to roll back/);
  });
});
