// PLAT-0017 merge-reversal fix: the fix migration changes exactly two functions, and its rollback puts them back byte for byte (rehearsed on disposable PostgreSQL servers; nothing hosted).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { findPgBin } from "./harness.mjs";
import { AS, startDatabase } from "./fixtures.mjs";
import { ROOT } from "./support/browser.mjs";

const haveServer = Boolean(findPgBin());
if (!haveServer && process.env.M1_REQUIRE_PG === "1") throw new Error("M1_REQUIRE_PG=1 but no PostgreSQL server programs were found (set PG_BIN)");
const suite = haveServer ? describe : describe.skip;
const FIX = "20261213120000_fix_merge_reversal.sql";
const ROLLBACK = readFileSync(join(ROOT, "supabase/release/merge_reversal_fix_rollback.sql"), "utf8");

suite("the merge-reversal fix is additive and its rollback is rehearsed (PLAT-0017)", () => {
  let without;
  let withFix;
  const lines = (db, sql) => {
    const r = db.cluster.psql(`begin;\n${AS.superuser}\\pset tuples_only on\n\\pset format unaligned\n${sql}\ncommit;`);
    assert.ok(r.ok, r.err);
    return r.out.split("\n").map((l) => l.trim()).filter((l) => l && l !== "BEGIN" && l !== "COMMIT");
  };
  const fingerprint = (db) =>
    lines(db, "select n.nspname||'.'||p.proname||'('||pg_get_function_identity_arguments(p.oid)||'):'||md5(pg_get_functiondef(p.oid)) from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname in ('admin','private','public') and p.prokind='f' and p.proname not like 'pg\\_%' order by 1;").filter((l) => !l.includes("customer_merge_function_backups"));
  before(() => {
    without = startDatabase({ schedule: "confirmed", before: FIX });
    withFix = startDatabase({ schedule: "confirmed", before: "20261214120000_flexible_deposit_confirmation.sql" }); // the fix, and nothing later
  });
  after(() => {
    without?.stop();
    withFix?.stop();
  });

  it("the fix replaces exactly the reversal and the overview functions, and nothing else", () => {
    const a = new Map(fingerprint(without).map((l) => [l.slice(0, l.lastIndexOf(":")), l]));
    const b = new Map(fingerprint(withFix).map((l) => [l.slice(0, l.lastIndexOf(":")), l]));
    const changed = [...a.keys()].filter((k) => a.get(k) !== b.get(k)).sort();
    assert.deepEqual(changed, ["admin.customer_merge_overview(p_customer_id uuid)", "admin.reverse_customer_merge(p_merge_id uuid)"]);
    assert.deepEqual([...b.keys()].filter((k) => !a.has(k)), [], "no function was added");
  });

  it("the rollback puts both functions back exactly, changes no row, and refuses to run twice on a database without the fix", () => {
    const rowsBefore = lines(withFix, "select (select count(*) from public.customers)||':'||(select count(*) from public.orders)||':'||(select count(*) from public.customer_accounts)||':'||(select count(*) from private.customer_merges);")[0];
    const r = withFix.cluster.psql(`begin;\n${ROLLBACK}\ncommit;`);
    assert.ok(r.ok, r.err);
    assert.deepEqual(fingerprint(withFix), fingerprint(without), "the functions are exactly as before the fix");
    assert.equal(lines(withFix, "select (select count(*) from public.customers)||':'||(select count(*) from public.orders)||':'||(select count(*) from public.customer_accounts)||':'||(select count(*) from private.customer_merges);")[0], rowsBefore);
    const none = without.cluster.psql(`begin;\n${ROLLBACK}\nrollback;`);
    assert.ok(!none.ok);
    assert.match(none.err, /has not been applied/);
  });
});
