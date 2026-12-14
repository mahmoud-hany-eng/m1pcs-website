// PLAT-0019: the flexible-numbering migration is REVERSIBLE and its snapshot and rollback are rehearsed on disposable PostgreSQL servers (nothing hosted).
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
const MIGRATION = "20261215120000_flexible_order_numbering.sql";
const read = (rel) => readFileSync(join(ROOT, rel), "utf8");
const ROLLBACK = read("supabase/release/flexible_order_numbering_rollback.sql");
const BACKUP = read("supabase/release/flexible_order_numbering_backup.sql");

suite("the flexible order numbering migration can be rolled back, and the snapshot and rollback are rehearsed (PLAT-0019)", () => {
  let older;
  let live;
  const out = (db, sql, who = AS.superuser) => {
    const r = db.cluster.psql(`begin;\n${who}\\pset tuples_only on\n\\pset format unaligned\n${sql}\ncommit;`);
    assert.ok(r.ok, r.err);
    return r.out.split("\n").map((l) => l.trim()).filter((l) => l && l !== "BEGIN" && l !== "COMMIT");
  };
  const fnHashes = (db) => out(db, "select p.oid::regprocedure::text || ':' || md5(pg_get_functiondef(p.oid)) from pg_proc p where p.oid in ('private.reference_counter_guard()'::regprocedure, 'private.next_code(text)'::regprocedure, 'admin.assign_order_reference(uuid,text)'::regprocedure) order by 1;");
  const create = (db, ref = null) =>
    out(db, `${ref ? `select set_config('m1.requested_order_ref', '${ref}', true);\n` : ""}select admin.create_simple_order('${ID.custA}', 'component', 'Rollback ${ref ?? "auto"}', 1, 100000, 'rb-${ref ?? "auto"}-${Math.random()}', (admin.preview_deposit(100000) ->> 'amount_minor')::bigint);`, AS.olivia).pop();

  before(() => {
    older = startDatabase({ schedule: "confirmed", before: MIGRATION });
    live = startDatabase({ schedule: "confirmed", before: "20261216120000_historical_payments.sql" });
  });
  after(() => {
    older?.stop();
    live?.stop();
  });

  it("the migration adds only numbering objects: two tables, two triggers, and the new functions; the earlier ones keep their names", () => {
    const names = (db) => out(db, "select string_agg(n.nspname || '.' || p.proname, ',' order by 1) from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname in ('admin','private','public') and p.prokind = 'f';")[0].split(",");
    const before_ = new Set(names(older));
    const added = names(live).filter((n) => !before_.has(n)).sort();
    assert.deepEqual(added, [
      "admin.check_order_ref", "admin.next_order_ref_preview", "private.issue_order_ref", "private.order_ref_ledger_receipt", "private.order_ref_ledger_sync", "private.order_ref_problem",
      "private.order_ref_taken", "private.suggest_order_ref",
    ]);
    assert.deepEqual(out(live, "select string_agg(tablename, ',' order by tablename) from pg_tables where schemaname = 'private' and tablename in ('order_ref_ledger', 'order_ref_reservations');"), ["order_ref_ledger,order_ref_reservations"]);
  });

  it("the snapshot script copies every table and function definition and records matching checksums; it never overwrites an earlier snapshot", () => {
    const run = live.cluster.psql(`begin;\n${BACKUP}\ncommit;`);
    assert.ok(run.ok, run.err);
    const bad = out(live, "select count(*) from backup_v8._checksums c where c.row_count <> (select count(*) from public.orders) and c.source = 'public.orders';");
    assert.equal(bad[0], "0");
    assert.equal(out(live, "select (select count(*) from backup_v8._checksums) = (select count(*) from pg_tables where schemaname in ('public','private') and tablename not like 'backup%');")[0], "t");
    const again = live.cluster.psql(`begin;\n${BACKUP}\ncommit;`);
    assert.equal(again.ok, false);
    assert.match(again.err, /already exists; it is never overwritten/);
    live.cluster.psql("drop schema backup_v8 cascade; drop schema backup_v8_private cascade;");
  });

  it("the rollback restores the earlier numbering exactly, changes no order or reference, leaves the counter at or past every issued number, and the earlier rule then numbers the next order after them", () => {
    create(live, "261020");
    create(live, "261030");
    const auto = create(live);
    const orders = out(live, "select md5(string_agg(o::text, ',' order by o.id)) from public.orders o;")[0];
    const highest = Number(out(live, "select max(substr(order_ref, 4)::bigint) from public.orders where order_ref ~ '^261[0-9]{3,}$';")[0]);
    assert.ok(auto);
    const r = live.cluster.psql(`begin;\n${ROLLBACK}\ncommit;`);
    assert.ok(r.ok, r.err);
    assert.deepEqual(fnHashes(live), fnHashes(older), "the counter guard, next_code and assign_order_reference are exactly the earlier ones");
    assert.equal(out(live, "select md5(string_agg(o::text, ',' order by o.id)) from public.orders o;")[0], orders, "no order changed (no reference, no figure)");
    assert.equal(out(live, "select string_agg(tablename, ',') from pg_tables where schemaname = 'private' and tablename in ('order_ref_ledger', 'order_ref_reservations');")[0] ?? "", "");
    assert.equal(out(live, "select count(*) from pg_proc where proname in ('issue_order_ref', 'suggest_order_ref', 'order_ref_problem', 'next_order_ref_preview', 'check_order_ref');")[0], "0");
    assert.ok(Number(out(live, "select last_value from private.reference_counters where kind = 'O' and scope = '26';")[0]) >= highest);
    const after_ = out(live, `select substr(order_ref, 4)::bigint from public.orders where id = '${create(live)}';`)[0];
    assert.ok(Number(after_) > highest, `the earlier rule numbers the next order after ${highest}: ${after_}`);
    const refused = live.cluster.psql(`begin;\n${ROLLBACK}\nrollback;`);
    assert.equal(refused.ok, false);
    assert.match(refused.err, /not applied: nothing to roll back/);
  });
});
