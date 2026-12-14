// PLAT-0019 (Option A): the owner's form for recording the actual payments of a settled historical order (parsing and its exact-total check). No database.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { register } from "node:module";
register("./support/alias-loader.mjs", import.meta.url);
const { parsePaymentLines } = await import("../../src/lib/staff/historical/forms.ts");

const form = (fields) => {
  const f = new FormData();
  for (const [k, v] of Object.entries(fields)) f.set(k, v);
  return f;
};
const GOOD = { amount_1: "10,000", date_1: "2026-11-23", method_1: "fawran", purpose_1: "deposit", amount_2: "6790", date_2: "2026-12-11", method_2: "fawran", purpose_2: "balance", reason: "the customer's Fawran transfers" };
const TODAY = "2026-12-14";

describe("the historical payments form (PLAT-0019)", () => {
  it("reads several payments in minor units, with their dates, and requires them to add up to exactly the recorded paid amount", () => {
    const r = parsePaymentLines(form(GOOD), 1679000, TODAY);
    assert.ok(r.ok);
    assert.deepEqual(r.payments, [
      { amount_minor: 1000000, received_on: "2026-11-23", method: "fawran", purpose: "deposit" },
      { amount_minor: 679000, received_on: "2026-12-11", method: "fawran", purpose: "balance" },
    ]);
    for (const wrong of [1678999, 1679001, 1000000]) {
      const bad = parsePaymentLines(form(GOOD), wrong, TODAY);
      assert.equal(bad.ok, false);
      assert.match(bad.errors.amount_1, /must add up exactly/);
    }
  });
  it("rejects a missing, future or malformed date, an unknown method or purpose, a zero amount, and an empty form, and needs a reason", () => {
    for (const patch of [{ date_2: "" }, { date_2: "2026-12-15" }, { date_2: "2026-02-31" }, { date_2: "2019-12-31" }, { method_1: "bitcoin" }, { purpose_1: "gift" }, { amount_1: "0" }, { amount_1: "abc" }, { reason: "" }]) {
      assert.equal(parsePaymentLines(form({ ...GOOD, ...patch }), 1679000, TODAY).ok, false, JSON.stringify(patch));
    }
    assert.equal(parsePaymentLines(form({ reason: "because" }), 1679000, TODAY).ok, false);
  });
  it("ignores empty rows, keeps an optional reference, and never takes the paid amount from the form", () => {
    const r = parsePaymentLines(form({ ...GOOD, receipt_1: "FW-1", paid_minor: "1" }), 1679000, TODAY);
    assert.ok(r.ok);
    assert.equal(r.payments[0].receipt_number, "FW-1");
    assert.equal(r.payments.length, 2);
  });
});
