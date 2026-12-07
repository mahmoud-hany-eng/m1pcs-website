// PLAT-0013: the pure logic of the simplified workflow: the form parsers, the order page's money, the refund impact, the vendor cell and the monthly report. LOCAL tests with plain
// inputs; what the database does with these values is proved in simplify.db.test.mjs.
import assert from "node:assert/strict";
import { register } from "node:module";
import { describe, test } from "node:test";

register("./support/alias-loader.mjs", import.meta.url);

let s = null;
let skip = false;
try {
  s = await import("../../src/lib/staff/simplify.ts");
} catch (error) {
  if (process.env.M1_REQUIRE_PG === "1") throw error;
  skip = `this Node version cannot import TypeScript directly (${error.code ?? error.message}); use Node 22.18 or newer`;
}
const form = (o) => {
  const f = new FormData();
  for (const [k, v] of Object.entries(o)) f.set(k, v);
  return f;
};
const suite = skip ? describe.skip : describe;

suite("the simplified workflow's pure logic (PLAT-0013)", () => {
  test("exactly three order types, seven vendors, three payment types and three methods", () => {
    assert.deepEqual(s.ORDER_TYPES.map((t) => t.label), ["Whole PC Order", "Individual Component Order", "Bundle Deal"]);
    assert.deepEqual([...s.VENDORS], ["Store974", "ABBASMA Store", "PCbuilder Qatar", "Amazon US", "Amazon Qatar", "Best Buy", "Aramex"]);
    assert.deepEqual(s.PAYMENT_TYPES.map((t) => t.label), ["Deposit Payment", "Finalized Payment", "PayLater"]);
    assert.deepEqual(s.SIMPLE_PAYMENT_METHODS.map((t) => t.label), ["Cash", "Card", "Fawran Transfer"]);
    assert.deepEqual(s.LEDGER_PURPOSE, { deposit: "deposit", finalized: "balance" });
  });

  test("a simple order needs a type, a one-line description, 1 to 20 packages and a price", () => {
    const ok = s.parseSimpleOrder(form({ order_type: "bundle", description: "Ryzen 5 9600X + Motherboard + 32GB RAM Bundle", packages: "2", total: "1,800.50" }), "c1");
    assert.ok(ok.ok);
    assert.deepEqual([ok.value.orderType, ok.value.packages, ok.value.totalMinor], ["bundle", 2, 180050]);
    assert.equal(s.parseSimpleOrder(form({ order_type: "component", description: "Gigabyte RTX 5070 12GB", total: "2500" }), "c1").value.packages, 1, "one package by default");
    for (const bad of [{ order_type: "x" }, { description: "ab" }, { description: "two\nlines" }, { packages: "0" }, { packages: "21" }, { total: "0" }, { total: "abc" }, { total: "" }]) {
      const r = s.parseSimpleOrder(form({ order_type: "whole_pc", description: "A gaming PC", packages: "1", total: "1000", ...bad }), "c1");
      assert.equal(r.ok, false, JSON.stringify(bad));
    }
  });

  test("a cost is a vendor from the list, a description and an amount, and nothing else", () => {
    assert.ok(s.parseSimpleCost(form({ vendor: "Aramex", description: "Shipping charges", amount: "85" })).ok);
    assert.equal(s.parseSimpleCost(form({ vendor: "Walmart", description: "x", amount: "1" })).ok, false);
    assert.equal(s.parseSimpleCost(form({ vendor: "Aramex", description: "", amount: "1" })).ok, false);
    assert.equal(s.parseSimpleCost(form({ vendor: "Aramex", description: "x", amount: "-5" })).ok, false);
  });

  test("an earlier cost keeps its category and is shown honestly as having no vendor", () => {
    assert.deepEqual(s.vendorCell("Store974", "components"), { text: "Store974", legacy: false });
    const old = s.vendorCell(undefined, "international_shipping");
    assert.equal(old.legacy, true);
    assert.match(old.text, /Not recorded.*international shipping/);
  });

  test("a payment is a type, a method and an amount; PayLater is not a ledger purpose", () => {
    assert.ok(s.parseSimplePayment(form({ payment_type: "paylater", method: "card", amount: "500" })).ok);
    assert.equal(s.parseSimplePayment(form({ payment_type: "other", method: "card", amount: "500" })).ok, false);
    assert.equal(s.parseSimplePayment(form({ payment_type: "deposit", method: "bank_transfer", amount: "500" })).ok, false);
    assert.equal(s.parseSimplePayment(form({ payment_type: "deposit", method: "cash", amount: "0" })).ok, false);
    assert.equal(s.LEDGER_PURPOSE.paylater, undefined);
  });

  test("the order page's money: unknown costs give no profit, an incomplete cost gives an estimate, a complete one a final profit and margin", () => {
    const base = { orderValueMinor: 339000, refundedMinor: 0, recoveredMinor: 0, outstandingMinor: 100000 };
    assert.deepEqual(s.orderMoney({ ...base, costsMinor: null, costsComplete: false }), { outstandingMinor: 100000, costsMinor: null, profitMinor: null, profitKind: "none", marginBps: null });
    const est = s.orderMoney({ ...base, costsMinor: 300000, costsComplete: false });
    assert.deepEqual([est.profitMinor, est.profitKind, est.marginBps], [39000, "estimate", null], "no margin on an incomplete cost");
    const fin = s.orderMoney({ ...base, costsMinor: 300000, costsComplete: true });
    assert.deepEqual([fin.profitMinor, fin.profitKind, fin.marginBps], [39000, "final", 1150]);
    // refunds: QAR 3,390 order, QAR 220 refunded, QAR 170 of product cost recovered: the profit falls by QAR 50
    const withRefund = s.orderMoney({ orderValueMinor: 339000, costsMinor: 300000, costsComplete: true, refundedMinor: 22000, recoveredMinor: 17000, outstandingMinor: 0 });
    assert.equal(withRefund.profitMinor, 39000 - 5000);
  });

  test("the refund impact: revenue falls by the refund, profit by the refund less the recovered cost; a full refund is what remains", () => {
    assert.deepEqual(s.refundImpact(22000, 17000), { revenueReductionMinor: 22000, profitImpactMinor: -5000 });
    assert.deepEqual(s.refundImpact(22000, 0), { revenueReductionMinor: 22000, profitImpactMinor: -22000 });
    assert.equal(s.fullRefundAmount(120000), 120000);
    assert.equal(s.fullRefundAmount(-5), 0, "never more than what can still be refunded");
  });

  test("the monthly report: twelve months, the annual margin from the totals (not an average), dashes for no revenue", () => {
    const b = (month, rev, cost, profit, bps, extra = {}) => ({ month, completed_orders: rev > 0 ? 1 : 0, net_revenue_minor: rev, recorded_cost_minor: cost, profit_minor: profit, margin_bps: bps, profit_state: "verified", ...extra });
    const months = [b(1, 100000, 60000, 40000, 4000), b(2, 300000, 270000, 30000, 1000), b(3, 0, 0, null, null, { profit_state: "none" })];
    const report = { year: 2026, month: null, months, period: b(null, 400000, 330000, 70000, 1750), years: [2026], timezone: "Asia/Qatar", currency: "QAR" };
    const r = s.simpleReport(report);
    assert.equal(r.rows.length, 12);
    assert.deepEqual(r.rows.map((x) => x.month), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
    assert.equal(r.rows[0].marginText, "40.0%");
    assert.equal(r.rows[2].marginText, "—", "no revenue: no percentage");
    assert.equal(r.rows[11].profitMinor, null);
    assert.equal(r.total.marginText, "17.5%", "total profit over total revenue, not the mean of 40% and 10%");
    // a negative or zero revenue shows no percentage
    assert.equal(s.simpleRow(b(5, -1000, 0, -1000, -10000)).marginText, "—");
    // refunds and recoveries are taken from the report's own figures
    const withRefunds = s.simpleRow({ ...b(6, 200000, 150000, 50000, 2500), net_revenue_after_refunds_minor: 180000, adjusted_direct_costs_minor: 140000, profit_after_refunds_minor: 40000, margin_after_refunds_bps: 2222 });
    assert.deepEqual([withRefunds.revenueMinor, withRefunds.costsMinor, withRefunds.profitMinor, withRefunds.marginText], [180000, 140000, 40000, "22.2%"]);
    // a month with a completed order whose cost is missing is marked partial, never shown as complete
    assert.equal(s.simpleRow(b(7, 100000, 0, null, null, { profit_state: "unavailable" })).partial, true);
  });

  test("a package update needs a status, with limits on the free text", () => {
    assert.ok(s.parsePackageUpdate(form({ status: "shipped", tracking_number: "AB123", carrier: "Aramex" })).ok);
    assert.equal(s.parsePackageUpdate(form({ status: "teleported" })).ok, false);
    assert.equal(s.parsePackageUpdate(form({ status: "shipped", tracking_number: "x".repeat(81) })).ok, false);
    assert.equal(s.packageStatusLabel("arrived_in_qatar"), "Arrived in Qatar");
  });
});
