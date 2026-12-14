// PLAT-0019: the completed genuine order 261008 (the owner's verified figures) through the EXISTING completed-historical-order mechanism. A real PostgreSQL with the real migrations and
// synthetic fixtures (nothing hosted). The two actual payments are recorded through admin.record_historical_payments (PLAT-0019, Option A).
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
import { register } from "node:module";
register("./support/alias-loader.mjs", import.meta.url);
const { buildSql } = await import("../release/build_import_261008.mjs");
const read = (rel) => readFileSync(join(ROOT, rel), "utf8");
// The real customer's name and phone number are personal data and are never committed: the script is built here for a SYNTHETIC customer; the release builds it from a local file.
const SYNTHETIC = { customer: "Quentin Mareval", phone: "+974 5555 0261" };

suite("importing the completed order 261008 (PLAT-0019)", () => {
  let db;
  before(() => {
    db = startDatabase({ schedule: "confirmed" });
  });
  after(() => db?.stop());
  const val = (sql, who = AS.superuser) => {
    const r = db.cluster.psql(`begin;\n${who}\\pset tuples_only on\n\\pset format unaligned\n${sql}\ncommit;`);
    assert.ok(r.ok, r.err);
    return (r.out.split("\n").filter((l) => l && l !== "BEGIN" && l !== "COMMIT").pop() ?? "").trim();
  };
  const json = (sql, who = AS.olivia) => JSON.parse(val(sql, who));
  const run = (sql) => db.cluster.psql(`begin;\n${sql}\ncommit;`);
  const SQL = buildSql(SYNTHETIC);
  const month = (y, m) => json(`select (select x from jsonb_array_elements(admin.financial_report(${y}, ${m}) -> 'months') x where (x ->> 'month')::int = ${m})::text;`);
  const orderRows = () => val("select md5(string_agg(row_to_json(x)::text, '|' order by x.id)) from (select id, order_ref, total_minor, amount_paid_minor, completed_at, customer_id from public.orders where order_ref <> '261008') x;");
  const ids = {};

  it("imports the order for a NEW customer with the owner's figures and nothing invented: no e-mail, no address, one item line at the total, the placement date and the order type", () => {
    const before = { dec: month(2026, 12), nov: month(2026, 11), payments: val("select coalesce(sum(amount_minor), 0) || ':' || count(*) from public.payments;"), others: orderRows(), customers: val("select count(*) from public.customers;") };
    const r = run(SQL);
    assert.ok(r.ok, r.err);
    assert.match(r.err, /order 261008 imported for customer C26[0-9]+ with 1679 points/);
    const o = json("select row_to_json(o)::text from public.orders o where order_ref = '261008';");
    ids.order = o.id;
    assert.deepEqual([o.status, o.origin, o.total_minor, o.net_payable_minor, o.amount_paid_minor, o.balance_due_minor, o.fulfillment_type], ["delivered", "historical_import", 1679000, 1679000, 1679000, 0, "custom_pc_build"]);
    assert.match(val(`select (completed_at at time zone 'Asia/Qatar')::date::text from public.orders where id = '${o.id}';`), /^2026-12-11$/, "the fulfilment and financial order date");
    assert.match(val(`select (created_at at time zone 'Asia/Qatar')::date::text from public.orders where id = '${o.id}';`), /^2026-11-23$/, "the original placement date");
    const c = json(`select row_to_json(c)::text from public.customers c where id = '${o.customer_id}';`);
    assert.deepEqual([c.full_name, c.phone, c.source, c.email, c.delivery_address], ["Quentin Mareval", "+97455550261", "whatsapp", null, null]);
    assert.equal(val("select count(*) from public.customers;"), String(Number(before.customers) + 1), "exactly one customer was created");
    assert.equal(val(`select string_agg(description || '|' || quantity || '|' || unit_price_minor, ';') from public.order_items where order_id = '${o.id}';`), "AMD Ryzen 7 9800X3D + ASUS PRIME RTX 5080 Gaming PC|1|1679000");
    // the loyalty award: one entry, 1 point per QAR 10 on the final payable amount
    assert.equal(val(`select string_agg(entry_type || ':' || points, ',') from public.loyalty_ledger where order_id = '${o.id}';`), "award:1679");
    // revenue, cost and profit belong to December 2026 only
    const dec = month(2026, 12);
    assert.deepEqual([dec.net_revenue_minor - before.dec.net_revenue_minor, dec.actual_cost_minor - before.dec.actual_cost_minor, dec.profit_minor - (before.dec.profit_minor ?? 0), dec.completed_orders - before.dec.completed_orders], [1679000, 1409500, 269500, 1]);
    assert.equal(month(2026, 11).net_revenue_minor, before.nov.net_revenue_minor, "November revenue is untouched");
    assert.equal(dec.outstanding_balance_minor - before.dec.outstanding_balance_minor, 0);
    // the two actual payments: November +10,000 and December +6,790 of CASH, which add up to the amount the import recorded as paid (nothing counted twice)
    assert.equal(val(`select string_agg(to_char(received_at at time zone 'Asia/Qatar', 'YYYY-MM-DD') || ':' || amount_minor || ':' || method || ':' || purpose || ':' || coalesce(receipt_number, '-'), ',' order by received_at) from public.payments where order_id = '${o.id}';`),
      "2026-11-23:1000000:fawran:deposit:-,2026-12-11:679000:fawran:balance:-");
    assert.equal(val(`select amount_paid_minor || ':' || balance_due_minor from public.orders where id = '${o.id}';`), "1679000:0", "the paid amount is what the import recorded, not doubled");
    assert.equal(dec.cash_received_minor - before.dec.cash_received_minor, 679000);
    assert.equal(month(2026, 11).cash_received_minor - before.nov.cash_received_minor, 1000000);
    assert.equal(val("select coalesce(sum(amount_minor), 0) from public.payments;") - Number(before.payments.split(":")[0]), 1679000);
    // (the import mechanism keeps "placement date known" false for every imported order; the supplied placement date is only stored as the order's creation date, which no report reads)
    assert.equal(orderRows(), before.others, "no other order changed");
  });

  it("is idempotent: running it again creates no second order, customer, award or cost, and changes nothing", () => {
    const snap = () => val("select (select count(*) from public.orders) || ':' || (select count(*) from public.customers) || ':' || (select count(*) from public.loyalty_ledger) || ':' || (select count(*) from private.order_costs) || ':' || (select count(*) from private.historical_import_batches);");
    const before = snap();
    const r = run(SQL);
    assert.ok(r.ok, r.err);
    assert.match(r.err, /order 261008 already exists: nothing changed/);
    assert.equal(snap(), before);
  });

  it("the audit log names the release and the owner, and a customer or staff member without the import permission could not have run it", () => {
    assert.equal(val(`select count(*) from private.audit_log where action = 'historical_import.release_note' and entity_id = '${ids.order}';`), "1");
    assert.equal(val(`select count(*) from private.audit_log where action = 'historical_import.committed';`), "1");
    const sam = db.cluster.psql(`begin;\n${AS.sam}select admin.hist_stage_batch('{}'::jsonb);\nrollback;`);
    assert.equal(sam.ok, false);
    assert.match(sam.err, /permission denied/);
  });

  it("refuses to create a second profile for a customer who already exists (same phone number), and changes nothing", () => {
    const other = startDatabase({ schedule: "confirmed" });
    try {
      other.cluster.psql(`insert into public.customers (id, full_name, phone, source) values (gen_random_uuid(), 'Existing Person', '+974 5555 0261', 'whatsapp');`);
      const r = other.cluster.psql(`begin;\n${SQL}\ncommit;`);
      assert.equal(r.ok, false);
      assert.match(r.err, /a customer with this phone number or name already exists/);
      assert.equal(other.cluster.psql("select count(*) from public.orders where order_ref = '261008';").out.trim(), "0");
    } finally {
      other.stop();
    }
  });

  it("a failure at ANY step leaves nothing behind: when the payments cannot be recorded, no order, customer, award or payment remains", () => {
    const other = startDatabase({ schedule: "confirmed" });
    try {
      // the historical payment function is made to refuse (its migration is not what the script expects): the whole script is undone
      const replaced = other.cluster.psql("create or replace function admin.record_historical_payments(p_order_id uuid, p_payments jsonb, p_reason text) returns jsonb language plpgsql as $$ begin raise exception 'refused for this test'; end $$;");
      assert.ok(replaced.ok, replaced.err);
      const r = other.cluster.psql(`begin;\n${SQL}\ncommit;`);
      assert.equal(r.ok, false);
      assert.match(r.err, /refused for this test/);
      assert.equal(other.cluster.psql("select (select count(*) from public.orders where order_ref = '261008') || ':' || (select count(*) from public.customers where full_name = 'Quentin Mareval') || ':' || (select count(*) from public.payments where received_at < '2026-12-12');").out.trim(), "0:0:0");
    } finally {
      other.stop();
    }
  });
});
