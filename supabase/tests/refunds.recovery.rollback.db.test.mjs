// PLAT-0011 (cost recovery): the rehearsed ROLLBACK (supabase/dev-only/refund-recovery/rollback.sql). A real PostgreSQL; three disposable databases:
//   * BEFORE  every migration except the two of the recovery release (what the hosted DEV project held before the release);
//   * AFTER   every migration (the release applied);
//   * the rollback applied to a copy of AFTER, which must then be indistinguishable from BEFORE (every function and its privileges, every constraint it narrows, the
//     import-row columns, the triggers, the table list), and the pair must apply again to the result.
// It also proves the rollback REFUSES, changing nothing, as soon as any part of the release has been used.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { register } from "node:module";
import { after, before, describe, it } from "node:test";
import { findPgBin } from "./harness.mjs";
import { AS, ID, startDatabase } from "./fixtures.mjs";
import { ONE, lines, seedIdempotencyFixtures } from "./support/idempotency-helpers.mjs";
import { ROOT } from "./support/browser.mjs";

register("./support/alias-loader.mjs", import.meta.url);
const haveServer = Boolean(findPgBin());
if (!haveServer && process.env.M1_REQUIRE_PG === "1") throw new Error("M1_REQUIRE_PG=1 but no PostgreSQL server programs were found (set PG_BIN)");
const suite = haveServer ? describe : describe.skip;

const ROLLBACK = readFileSync(join(ROOT, "supabase/dev-only/refund-recovery/rollback.sql"), "utf8");
const MIGRATIONS = ["20261202120000_refund_recovery_schema.sql", "20261202120100_refund_recovery_functions.sql"].map((f) => readFileSync(join(ROOT, "supabase/migrations", f), "utf8"));

const CATALOG = [
  `select 'fn ' || p.oid::regprocedure::text || ' ' || md5(pg_get_functiondef(p.oid)) || ' ' || coalesce(p.proacl::text, '-') from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname in ('admin', 'private', 'public') and p.prokind = 'f'`,
  `select 'con ' || conrelid::regclass::text || ' ' || conname || ' ' || pg_get_constraintdef(oid) from pg_constraint where connamespace in ('private'::regnamespace, 'public'::regnamespace)`,
  `select 'col ' || table_schema || '.' || table_name || '.' || column_name || ' ' || data_type || ' ' || is_nullable || ' ' || coalesce(column_default, '-') from information_schema.columns where table_schema in ('private', 'public')`,
  `select 'trg ' || tgrelid::regclass::text || ' ' || tgname || ' ' || tgenabled::text from pg_trigger where not tgisinternal`,
  `select 'tbl ' || schemaname || '.' || tablename from pg_tables where schemaname in ('private', 'public')`,
  `select 'idx ' || schemaname || '.' || indexname from pg_indexes where schemaname in ('private', 'public')`,
].join("\nunion all\n");

suite("the rollback of the cost-recovery release, rehearsed", () => {
  let beforeDb;
  let afterDb;
  const catalog = (db) => {
    const r = db.cluster.psql(`${CATALOG} order by 1;`);
    assert.ok(r.ok, r.err);
    const rows = lines(r.out);
    assert.ok(rows.length > 300, "the catalogue was read in full");
    return new Set(rows);
  };
  const diff = (a, b) => [[...a].filter((x) => !b.has(x)), [...b].filter((x) => !a.has(x))];
  const apply = (db, sql) => db.cluster.psql(`begin;\n${sql}\ncommit;`);

  before(() => {
    beforeDb = startDatabase({ schedule: "confirmed", before: "20261202120000_refund_recovery_schema.sql" });
    afterDb = startDatabase({ schedule: "confirmed", before: "20261203120000_refund_identity_without_recovery.sql" });
    for (const db of [beforeDb, afterDb]) seedIdempotencyFixtures(db, { probes: false });
  });
  after(() => {
    beforeDb?.stop();
    afterDb?.stop();
  });

  it("refuses, and changes nothing, as soon as the release has been used (a recovery recorded, then a recovery event)", () => {
    const o = lines(afterDb.commit(`${AS.olivia}select admin.create_order('${ID.custA}', '${JSON.stringify(ONE(100000))}'::jsonb);`)).pop().trim();
    afterDb.commit(`${AS.olivia}select admin.transition_order('${o}', 'awaiting_deposit');`);
    afterDb.commit(`${AS.olivia}select admin.record_payment('${o}', 'balance', 100000, 'cash');`);
    for (const to of ["deposit_received", "sourcing", "building", "quality_check", "ready_for_delivery", "delivered"]) afterDb.commit(`${AS.olivia}select admin.transition_order('${o}', '${to}');`);
    afterDb.commit(`${AS.olivia}select admin.add_order_cost('${o}', '${crypto.randomUUID()}', 'components', 'Components', 60000, 'actual', null, null::date, null);`);
    afterDb.commit(`${AS.olivia}select admin.create_refund('${o}', 'partial', null::jsonb, 10000::bigint, 'cash', null::date, 'returned', null, null, true, 'leave', 'rollback-1', 0::bigint, 5000::bigint);`);
    const state = catalog(afterDb);
    const refused = apply(afterDb, ROLLBACK);
    assert.equal(refused.ok, false);
    assert.match(refused.err, /REFUSED: recovered product costs are recorded/);
    const [gone, added] = diff(state, catalog(afterDb));
    assert.deepEqual([gone, added], [[], []], "a refused rollback changes nothing");
    assert.equal(afterDb.cluster.psql("select count(*) from private.refund_cost_recoveries").out.includes("1"), true, "and the recovery is still there");
  });

  it("on a database where nothing of the release was used, it puts the catalogue back exactly as it was before the release", () => {
    // a fresh copy: the release applied, nothing recorded
    const fresh = startDatabase({ schedule: "confirmed", before: "20261203120000_refund_identity_without_recovery.sql" });
    try {
      seedIdempotencyFixtures(fresh, { probes: false });
      const wanted = catalog(beforeDb);
      const [added, removed] = diff(catalog(fresh), wanted);
      assert.ok(added.length > 20 && removed.length > 20, `the release changed the catalogue (${added.length} added or changed, ${removed.length} replaced)`);
      const rolled = apply(fresh, ROLLBACK);
      assert.ok(rolled.ok, rolled.err);
      const [extra, missing] = diff(catalog(fresh), wanted);
      assert.deepEqual(extra, [], "nothing the release added is left");
      assert.deepEqual(missing, [], "nothing the earlier release had is missing");
      // and the release can be applied again
      for (const sql of MIGRATIONS) {
        const again = apply(fresh, sql);
        assert.ok(again.ok, again.err);
      }
      const [extra2, missing2] = diff(catalog(fresh), catalog(afterDb));
      assert.deepEqual([extra2.filter((x) => !x.startsWith("tbl ") && !x.startsWith("idx ")), missing2.filter((x) => !x.startsWith("tbl ") && !x.startsWith("idx "))], [[], []], "applied again, it is the release");
    } finally {
      fresh.stop();
    }
  });

  it("the rollback is a plain script outside supabase/migrations, takes no data and touches no order, payment, cost, refund or import", () => {
    // the statements of the script itself, without the bodies of the functions it restores (those are the earlier release's own code)
    const script = ROLLBACK.replace(/\$([a-z_]*)\$[\s\S]*?\$\1\$/g, "$$$$").replace(/--.*$/gm, "");
    assert.doesNotMatch(script, /\b(delete\s+from|truncate|insert\s+into|update\s+\S+\s+set)\b/i, "no row is written, changed or removed");
    assert.doesNotMatch(script, /\bdrop\s+table\b(?!\s+private\.refund_cost_recoveries\b)/i, "only the recovery ledger is dropped");
    assert.doesNotMatch(script, /\bdrop\s+column\b(?![^;]*refund_recovery)/i, "only the three recovery columns are dropped");
    assert.match(ROLLBACK, /REFUSED: the cleanup marker is enabled/);
  });
});
