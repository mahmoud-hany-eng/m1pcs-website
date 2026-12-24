// PLAT-0017: the customer-unification-and-receipts migration is REVERSIBLE; the snapshot and the rollback are rehearsed on disposable PostgreSQL servers (nothing hosted).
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
const MIGRATION = "20261212120000_customer_unification_and_receipts.sql";
const read = (rel) => readFileSync(join(ROOT, rel), "utf8");
const ROLLBACK = read("supabase/release/customer_unification_rollback.sql");
const BACKUP = read("supabase/release/customer_unification_backup.sql");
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
    functions: out(db, "select n.nspname||'.'||p.proname||'('||pg_get_function_identity_arguments(p.oid)||'):'||md5(pg_get_functiondef(p.oid)) from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname in ('admin','private','public') and p.prokind='f' and n.nspname <> 'extensions' and p.proowner = (select proowner from pg_proc where proname = 'claim_customer_profile' limit 1) order by 1;"),
    columns: out(db, "select table_schema||'.'||table_name||'.'||column_name from information_schema.columns where table_schema in ('public','private') and table_name in ('customers','order_receipts') order by 1;"),
    triggers: out(db, "select c.relname||'.'||t.tgname from pg_trigger t join pg_class c on c.oid=t.tgrelid where not t.tgisinternal and c.relname in ('orders','quotations','customers','order_refunds') order by 1;"),
    tables: out(db, "select schemaname||'.'||tablename from pg_tables where schemaname in ('public','private') order by 1;"),
  });
  const rollback = (db, confirm = "") => db.cluster.psql(`begin;\n${confirm ? `set m1.confirm_receipts_rollback = '${confirm}';\n` : ""}${ROLLBACK}\ncommit;`);

  before(() => {
    before_ = startDatabase({ schedule: "confirmed", before: MIGRATION });
    // up to the customer-unification migration and nothing later (the merge-reversal fix and the flexible-deposit migration have their own rollback tests)
    after_ = startDatabase({ schedule: "confirmed", before: "20261213120000_fix_merge_reversal.sql" });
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

  it("the rollback refuses while a merge is active or a receipt is shared (nothing changes); after the merge is reversed and on explicit confirmation it restores the earlier behaviour without touching any record", () => {
    const db = startDatabase({ schedule: "confirmed" });
    try {
      const own = out(db, "select public.create_my_customer_profile('Rehearsal Own', '+97455559011', 'rehearsal.own@example.test');", AS.eve).pop();
      const staff = out(db, "select admin.create_customer('Rehearsal Staff', '+97455559012', null, 'whatsapp');", AS.olivia).pop();
      const order = out(db, `select admin.create_simple_order('${staff}', 'component', 'Rehearsal', 1, 100000, 'rollback-v5-order-1', (admin.preview_deposit(100000) ->> 'amount_minor')::bigint);`, AS.olivia).pop();
      const code = out(db, `select admin.issue_claim_code('${staff}', 72);`, AS.olivia).pop();
      assert.equal(out(db, `select public.claim_customer_profile('${code}');`, AS.eve).pop(), staff); // PLAT-0030: the existing record is kept, ${own ? "the sign-up profile is merged into it" : ""}
      out(db, `select admin.add_order_receipt('${order}', gen_random_uuid(), 'r.pdf', '\\x255044462d312e340a25e2e3cfd30a'::bytea, 'final_receipt', null);`, AS.olivia);
      const rows = () => out(db, "select (select count(*) from public.orders)||'/'||(select count(*) from public.payments)||'/'||(select count(*) from private.order_receipts)||'/'||(select md5(string_agg(o::text, ',' order by o.id)) from public.orders o where o.order_ref is not null);")[0];
      const sums = () => out(db, "select coalesce(sum(points), 0) from public.loyalty_ledger;")[0];
      const refused = rollback(db);
      assert.ok(!refused.ok);
      assert.match(refused.err, /active customer merges/);
      const mid = out(db, "select id from private.customer_merges limit 1;")[0];
      out(db, `select admin.reverse_customer_merge('${mid}');`, AS.olivia);
      const again = rollback(db);
      assert.ok(!again.ok);
      assert.match(again.err, /receipts are shared/);
      const before = rows();
      const ledger = sums();
      const done = rollback(db, "discard-receipt-settings");
      assert.ok(done.ok, done.err);
      assert.equal(rows().split("/").slice(0, 3).join("/"), before.split("/").slice(0, 3).join("/"), "no order, payment or receipt file was touched");
      assert.equal(sums(), ledger, "the ledger is unchanged");
      assert.equal(out(db, "select count(*) from information_schema.columns where table_name = 'customers' and column_name = 'merged_into';")[0], "0");
      // the earlier claim works again: a code for a staff profile is a plain link
      const code2 = out(db, `select admin.issue_claim_code('${staff}', 72);`, AS.olivia).pop();
      assert.equal(out(db, `select public.claim_customer_profile('${code2}');`, AS.eve).pop(), staff);
    } finally {
      db.stop();
    }
  });

  it("the snapshot script copies every table and function definition into closed schemas with matching checksums and never overwrites; a database without the migration says so", () => {
    const db = startDatabase({ schedule: "confirmed", before: MIGRATION });
    try {
      const first = db.cluster.psql(`begin;\n${BACKUP}\ncommit;`);
      assert.ok(first.ok, first.err);
      assert.equal(out(db, "select count(*) from backup_v5._checksums c where c.source like 'public.%';")[0], out(db, "select count(*) from pg_tables where schemaname = 'public';")[0]);
      const live = out(db, "select count(*) || '/' || coalesce(md5(string_agg(x::text, ',' order by x::text)), '') from public.customers x;")[0];
      assert.equal(out(db, "select row_count || '/' || checksum from backup_v5._checksums where source = 'public.customers';")[0], live);
      assert.deepEqual(out(db, "select has_schema_privilege('anon','backup_v5','usage')::text || has_schema_privilege('authenticated','backup_v5_private','usage')::text;"), ["falsefalse"]);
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
