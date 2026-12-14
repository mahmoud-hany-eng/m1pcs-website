// PLAT-0020: the expense form's parsing and the profit arithmetic of the Overview. No database.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { register } from "node:module";
register("./support/alias-loader.mjs", import.meta.url);
const { parseExpense, profitAfterExpenses, marginAfterExpensesBps, expenseTypeLabel, EXPENSE_TYPES } = await import("../../src/lib/staff/expenses.ts");

const form = (fields) => {
  const f = new FormData();
  for (const [k, v] of Object.entries(fields)) f.set(k, v);
  return f;
};
const GOOD = { expense_type: "advertising", description: "Instagram campaign", amount: "1,250.50", expense_date: "2026-12-10" };
const TODAY = "2026-12-14";

describe("business expense form (PLAT-0020)", () => {
  it("offers exactly the six expense types", () => {
    assert.deepEqual(EXPENSE_TYPES.map((t) => t.label), ["Advertising", "Subscription", "Licensing", "Transportation", "Equipment", "Other"]);
    assert.equal(expenseTypeLabel("licensing"), "Licensing");
  });
  it("reads a valid expense into minor units and a date, and does not need anything else", () => {
    const r = parseExpense(form(GOOD), TODAY);
    assert.ok(r.ok);
    assert.deepEqual(r.value, { type: "advertising", description: "Instagram campaign", amountMinor: 125050, date: "2026-12-10" });
    assert.ok(parseExpense(form({ ...GOOD, expense_date: TODAY }), TODAY).ok, "today is allowed");
  });
  it("rejects an unknown type, an empty or long description, a zero or unreadable cost, and a missing, future, impossible or too-old date", () => {
    for (const patch of [{ expense_type: "fuel" }, { expense_type: "" }, { description: "" }, { description: "x".repeat(201) }, { amount: "0" }, { amount: "abc" }, { amount: "-5" }, { expense_date: "" },
      { expense_date: "2026-12-15" }, { expense_date: "2026-02-31" }, { expense_date: "2019-12-31" }, { expense_date: "10/12/2026" }]) {
      assert.equal(parseExpense(form({ ...GOOD, ...patch }), TODAY).ok, false, JSON.stringify(patch));
    }
  });
  it("the Overview profit is the order profit minus the expenses: 5,000 - 380 = 4,620; negative when expenses are larger; unavailable stays unavailable", () => {
    assert.equal(profitAfterExpenses(500000, 38000), 462000);
    assert.equal(profitAfterExpenses(100000, 250000), -150000);
    assert.equal(profitAfterExpenses(500000, 0), 500000);
    assert.equal(profitAfterExpenses(null, 38000), null);
    // revenue 30,000, costs 25,000, expenses 380: the margin follows the new profit
    assert.equal(marginAfterExpensesBps(462000, 3000000), 1540);
    assert.equal(marginAfterExpensesBps(-150000, 3000000), -500);
    assert.equal(marginAfterExpensesBps(462000, 0), null);
    assert.equal(marginAfterExpensesBps(null, 3000000), null);
  });
});
