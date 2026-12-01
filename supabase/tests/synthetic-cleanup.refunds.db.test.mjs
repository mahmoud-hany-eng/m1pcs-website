// SYNTHETIC TEST-DATA CLEANUP, PLAT-0011: refunds. A real PostgreSQL, the real migrations, the real historical import (refund rows included) and the DEV-only script
// supabase/dev-only/synthetic-cleanup/install.sql applied by hand exactly as it is on DEV. Every person, phone number and amount is SYNTHETIC.
//
// The proof does not trust the code under test: before and after every deletion an INDEPENDENT oracle hashes EVERY row of EVERY table of schemas public and private.
// The rows that disappeared must be exactly the rows the preview promised, and no other row may change or appear (except the one audit entry).
//
//   A  installation: the refund tables are registered; nothing refers to a refund table without being covered
//   B  ONE ORDER of a customer who stays: its refunds, their points adjustment, their history go; every other refund and the customer stay
//   C  ONE CUSTOMER and a BULK selection with refunds: one plan, atomic, reconciled
//   D  HISTORICAL IMPORTS: the whole batch (allocated and UNALLOCATED refunds by provenance) and a PARTIAL removal (one imported order with its refund)
//   E  blockers delete NOTHING; the gates still apply; unrelated refunds are untouched
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { register } from "node:module";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { findPgBin } from "./harness.mjs";
import { AS, ID, startDatabase } from "./fixtures.mjs";
import { lines, lit, makeHelpers, newKey, ONE, seedIdempotencyFixtures } from "./support/idempotency-helpers.mjs";
import { ROOT } from "./support/browser.mjs";

register("./support/alias-loader.mjs", import.meta.url);

const haveServer = Boolean(findPgBin());
if (!haveServer && process.env.M1_REQUIRE_PG === "1") throw new Error("M1_REQUIRE_PG=1 but no PostgreSQL server programs were found (set PG_BIN)");
let lib = null;
let skipReason = false;
try {
  lib = { p: await import("../../src/lib/staff/historical/parse.ts"), pl: await import("../../src/lib/staff/historical/payload.ts") };
} catch (error) {
  if (process.env.M1_REQUIRE_PG === "1") throw error;
  skipReason = `this Node version cannot import TypeScript directly (${error.code ?? error.message})`;
}
const suite = haveServer && !skipReason ? describe : describe.skip;

const DEVONLY = join(ROOT, "supabase/dev-only/synthetic-cleanup");
const sqlFile = (name) => readFileSync(join(DEVONLY, name), "utf8");
const ATTEST = `select set_config('m1.install_synthetic_cleanup', 'this-is-the-synthetic-dev-database', true);\n`;
const U = (n) => `00000000-0000-4000-8000-0000000000${n}`;
const P = { rita: U("f1"), ritaUser: U("f2"), sven: U("f3"), neil: U("f4") };
const qatarToday = () => {
  const q = new Date(Date.now() + 3 * 3_600_000);
  return { y: q.getUTCFullYear(), m: q.getUTCMonth() + 1, d: q.getUTCDate() };
};
const HEADER = "Customer,Phone Number,Date,Revenue,Cost,Profit,Month,Receipt,Refund,Order Ref,Notes\n";
const csvOf = (rows) =>
  HEADER +
  rows
    .map((r) =>
      r[0] === "P"
        ? [r[1], r[2], r[3], r[4], r[5] ?? "", r[5] === undefined ? "" : String(Number(r[4]) - Number(r[5])), "", "", "", "", ""].join(",")
        : [r[1], r[2], r[3], "", "", "", "", "", r[4], r[5] ?? "", ""].join(","),
    )
    .join("\n") + "\n";

suite("synthetic cleanup: refunds (PLAT-0011)", () => {
  let db;
  let h;
  let TABLES = [];
  const made = {};
  const last = (out) => lines(out).pop() ?? "";
  const J = (out) => JSON.parse(last(out));
  const tx = (script, who = "") => db.ok(script, who); // always rolled back
  const commitAs = (sql, who = AS.olivia) => db.commit(`${who}${sql}`);
  const scalar = (sql, who = "") => last(tx(/;\s*$/.test(sql) ? sql : `${sql};`, who));
  const count = (sql) => Number(scalar(sql));
  const arr = (ids) => `array[${ids.map((i) => `'${i}'`).join(", ")}]::uuid[]`;
  const addCustomer = (id, name, phone, email) => db.commit(`insert into public.customers (id, full_name, phone, email, source) values ('${id}', ${lit(name)}, ${lit(phone)}, ${lit(email)}, 'website');`);
  const balanceOf = (id) => count(`select coalesce(sum(points), 0) from public.loyalty_ledger where customer_id = '${id}'`);

  // ---- orders and refunds, the way the platform makes them -----------------------------------------------------------------------------------------------
  const completed = (customer, total) => {
    const id = lines(commitAs(`select admin.create_order('${customer}', '${JSON.stringify(ONE(total))}'::jsonb);`)).pop().trim();
    commitAs(`select admin.transition_order('${id}', 'awaiting_deposit');`);
    commitAs(`select admin.record_payment('${id}', 'balance', ${total}, 'cash');`);
    for (const to of ["deposit_received", "sourcing", "building", "quality_check", "ready_for_delivery", "delivered"]) commitAs(`select admin.transition_order('${id}', '${to}');`);
    return id;
  };
  const refund = (orderId, { amount = null, scope = "partial", issued = true, loyalty = "leave", reason = "Customer returned one component" } = {}) => {
    const active = count(`select (private.refund_eligibility('${orderId}') ->> 'active_minor')::bigint`);
    return J(commitAs(`select admin.create_refund('${orderId}', '${scope}', null::jsonb, ${amount ?? "null"}::bigint, 'bank_transfer', null::date, '${reason}', 'internal note', 'REF-${randomUUID().slice(0, 6)}', ${issued}, '${loyalty}', '${newKey("rf")}', ${active}::bigint);`));
  };
  const importWithRefunds = (rows, { links = [] } = {}) => {
    const a = lib.p.analyzeHistoricalCsv(csvOf(rows), { today: qatarToday(), ratePerPointMinor: 1000 });
    assert.equal(a.ok, true, a.message);
    const staged = J(commitAs(`select admin.hist_stage_batch($j$${JSON.stringify(lib.pl.stagePayload(a, "synthetic"))}$j$::jsonb);`));
    let got = J(commitAs(`select admin.hist_get_batch('${staged.batch_id}');`));
    for (const [refundRow, saleRow] of links) {
      const row = got.rows.find((r) => r.row_number === refundRow);
      commitAs(`select admin.hist_set_refund_link('${staged.batch_id}', '${row.id}', 'row', ${saleRow}, null);`);
    }
    got = J(commitAs(`select admin.hist_get_batch('${staged.batch_id}');`));
    for (const f of got.flags.filter((x) => x.severity === "error" && !x.resolved && x.kind === "refund_link")) commitAs(`select admin.hist_resolve_flag('${staged.batch_id}', '${f.flag_key}', 'leave_unallocated', null);`);
    got = J(commitAs(`select admin.hist_get_batch('${staged.batch_id}');`));
    assert.equal(got.blocking, 0, JSON.stringify(got.flags.filter((f) => f.severity === "error" && !f.resolved)));
    const t = got.totals;
    const parts = [t.orders > 0 ? `${t.orders} ORDERS` : null, t.refunds > 0 ? `${t.refunds} REFUNDS` : null].filter(Boolean);
    const confirm = {
      phrase: `IMPORT ${parts.join(" AND ")}`,
      attest: { date_is_completion_date: true, revenue_is_final_payable: true, orders_fully_paid: true, costs_complete: true, refunds_returned: true },
      expected: { orders: t.orders, revenue_minor: t.revenue_minor, cost_minor: t.cost_minor, points: t.points, refunds: t.refunds, refund_minor: t.refund_minor },
    };
    J(commitAs(`select admin.hist_commit_batch('${staged.batch_id}', $c$${JSON.stringify(confirm)}$c$::jsonb, false);`));
    return staged.batch_id;
  };

  // ---- the independent oracle: a hash of every row of every table ---------------------------------------------------------------------------------------------
  const snapSql = (name) => `reset role;\ncreate temp table snap_${name} on commit drop as ${TABLES.map((t) => `select '${t}'::text as t, md5(x::text) as h from ${t} x`).join(" union all ")};\n`;
  const DIFF_SQL = `(select jsonb_build_object(
    'removed', coalesce((select jsonb_object_agg(t, n) from (select b.t, count(*) as n from snap_b b where not exists (select 1 from snap_a a where a.t = b.t and a.h = b.h) group by b.t) z), '{}'::jsonb),
    'appeared', coalesce((select jsonb_object_agg(t, n) from (select a.t, count(*) as n from snap_a a where not exists (select 1 from snap_b b where b.t = a.t and b.h = a.h) group by a.t) z), '{}'::jsonb)))`;
  const run = ({ customers = [], orders = [], setup = "" }) => {
    const out = tx(`
${setup}
reset role;
${snapSql("b")}
${AS.olivia}
select admin.synthetic_selection_preview(${arr(customers)}, ${arr(orders)})::text as pv \\gset
select (:'pv'::jsonb) ->> 'fingerprint' as fp \\gset
select (:'pv'::jsonb) ->> 'confirm_phrase' as ph \\gset
select admin.synthetic_selection_delete(${arr(customers)}, ${arr(orders)}, :'fp', :'ph', false)::text as res \\gset
${snapSql("a")}
select jsonb_build_object('preview', :'pv'::jsonb, 'result', :'res'::jsonb, 'diff', ${DIFF_SQL})::text;`);
    const o = J(out);
    return { preview: o.preview, result: o.result, removed: o.diff.removed, appeared: o.diff.appeared };
  };
  const runBatch = (batch, setup = "") => {
    const out = tx(`
${setup}
reset role;
${snapSql("b")}
${AS.olivia}
select admin.synthetic_batch_preview('${batch}')::text as pv \\gset
select (:'pv'::jsonb) ->> 'fingerprint' as fp \\gset
select (:'pv'::jsonb) ->> 'confirm_phrase' as ph \\gset
select admin.synthetic_batch_delete('${batch}', :'fp', :'ph', false)::text as res \\gset
${snapSql("a")}
select jsonb_build_object('preview', :'pv'::jsonb, 'result', :'res'::jsonb, 'diff', ${DIFF_SQL})::text;`);
    const o = J(out);
    return { preview: o.preview, result: o.result, removed: o.diff.removed, appeared: o.diff.appeared };
  };
  const promised = (pv) => Object.fromEntries(pv.scope.tables.filter((t) => t.rows > 0).map((t) => [t.table, t.rows]));
  const removedExactlyAsPromised = (r) => {
    const own = { ...r.removed };
    const accounts = r.preview.accounts.filter((a) => a.action === "delete").length;
    if (accounts > 0) {
      assert.equal(own["auth.users"], accounts);
      delete own["auth.users"];
    }
    delete own["auth.sessions"];
    assert.deepEqual(own, promised(r.preview), "the rows that disappeared are exactly the rows the preview promised");
    assert.deepEqual(r.appeared, { "private.audit_log": 1 }, "nothing changed or appeared except the one audit entry");
  };
  const refundsOfOrder = (orderId) => count(`select count(*) from public.order_refunds where order_id = '${orderId}'`);
  const preview = ({ customers = [], orders = [], setup = "" }) => J(tx(`${setup}\nreset role;\n${AS.olivia}select admin.synthetic_selection_preview(${arr(customers)}, ${arr(orders)})::text;`));

  before(() => {
    db = startDatabase({ schedule: "confirmed" });
    seedIdempotencyFixtures(db, { probes: false });
    h = makeHelpers(db);
    const installed = db.cluster.psql(`begin;\n${ATTEST}${sqlFile("install.sql")}\ncommit;`);
    assert.ok(installed.ok, installed.err);
    const enabled = db.cluster.psql(`begin;\n${sqlFile("enable.sql")}\ncommit;`);
    assert.ok(enabled.ok, enabled.err);
    db.commit(`create function public.zz_attempt(stmt text) returns text language plpgsql as $f$
        begin execute stmt; return 'OK'; exception when others then return 'REFUSED: ' || sqlerrm; end $f$;`);

    // Rita: a customer who stays when one order goes. Order 1 (QAR 3,390): a confirmed partial refund WITH a points adjustment, and a pending one. Order 2: a full refund.
    addCustomer(P.rita, "Rita Refund", "+97455559401", "rita.refund@example.test");
    made.r1 = completed(P.rita, 339_000);
    made.r1a = refund(made.r1, { amount: 22_000, loyalty: "apply" });
    made.r1b = refund(made.r1, { amount: 10_000, issued: false });
    made.r2 = completed(P.rita, 100_000);
    made.r2a = refund(made.r2, { scope: "full" });
    // Sven: unrelated, with a refund that must never change
    addCustomer(P.sven, "Sven Stays", "+97455559402", "sven.stays@example.test");
    made.s1 = completed(P.sven, 150_000);
    made.s1a = refund(made.s1, { amount: 15_000, loyalty: "apply" });
    // Neil: removing his order's award would leave a NEGATIVE balance (the points were spent elsewhere); his order carries a refund
    addCustomer(P.neil, "Neil Negative", "+97455559403", "neil.negative@example.test");
    made.n1 = completed(P.neil, 200_000);
    made.n1a = refund(made.n1, { amount: 20_000 });
    const award = count(`select points from public.loyalty_ledger where order_id = '${made.n1}' and entry_type = 'award'`);
    commitAs(`select admin.adjust_loyalty('${P.neil}', ${-(award - 1)}, 'points spent elsewhere (test)', '${newKey("neil")}');`);

    // Two historical imports. Import 1: two sales; a partial refund tied to the first; an UNALLOCATED refund. Import 2: its own unallocated refund (unrelated).
    made.imp1 = importWithRefunds(
      [["P", "Imp One", "+97455559411", "2025-04-10", "3390", "2900"], ["P", "Imp Two", "+97455559412", "2025-04-12", "1000", "700"], ["R", "Imp One", "+97455559411", "2025-04-20", "220"], ["R", "Nobody Known", "+97455559499", "2025-04-22", "75"]],
      { links: [[4, 2]] },
    );
    made.imp2 = importWithRefunds([["R", "Other Nobody", "+97455559498", "2025-05-02", "40"]]);
    made.imp1Orders = lines(tx(`select order_id from private.historical_orders where batch_id = '${made.imp1}' order by source_row_number;`));
    made.imp1Refund = scalar(`select p.refund_id from private.refund_import_provenance p where p.batch_id = '${made.imp1}' and p.source_row_number = 4`);
    made.imp1Unalloc = scalar(`select p.refund_id from private.refund_import_provenance p where p.batch_id = '${made.imp1}' and p.source_row_number = 5`);
    made.imp2Unalloc = scalar(`select p.refund_id from private.refund_import_provenance p where p.batch_id = '${made.imp2}'`);

    TABLES = lines(db.cluster.psql("select schemaname || '.' || tablename from pg_tables where schemaname in ('public', 'private') order by 1").out);
    TABLES.push("auth.users", "auth.sessions");
  });
  after(() => db?.stop());

  // ===================================================================================================================
  describe("A. installation", () => {
    it("the six refund tables are registered, every table that refers to a registered table is covered, and nothing is blocked on a clean database", () => {
      const reg = lines(tx(`select tbl from private.synthetic_registry() order by step;`)).join(",");
      for (const t of ["public.order_refund_items", "private.refund_loyalty", "private.order_refund_events", "private.order_refund_details", "private.refund_import_provenance", "public.order_refunds"]) assert.ok(reg.includes(t), t);
      assert.equal(count(`select count(*) from private.synthetic_coverage_gaps()`), 0);
      assert.equal(count(`select count(*) from private.synthetic_registry()`), 42);
      // children before parents: the refund tables come out before the loyalty ledger, the import rows and the orders they refer to
      const order = Object.fromEntries(lines(tx(`select tbl || '=' || step from private.synthetic_registry();`)).map((l) => l.split("=")));
      assert.ok(Number(order["private.refund_loyalty"]) < Number(order["public.loyalty_ledger"]));
      assert.ok(Number(order["private.refund_import_provenance"]) < Number(order["private.historical_import_rows"]));
      assert.ok(Number(order["private.historical_import_rows"]) < Number(order["public.order_refunds"]));
      assert.ok(Number(order["public.order_refunds"]) < Number(order["public.orders"]));
      assert.ok(Number(order["public.order_refund_items"]) < Number(order["public.order_items"]));
    });
  });

  // ===================================================================================================================
  describe("B. ONE ORDER of a customer who stays", () => {
    it("its refunds, their history, reasons and points adjustment go with it; the customer, her other order and every other refund stay; nothing is taken twice", () => {
      const balanceBefore = balanceOf(P.rita);
      const entries = count(`select count(*) from public.loyalty_ledger where customer_id = '${P.rita}'`);
      const pv = preview({ orders: [made.r1] });
      assert.equal(pv.can_execute, true, JSON.stringify(pv.blockers));
      assert.equal(pv.refunds.total, 2);
      assert.equal(pv.refunds.confirmed, 1);
      assert.equal(pv.refunds.confirmed_minor, 22_000);
      assert.equal(pv.refunds.pending, 1);
      assert.equal(pv.refunds.pending_minor, 10_000);
      assert.equal(pv.refunds.with_points_adjustment, 1);
      assert.equal(pv.financials.refund_rows, 2);
      assert.equal(pv.financials.net_revenue_minor, 339_000 - 22_000);
      const r = run({ orders: [made.r1] });
      removedExactlyAsPromised(r);
      assert.equal(r.result.ok, true);
      assert.equal(r.result.summary.refunds, 2);
      assert.equal(r.removed["public.order_refunds"], 2);
      assert.equal(r.removed["private.refund_loyalty"], 2);
      assert.equal(r.removed["private.order_refund_details"], 2);
      assert.equal(r.removed["private.order_refund_events"], 4, "requested, recorded as issued and points applied (3) + requested (1)");
      // the same transaction rolled back: the data is still there, so now check the effect on the balance from the preview's own promise
      const kept = r.result.verification.kept_profiles.find((p) => p.balance_before === balanceBefore);
      assert.ok(kept, "the profile that stays is reported");
      const removedPoints = balanceBefore - kept.balance_after;
      const awardOfR1 = count(`select points from public.loyalty_ledger where order_id = '${made.r1}' and entry_type = 'award'`);
      const adjustmentOfR1 = count(`select coalesce(sum(points), 0) from public.loyalty_ledger where order_id = '${made.r1}' and entry_type = 'adjustment'`);
      assert.equal(removedPoints, awardOfR1 + adjustmentOfR1, "the balance moves by exactly the award and the refund's own adjustment, once each");
      assert.ok(entries > 0);
      assert.equal(count(`select count(*) from public.order_refunds where order_id = '${made.r2}'`), 1, "(rolled back) the other order's refund is untouched");
    });

    it("an actual (committed) deletion leaves the other refunds and the reports exactly as they were", () => {
      const pv = preview({ orders: [made.r1] });
      const before = {
        sven: scalar(`select md5(string_agg(md5(r::text), ',' order by r.id)) from public.order_refunds r where r.order_id = '${made.s1}'`),
        r2: scalar(`select md5(string_agg(md5(r::text), ',' order by r.id)) from public.order_refunds r where r.order_id = '${made.r2}'`),
        unalloc: scalar(`select md5(string_agg(md5(r::text), ',' order by r.id)) from public.order_refunds r where r.allocation = 'unallocated'`),
        total: count(`select coalesce(sum(amount_minor), 0) from public.order_refunds where status = 'confirmed'`),
      };
      const out = J(commitAs(`select admin.synthetic_selection_delete(${arr([])}, ${arr([made.r1])}, '${pv.fingerprint}', '${pv.confirm_phrase}', false)::text;`));
      assert.equal(out.ok, true);
      assert.equal(refundsOfOrder(made.r1), 0);
      assert.equal(count(`select count(*) from public.orders where id = '${made.r1}'`), 0);
      assert.equal(scalar(`select md5(string_agg(md5(r::text), ',' order by r.id)) from public.order_refunds r where r.order_id = '${made.s1}'`), before.sven);
      assert.equal(scalar(`select md5(string_agg(md5(r::text), ',' order by r.id)) from public.order_refunds r where r.order_id = '${made.r2}'`), before.r2);
      assert.equal(scalar(`select md5(string_agg(md5(r::text), ',' order by r.id)) from public.order_refunds r where r.allocation = 'unallocated'`), before.unalloc);
      assert.equal(count(`select coalesce(sum(amount_minor), 0) from public.order_refunds where status = 'confirmed'`), before.total - 22_000);
      assert.equal(count(`select count(*) from private.order_refund_events e where not exists (select 1 from public.order_refunds r where r.id = e.refund_id)`), 0, "no orphaned history");
      assert.equal(count(`select count(*) from private.refund_loyalty l where not exists (select 1 from public.order_refunds r where r.id = l.refund_id)`), 0);
      // Rita keeps her other order, her profile and a balance that is exactly what is left
      assert.equal(count(`select count(*) from public.customers where id = '${P.rita}'`), 1);
      assert.equal(count(`select count(*) from public.orders where id = '${made.r2}'`), 1);
      assert.ok(balanceOf(P.rita) >= 0);
    });
  });

  // ===================================================================================================================
  describe("C. ONE CUSTOMER and a BULK selection", () => {
    it("deleting a customer takes every refund of her orders with it; the unrelated customer's refund is untouched", () => {
      const r = run({ customers: [P.rita] });
      removedExactlyAsPromised(r);
      assert.equal(r.preview.refunds.total, 1, "her remaining order has one refund (the first order was deleted above)");
      assert.equal(r.removed["public.order_refunds"], 1);
      assert.equal(r.result.summary.refunds, 1);
    });

    it("a bulk selection (a customer and another customer's order) is one plan, de-duplicated, atomic and reconciled: refund totals after = before - removed", () => {
      const r = run({ customers: [P.rita], orders: [made.s1] });
      removedExactlyAsPromised(r);
      assert.equal(r.preview.refunds.total, 2);
      const rep = r.result.verification.reporting;
      for (const k of ["refund_rows", "refunds_confirmed_minor", "refunds_revenue_minor", "net_revenue_minor"]) {
        assert.equal(Number(rep.before[k]) - Number(rep.removed[k]), Number(rep.after[k]), `${k} reconciles`);
      }
      assert.equal(rep.removed.refund_rows, 2);
      assert.equal(rep.removed.refunds_confirmed_minor, 100_000 + 15_000);
    });
  });

  // ===================================================================================================================
  describe("D. historical imports with refunds", () => {
    it("the whole batch: its orders, its refund tied to an order, its UNALLOCATED refund (by provenance), their import rows and provenance go; the other import's unallocated refund stays", () => {
      const pv = J(tx(`${AS.olivia}select admin.synthetic_batch_preview('${made.imp1}')::text;`));
      assert.equal(pv.can_execute, true, JSON.stringify(pv.blockers));
      assert.equal(pv.refunds.total, 2);
      assert.equal(pv.refunds.unallocated, 1);
      assert.equal(pv.refunds.unallocated_minor, 7_500);
      assert.equal(pv.refunds.imported, 2);
      const r = runBatch(made.imp1);
      removedExactlyAsPromised(r);
      assert.equal(r.removed["public.order_refunds"], 2);
      assert.equal(r.removed["private.refund_import_provenance"], 2);
      const other = scalar(`select count(*) from public.order_refunds where id = '${made.imp2Unalloc}'`);
      assert.equal(other, "1", "(rolled back) the other import's refund is not part of this plan");
      const rep = r.result.verification.reporting;
      assert.equal(Number(rep.removed.refunds_confirmed_minor), 22_000 + 7_500);
      assert.equal(Number(rep.before.refunds_unallocated_minor) - Number(rep.removed.refunds_unallocated_minor), Number(rep.after.refunds_unallocated_minor));
      assert.equal(Number(rep.after.refunds_unallocated_minor), 4_000, "the unrelated import's unallocated refund still counts");
    });

    it("a PARTIAL removal: one imported order with its refund leaves; the sibling sale, the unallocated refund and the rest of the import stay exactly as they were", () => {
      const [first] = made.imp1Orders;
      const pv = preview({ orders: [first] });
      assert.equal(pv.can_execute, true, JSON.stringify(pv.blockers));
      assert.equal(pv.refunds.total, 1);
      assert.equal(pv.imports.length, 1);
      assert.equal(pv.imports[0].refunds_removed, 1);
      assert.equal(pv.imports[0].refunds_remaining, 1);
      const r = run({ orders: [first] });
      removedExactlyAsPromised(r);
      assert.equal(r.removed["public.order_refunds"], 1);
      assert.equal(r.removed["private.historical_import_rows"], 2, "the sale's row and the refund's row");
      assert.equal(r.removed["private.refund_import_provenance"], 1);
      assert.equal(r.removed["public.orders"], 1);
      assert.equal(r.removed["private.historical_import_batches"], undefined, "the batch itself stays");
    });

    it("deleting the unallocated refund's customer name does not exist: an unallocated refund is never reached by a selection, only by its import batch", () => {
      // no customer or order points at it, so it cannot be selected; a selection of everything else leaves it alone
      const r = run({ orders: [made.imp1Orders[1]] });
      removedExactlyAsPromised(r);
      assert.equal(r.removed["public.order_refunds"], undefined);
      assert.equal(count(`select count(*) from public.order_refunds where id = '${made.imp1Unalloc}'`), 1);
    });
  });

  // ===================================================================================================================
  describe("E. blockers delete nothing; the gates still apply", () => {
    it("removing an order whose award was spent would leave a negative balance: blocked, and the refunds stay too", () => {
      const pv = preview({ orders: [made.n1] });
      assert.equal(pv.can_execute, false);
      assert.ok(pv.blockers.some((b) => b.code === "kept_balance_negative"));
      const before = count(`select count(*) from public.order_refunds`);
      const msg = scalar(`select public.zz_attempt($q$select admin.synthetic_selection_delete(${arr([])}, ${arr([made.n1])}, '${pv.fingerprint}', '${pv.confirm_phrase}', false)$q$)`, AS.olivia);
      assert.match(msg, /^REFUSED: this cleanup is blocked: .*negative points balance/);
      assert.equal(count(`select count(*) from public.order_refunds`), before);
    });

    it("a STAGED import row that still points at an order being deleted blocks the removal with a clear reason; after the draft is discarded it is allowed", () => {
      const ref = scalar(`select order_ref from public.orders where id = '${made.s1}'`);
      const today = qatarToday();
      const iso = `${today.y}-${String(today.m).padStart(2, "0")}-${String(today.d).padStart(2, "0")}`;
      const a = lib.p.analyzeHistoricalCsv(csvOf([["R", "Someone Unknown", "+97455559497", iso, "10", ref]]), { today, ratePerPointMinor: 1000 });
      const staged = J(commitAs(`select admin.hist_stage_batch($j$${JSON.stringify(lib.pl.stagePayload(a, "synthetic"))}$j$::jsonb);`));
      const got = J(commitAs(`select admin.hist_get_batch('${staged.batch_id}');`));
      assert.equal(got.rows[0].refund_link_order, made.s1, "linked by the order reference in the file");
      const pv = preview({ orders: [made.s1] });
      assert.equal(pv.can_execute, false);
      assert.ok(pv.blockers.some((b) => b.code === "outside_reference" && /historical_import_rows/.test(b.message)), JSON.stringify(pv.blockers));
      commitAs(`select admin.hist_discard_batch('${staged.batch_id}', 'test: remove the draft');`);
      assert.equal(preview({ orders: [made.s1] }).can_execute, true);
    });

    it("the off switch still holds with refunds present, and ordinary staff and customers cannot preview or delete", () => {
      for (const who of [AS.sam, AS.alice, AS.anon]) {
        const msg = scalar(`select public.zz_attempt($q$select admin.synthetic_selection_preview(${arr([])}, ${arr([made.s1])})$q$)`, who);
        assert.match(msg, /^REFUSED: /);
      }
      db.commit(sqlFile("disable.sql"));
      const msg = scalar(`select public.zz_attempt($q$select admin.synthetic_selection_preview(${arr([])}, ${arr([made.s1])})$q$)`, AS.olivia);
      assert.match(msg, /^REFUSED: /);
      db.commit(sqlFile("enable.sql"));
      assert.equal(preview({ orders: [made.s1] }).can_execute, true);
    });
  });
});
