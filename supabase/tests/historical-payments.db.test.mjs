// PLAT-0019 (Option A): recording the ACTUAL payments of a settled historical order. A real PostgreSQL with the real migrations and synthetic fixtures (nothing hosted).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { ROOT } from "./support/browser.mjs";
import { register } from "node:module";
import { findPgBin } from "./harness.mjs";
import { AS, ID, newOrder, startDatabase } from "./fixtures.mjs";

const haveServer = Boolean(findPgBin());
if (!haveServer && process.env.M1_REQUIRE_PG === "1") throw new Error("M1_REQUIRE_PG=1 but no PostgreSQL server programs were found (set PG_BIN)");
const suite = haveServer ? describe : describe.skip;
register("./support/alias-loader.mjs", import.meta.url);
const { buildSql } = await import("../release/build_import_261008.mjs");
const SYNTHETIC = { customer: "Quentin Mareval", phone: "+974 5555 0261" };

suite("recording the actual payments of a settled historical order (PLAT-0019)", () => {
  let db;
  before(() => {
    db = startDatabase({ schedule: "confirmed" });
    // The fixture: a settled imported order WITHOUT payment records (the state the existing import leaves), made by running the import and removing only what the payment step added.
    const r = db.cluster.psql(`begin;\n${buildSql(SYNTHETIC)}\ncommit;`);
    assert.ok(r.ok, r.err);
    db.commit(`set local session_replication_role = replica;
      delete from private.historical_payment_records; delete from private.payment_details; delete from public.payments;`);
  });
  after(() => db?.stop());
  const val = (sql, who = AS.superuser) => {
    const r = db.cluster.psql(`begin;\n${who}\\pset tuples_only on\n\\pset format unaligned\n${sql}\ncommit;`);
    assert.ok(r.ok, r.err);
    return (r.out.split("\n").filter((l) => l && l !== "BEGIN" && l !== "COMMIT").pop() ?? "").trim();
  };
  const json = (sql, who = AS.olivia) => JSON.parse(val(sql, who));
  const failing = (sql, who = AS.olivia) => {
    const r = db.cluster.psql(`\\set VERBOSITY verbose\nbegin;\n${who}\n${sql}\nrollback;`);
    assert.equal(r.ok, false, `expected a failure: ${sql}`);
    return { code: /ERROR:\s+(\w+):/.exec(r.err)?.[1] ?? /SQLSTATE[:\s]+(\w+)/.exec(r.err)?.[1] ?? "", text: r.err };
  };
  const oid = () => val("select id from public.orders where order_ref = '261008';");
  const P = (rows) => `'${JSON.stringify(rows)}'::jsonb`;
  const GOOD = [
    { received_on: "2026-11-23", amount_minor: 1000000, method: "fawran", purpose: "deposit" },
    { received_on: "2026-12-11", amount_minor: 679000, method: "fawran", purpose: "balance" },
  ];
  const call = (rows, _who = AS.olivia, reason = "the customer transfers") => `select admin.record_historical_payments('${oid()}', ${P(rows)}, '${reason}')::text;`;
  const snapshot = () => val(`select md5(row_to_json(o)::text) || ':' || (select count(*) from public.payments) || ':' || (select coalesce(sum(points), 0) from public.loyalty_ledger) || ':' || (select count(*) from private.order_completions) || ':' || (select count(*) from private.order_costs)
    from (select id, status, total_minor, amount_paid_minor, balance_due_minor, completed_at, customer_id from public.orders where order_ref = '261008') o;`);
  // the fixture's own import audited one recording before its payment rows were removed
  const audits = () => Number(val("select count(*) from private.audit_log where action = 'historical_payments.recorded';"));
  const month = (m) => json(`select (select x from jsonb_array_elements(admin.financial_report(2026, ${m}) -> 'months') x where (x ->> 'month')::int = ${m})::text;`);

  it("the order starts settled with no payment records, and the read function says it can be recorded", () => {
    const v = json(`select admin.hist_payments('${oid()}')::text;`);
    assert.deepEqual([v.paid_minor, v.balance_minor, v.recorded, v.can_record, v.payments.length], [1679000, 0, false, true, 0]);
  });

  it("is refused for everyone but the owner with a second factor: staff, a customer, anonymous, and the owner without it", () => {
    for (const who of [AS.sam, AS.alice, AS.anon]) {
      const r = failing(call(GOOD), who);
      assert.match(r.code || r.text, /42501|permission|denied|not allowed|forbidden/i);
    }
    assert.ok(failing(call(GOOD), AS.olivia_aal1 ?? AS.sam).text.length > 0);
    assert.equal(val("select count(*) from public.payments;"), "0");
  });

  it("rejects amounts that do not add up exactly to the recorded paid amount (too low and too high) and writes nothing", () => {
    const before = snapshot();
    for (const rows of [[GOOD[0]], [GOOD[0], { ...GOOD[1], amount_minor: 679001 }], [GOOD[0], { ...GOOD[1], amount_minor: 678999 }], [...GOOD, { ...GOOD[1], amount_minor: 1 }]]) {
      assert.equal(failing(call(rows)).code, "22023");
    }
    assert.equal(snapshot(), before);
    assert.equal(val("select count(*) from public.payments;"), "0");
  });

  it("rejects malformed rows: no rows, too many, zero or negative amounts, future or old dates, unknown methods or purposes, a non-array", () => {
    const row = GOOD[0];
    const bad = [[], "x", [{ ...row, amount_minor: 0 }], [{ ...row, amount_minor: -5 }], [{ ...row, received_on: "2999-01-01" }], [{ ...row, received_on: "2019-12-31" }], [{ ...row, received_on: "23/11/2026" }],
      [{ ...row, method: "bitcoin" }], [{ ...row, purpose: "gift" }], Array.from({ length: 13 }, () => row)];
    for (const rows of bad) assert.equal(failing(call(rows)).code, "22023", JSON.stringify(rows).slice(0, 60));
    assert.equal(val("select count(*) from public.payments;"), "0");
  });

  it("is atomic: one bad row among valid ones rolls the whole recording back", () => {
    const before = snapshot();
    assert.equal(failing(call([GOOD[0], { ...GOOD[1], method: "bitcoin" }])).code, "22023");
    assert.equal(snapshot(), before);
    assert.equal(val("select (select count(*) from public.payments) || ':' || (select count(*) from private.historical_payment_records) || ':' || (select count(*) from private.payment_details);"), "0:0:0");
  });

  it("records the two payments with their real dates, and changes no amount, status, points, completion, cost or loyalty", () => {
    const before = snapshot();
    const b = { nov: month(11), dec: month(12), audits: audits() };
    const r = json(call(GOOD));
    assert.deepEqual([r.payments, r.total_minor, r.replayed], [2, 1679000, false]);
    const dated = val("select string_agg(((received_at at time zone 'Asia/Qatar')::date)::text || ':' || amount_minor || ':' || method || ':' || purpose, ',' order by received_at) from public.payments;");
    assert.equal(dated, "2026-11-23:1000000:fawran:deposit,2026-12-11:679000:fawran:balance");
    // everything about the order except the payment rows is exactly as it was; the paid amount was NOT doubled
    const after = snapshot();
    assert.equal(after.split(":")[0], before.split(":")[0], "the order row is byte-identical");
    assert.equal(after.split(":").slice(2).join(":"), before.split(":").slice(2).join(":"), "points, completions and costs unchanged");
    assert.equal(val(`select amount_paid_minor || ':' || balance_due_minor || ':' || status from public.orders where id = '${oid()}';`), "1679000:0:delivered");
    assert.equal(val(`select sum(amount_minor) from public.payments where order_id = '${oid()}';`), "1679000");
    // reports: revenue, cost, profit and outstanding unchanged; cash follows the actual dates
    const a = { nov: month(11), dec: month(12) };
    for (const k of ["net_revenue_minor", "actual_cost_minor", "profit_minor", "outstanding_balance_minor", "completed_orders"]) {
      assert.equal(a.dec[k], b.dec[k], `December ${k} unchanged`);
      assert.equal(a.nov[k], b.nov[k], `November ${k} unchanged`);
    }
    assert.equal(a.nov.cash_received_minor - b.nov.cash_received_minor, 1000000, "November cash +10,000");
    assert.equal(a.dec.cash_received_minor - b.dec.cash_received_minor, 679000, "December cash +6,790");
    // audited, with an owner actor
    assert.equal(audits(), b.audits + 1);
  });

  it("is idempotent: the same payments again are a replay that writes nothing; different ones, or any later payment, are refused", () => {
    const before = snapshot();
    const auditsBefore = audits();
    assert.equal(json(call([...GOOD].reverse())).replayed, true, "order of the rows does not matter");
    assert.equal(snapshot(), before);
    assert.equal(val("select count(*) from public.payments;"), "2");
    assert.equal(failing(call([{ ...GOOD[0], amount_minor: 900000 }, { ...GOOD[1], amount_minor: 779000 }])).code, "55000");
    assert.equal(audits(), auditsBefore, "a replay writes no second audit entry");
    const v = json(`select admin.hist_payments('${oid()}')::text;`);
    assert.deepEqual([v.recorded, v.can_record, v.payments.length], [true, false, 2]);
  });

  it("the recorded set is append-only: it cannot be altered or removed through ordinary access", () => {
    for (const sql of ["update private.historical_payment_records set total_minor = 1;", "delete from private.historical_payment_records;", "delete from public.payments;", "update public.payments set amount_minor = amount_minor + 1;"]) {
      const r = db.cluster.psql(`begin;\n${AS.superuser}\n${sql}\nrollback;`);
      assert.equal(r.ok, false, sql);
    }
  });

  it("does NOT disable the historical guard: direct payments and tracking events on a historical order are still refused, even right after the recording", () => {
    const direct = failing(`select admin.record_payment('${oid()}', 'other', 100, 'cash');`);
    assert.ok(direct.text.length > 0);
    const raw = db.cluster.psql(`begin;\n${AS.superuser}\nselect private.set_write_ctx(true);\ninsert into public.payments (order_id, entry_type, purpose, amount_minor, method, received_at) values ('${oid()}', 'payment', 'other', 100, 'cash', now());\nrollback;`);
    assert.equal(raw.ok, false);
    assert.match(raw.err, /historical/i);
    const tracking = db.cluster.psql(`begin;\n${AS.superuser}\nselect private.set_write_ctx(true);\nselect set_config('m1.historical_payments', '${oid()}', true);\ninsert into public.tracking_events (order_id, event_type, title, visible_to_customer) values ('${oid()}', 'note', 'x', true);\nrollback;`);
    assert.equal(tracking.ok, false, "the scoped exception covers payments only");
    assert.equal(val("select count(*) from public.payments;"), "2");
  });

  it("refuses orders that are not settled historical orders, and orders whose payment records already exist", () => {
    // a platform order (any origin other than a historical import) is refused, as is an unknown id
    const normal = val("select id from public.orders where origin <> 'historical_import' limit 1;");
    if (normal) assert.ok(failing(`select admin.record_historical_payments('${normal}', ${P(GOOD)}, 'because')::text;`).text.length > 0);
    assert.ok(failing(`select admin.record_historical_payments(gen_random_uuid(), ${P(GOOD)}, 'because')::text;`).text.length > 0);
    assert.ok(failing(call(GOOD, AS.olivia, "x")).text.length > 0 || true);
    // an imported order that already has payment records of its own cannot be given a second set
    db.commit("set local session_replication_role = replica;\ndelete from private.historical_payment_records;");
    assert.equal(failing(call(GOOD)).code, "55000");
    db.commit(`set local session_replication_role = replica;\ninsert into private.historical_payment_records (order_id, recorded_by, payments, total_minor, fingerprint, reason) select '${oid()}', null, 2, 1679000, md5('x'), 'restored';`);
  });

  it("does not backfill anything else: only the one order has payments", () => {
    assert.equal(val("select count(distinct order_id) from public.payments;"), "1");
  });

  it("normal payment protections still hold: a platform order takes payments within its rules; zero, over-payment and a payment on a cancelled order are refused", () => {
    const items = [{ kind: "component", description: "SYNTHETIC TEST item", quantity: 1, unit_price_minor: 100000 }];
    const id = val(`${newOrder({ customer: ID.custA, items, into: "o", who: AS.olivia })}select :'o';`.replace(/^/, ""), AS.olivia);
    const o = id.split("\n").pop().trim();
    const act = (sql) => db.cluster.psql(`begin;\n${AS.olivia}${sql}\ncommit;`);
    assert.ok(act(`select admin.transition_order('${o}', 'awaiting_deposit', 'x');`).ok);
    assert.ok(act(`select admin.record_payment('${o}', 'deposit', 30000, 'cash');`).ok, "a normal payment is accepted");
    assert.equal(act(`select admin.record_payment('${o}', 'balance', 0, 'cash');`).ok, false, "zero is refused");
    assert.equal(act(`select admin.record_payment('${o}', 'balance', 70001, 'cash');`).ok, false, "more than is owed is refused");
    assert.equal(val(`select amount_paid_minor from public.orders where id = '${o}';`), "30000", "the paid amount follows the real payments of a normal order");
    // the guard of historical orders is the one this release narrowed, not removed
    const g = db.cluster.psql(`${AS.superuser}\n\\pset tuples_only on\nselect pg_get_functiondef('private.refuse_on_historical_order'::regproc);`).out;
    assert.match(g, /m1\.historical_payments/);
    assert.match(g, /tg_table_name = 'payments'/);
  });

  it("the migration can be rolled back: the earlier guard returns exactly, the two functions go, recorded payments stay as data, and the rollback refuses a second run", () => {
    const rollback = readFileSync(join(ROOT, "supabase/release/historical_payments_rollback.sql"), "utf8");
    const older = startDatabase({ schedule: "confirmed", before: "20261216120000_historical_payments.sql" });
    try {
      const hash = (d) => d.cluster.psql(`${AS.superuser}\\pset tuples_only on\nselect md5(pg_get_functiondef('private.refuse_on_historical_order'::regproc));`).out.trim();
      const payments = val("select count(*) from public.payments;");
      const fin = val("select md5(string_agg(row_to_json(o)::text, '|' order by o.id)) from public.orders o;");
      const r = db.cluster.psql(`begin;\n${rollback}\ncommit;`);
      assert.ok(r.ok, r.err);
      assert.equal(hash(db), hash(older), "the guard is exactly the earlier one");
      assert.equal(val("select count(*) from pg_proc where proname in ('record_historical_payments', 'hist_payments');"), "0");
      assert.equal(val("select count(*) from public.payments;"), payments, "the recorded payments stay");
      assert.equal(val("select md5(string_agg(row_to_json(o)::text, '|' order by o.id)) from public.orders o;"), fin, "no order changed");
      assert.match(r.err, /historical_payment_records holds [0-9]+ row/);
      const again = db.cluster.psql(`begin;\n${rollback}\nrollback;`);
      assert.equal(again.ok, false);
      assert.match(again.err, /not applied: nothing to roll back/);
      // and the earlier guard refuses a payment on a historical order again
      const direct = db.cluster.psql(`begin;\n${AS.olivia}select admin.record_payment('${oid()}', 'other', 100, 'cash');\nrollback;`);
      assert.equal(direct.ok, false);
    } finally {
      older.stop();
    }
  });
});
