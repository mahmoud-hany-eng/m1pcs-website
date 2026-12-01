// PLAT-0011: the refund screens' pure rules. LOCAL tests, SYNTHETIC data only, no database.
//   * what the refund form may send and what it must say before anything is saved (parseRefundCreate / parseRefundConfirm);
//   * the refund receipt PDF: valid bytes, the wording for returned and for pending money, and the sentence that it is not a tax invoice;
//   * the customer's own refund view model: only recorded or returned refunds, a pending refund is never "refunded", the net is what the order cost after returns;
//   * the import wizard's refund forms: the owner's own marker rules, the correction, the link choice, and the confirmation of a mixed import.
// What the database does with all of it is proved in refunds.db.test.mjs, refunds.gateway.db.test.mjs and refunds.pages.db.test.mjs.
import assert from "node:assert/strict";
import { register } from "node:module";
import { describe, test } from "node:test";

register("./support/alias-loader.mjs", import.meta.url);

let m = null;
let skip = false;
try {
  m = {
    r: await import("../../src/lib/staff/refunds.ts"),
    pdf: await import("../../src/lib/platform/refund-pdf.ts"),
    vm: await import("../../src/lib/accounts/shared/view-models.ts"),
    f: await import("../../src/lib/staff/historical/forms.ts"),
  };
} catch (error) {
  if (process.env.M1_REQUIRE_PG === "1") throw error;
  skip = `this Node version cannot import TypeScript directly (${error.code ?? error.message}); use Node 22.18 or newer`;
}
const { r, pdf, vm, f } = m ?? {};

const ORDER = "11111111-2222-4333-8444-555555555555";
const ITEM_A = "aaaaaaaa-2222-4333-8444-555555555555";
const form = (fields) => {
  const data = new FormData();
  for (const [k, v] of Object.entries(fields)) if (v !== undefined && v !== null) data.set(k, String(v));
  return data;
};
const good = (over = {}) => ({
  order_id: ORDER, scope: "partial", amount: "220", method: "bank_transfer", refund_date: "", reason: "One component was returned", notes: "", reference: "",
  status: "pending", loyalty: "leave", expected_active_minor: "0", acknowledged: "yes", ...over,
});
const PDF_TEXT = (bytes) => bytes.toString("latin1");

describe("the refund form: what it will and will not accept", { skip }, () => {
  test("a complete partial refund is read exactly as typed, in integer minor units", () => {
    const parsed = r.parseRefundCreate(form(good({ amount: "1,000.50", reference: "FAWRAN-123", notes: "  customer called  " })));
    assert.equal(parsed.ok, true, JSON.stringify(parsed.errors));
    assert.equal(parsed.value.amountMinor, 100050);
    assert.equal(parsed.value.scope, "partial");
    assert.equal(parsed.value.issued, false);
    assert.equal(parsed.value.reference, "FAWRAN-123");
    assert.equal(parsed.value.notes, "customer called");
    assert.equal(parsed.value.expectedActiveMinor, 0);
  });

  test("recording is not marking money as returned: only the explicit 'issued' status says so", () => {
    assert.equal(r.parseRefundCreate(form(good())).value.issued, false);
    assert.equal(r.parseRefundCreate(form(good({ status: "issued" }))).value.issued, true);
    const unknown = r.parseRefundCreate(form(good({ status: "" })));
    assert.equal(unknown.ok, false);
    assert.ok(unknown.errors.status);
  });

  test("the acknowledgement is required and says what it is acknowledging", () => {
    const pending = r.parseRefundCreate(form(good({ acknowledged: "" })));
    assert.equal(pending.ok, false);
    assert.match(pending.errors.acknowledged, /does not send any money/);
    const issued = r.parseRefundCreate(form(good({ status: "issued", acknowledged: "" })));
    assert.match(issued.errors.acknowledged, /really been returned/);
  });

  test("a reason, a method, a real date, an amount and a stale-view figure are all required", () => {
    for (const [over, field] of [
      [{ reason: "ab" }, "reason"],
      [{ reason: "x".repeat(501) }, "reason"],
      [{ method: "cheque" }, "method"],
      [{ method: "" }, "method"],
      [{ refund_date: "2026-02-30" }, "refund_date"],
      [{ refund_date: "tomorrow" }, "refund_date"],
      [{ amount: "" }, "amount"],
      [{ amount: "0" }, "amount"],
      [{ amount: "-5" }, "amount"],
      [{ amount: "twelve" }, "amount"],
      [{ expected_active_minor: "" }, "form"],
      [{ expected_active_minor: "-1" }, "form"],
      [{ scope: "half" }, "scope"],
      [{ order_id: "not-an-id" }, "order_id"],
      [{ notes: "n".repeat(1001) }, "notes"],
      [{ reference: "r".repeat(121) }, "reference"],
    ]) {
      const parsed = r.parseRefundCreate(form(good(over)));
      assert.equal(parsed.ok, false, `${JSON.stringify(over)} must be refused`);
      assert.ok(parsed.errors[field], `${JSON.stringify(over)} must name ${field}, got ${JSON.stringify(parsed.errors)}`);
    }
  });

  test("a full refund needs no typed amount (the database says what is still refundable); a partial one needs an amount or items", () => {
    assert.equal(r.parseRefundCreate(form(good({ scope: "full", amount: "" }))).ok, true);
    const none = r.parseRefundCreate(form(good({ amount: "" })));
    assert.equal(none.ok, false);
    assert.ok(none.errors.amount);
    const byItem = r.parseRefundCreate(form(good({ amount: "", [`qty_${ITEM_A}`]: "1" })));
    assert.equal(byItem.ok, true, JSON.stringify(byItem.errors));
    assert.deepEqual(byItem.value.items, [{ item_id: ITEM_A, quantity: 1 }]);
  });

  test("item quantities are whole numbers keyed by real item ids; zero and blank mean 'not refunded'", () => {
    assert.deepEqual(r.parseRefundItems(form({ [`qty_${ITEM_A}`]: "0" })), { items: [], error: null });
    assert.deepEqual(r.parseRefundItems(form({ [`qty_${ITEM_A}`]: "" })), { items: [], error: null });
    assert.ok(r.parseRefundItems(form({ [`qty_${ITEM_A}`]: "1.5" })).error);
    assert.ok(r.parseRefundItems(form({ "qty_not-a-uuid": "1" })).error);
    assert.ok(r.parseRefundItems(form({ [`qty_${ITEM_A}`]: "-1" })).error);
  });

  test("a date is a real calendar day, never rolled over", () => {
    for (const ok of ["2026-02-28", "2024-02-29", "2026-12-01"]) assert.equal(r.isRealDay(ok), true, ok);
    for (const bad of ["2026-02-30", "2025-02-29", "2026-13-01", "2026-00-10", "26-12-01", "2026-12-1", "", "2019-12-31", "2101-01-01"]) assert.equal(r.isRealDay(bad), false, bad);
  });

  test("confirming needs the acknowledgement; an optional date, method, reference and points choice are checked", () => {
    const id = ORDER;
    assert.equal(r.parseRefundConfirm(form({ refund_id: id, acknowledged: "yes" })).ok, true);
    assert.equal(r.parseRefundConfirm(form({ refund_id: id })).ok, false);
    assert.ok(r.parseRefundConfirm(form({ refund_id: id, acknowledged: "yes", issued_on: "2026-02-30" })).errors.issued_on);
    assert.ok(r.parseRefundConfirm(form({ refund_id: id, acknowledged: "yes", method: "gold" })).errors.method);
    assert.ok(r.parseRefundConfirm(form({ refund_id: id, acknowledged: "yes", loyalty: "maybe" })).errors.loyalty);
    const full = r.parseRefundConfirm(form({ refund_id: id, acknowledged: "yes", issued_on: "2026-11-30", method: "fawran", reference: "TX-9", loyalty: "apply" }));
    assert.deepEqual(full.value, { refundId: id, issuedOn: "2026-11-30", method: "fawran", reference: "TX-9", loyalty: "apply", recovery: { set: false, minor: null } }, "the recovery is left as proposed unless the form states a different one");
  });

  test("the words a person reads before acting: the status label, the not-a-transfer sentence and the financial impact", () => {
    assert.match(r.NOT_A_TRANSFER, /does not send any money/);
    assert.equal(r.orderRefundLabel("partially_refunded"), "Partially refunded");
    assert.equal(r.orderRefundLabel("fully_refunded"), "Fully refunded");
    assert.equal(r.orderRefundLabel("none"), "");
    const fmt = (minor) => `QAR ${(minor / 100).toFixed(2)}`;
    const revenue = r.refundImpactLines({ amountMinor: 22000, revenueEffect: true, format: fmt });
    assert.match(revenue[0], /Net revenue is reduced by QAR 220\.00/);
    assert.match(revenue[1], /direct costs do not change/);
    const deposit = r.refundImpactLines({ amountMinor: 22000, revenueEffect: false, format: fmt });
    assert.match(deposit[0], /deposit returned/);
    assert.match(deposit[0], /revenue does not change/);
  });
});

describe("the refund receipt PDF", { skip }, () => {
  const base = { refundRef: "RF-2612-00001", orderRef: "O-2612-00007", customerName: "Alpha Test", scope: "partial", amountMinor: 22000, refundDate: "2026-12-01", method: "fawran", reference: "TX-0001", orderAmountMinor: 339000 };

  test("a returned refund is a valid PDF that says what was returned, when and how, and that it is not a tax invoice", () => {
    const bytes = pdf.buildRefundReceiptPdf({ ...base, status: "confirmed" });
    const text = PDF_TEXT(bytes);
    assert.ok(text.startsWith("%PDF-1.4"));
    assert.ok(text.trimEnd().endsWith("%%EOF"));
    for (const must of ["Refund receipt", "RF-2612-00001", "O-2612-00007", "Alpha Test", "Partial refund", "AMOUNT REFUNDED", "DATE REFUNDED", "QAR 220.00", "2026-12-01", "Fawran", "TX-0001", "QAR 3,390.00", "not a tax invoice"]) {
      assert.ok(text.includes(must), `the receipt carries "${must}"`);
    }
    assert.ok(!text.includes("NOT yet been returned"));
    // the cross-reference table is exact: every offset points at its own object
    const offsets = [...text.matchAll(/(\d{10}) 00000 n/g)].map((x) => Number(x[1]));
    offsets.forEach((offset, i) => assert.ok(text.slice(offset).startsWith(`${i + 1} 0 obj`), `object ${i + 1} is at its offset`));
    assert.equal(Number(/startxref\n(\d+)/.exec(text)[1]), text.indexOf("xref\n0 "));
  });

  test("a pending refund is a record, never a receipt: it says in words that the money has not been returned", () => {
    const text = PDF_TEXT(pdf.buildRefundReceiptPdf({ ...base, status: "pending" }));
    assert.ok(text.includes("Refund record \\(pending\\)"), "the title says it is a record, with the parentheses escaped as the PDF needs");
    assert.ok(text.includes("NOT yet been returned"));
    assert.ok(text.includes("not proof of payment"));
    assert.ok(text.includes("AMOUNT TO BE REFUNDED"));
    assert.ok(text.includes("DATE RECORDED"));
    assert.ok(!text.includes("AMOUNT REFUNDED"));
    assert.ok(!text.includes("DATE REFUNDED"));
    assert.ok(!text.includes("Refund receipt"));
    assert.ok(text.includes("not a tax invoice"));
  });

  test("hostile text cannot break the document: parentheses, backslashes and non-Latin characters are escaped or replaced", () => {
    const text = PDF_TEXT(pdf.buildRefundReceiptPdf({ ...base, status: "confirmed", customerName: "A) Tj ET (B \\ محمد", reference: "(x)" }));
    assert.ok(text.includes("A\\) Tj ET \\(B \\\\ ????"));
    assert.ok(text.includes("\\(x\\)"));
    assert.ok(text.includes("%%EOF"));
  });
});

describe("what a customer is shown of their refunds", { skip }, () => {
  const row = (over) => ({
    id: `id-${over.refund_ref}`, refund_ref: "RF-2612-00001", order_id: "o", customer_id: "c", allocation: "order", source: "staff", status: "confirmed", scope: "partial", amount_minor: 22000,
    currency: "QAR", method: "fawran", refund_date: "2026-12-01", revenue_effect: true, reference: null, created_at: "2026-12-01T09:00:00Z", confirmed_at: "2026-12-01T09:00:00Z", status_changed_at: "2026-12-01T09:00:00Z", ...over,
  });

  test("returned money is 'Refunded'; a recorded one says it has not been returned; the net counts only what was returned", () => {
    const view = vm.buildRefunds([row({}), row({ refund_ref: "RF-2612-00002", status: "pending", amount_minor: 10000, refund_date: "2026-12-05" })], 339000);
    assert.equal(view.refunds.length, 2);
    assert.equal(view.refunds[0].statusLabel, "Refunded");
    assert.equal(view.refunds[0].returned, true);
    assert.equal(view.refunds[1].statusLabel, "Recorded: not returned yet");
    assert.equal(view.refunds[1].returned, false);
    assert.equal(view.returnedMinor, 22000);
    assert.equal(view.pendingMinor, 10000);
    assert.equal(view.returned, "QAR 220.00");
    assert.equal(view.net, "QAR 3,170.00");
  });

  test("a cancelled, failed or corrected refund is never shown, even if the database ever sent one", () => {
    const view = vm.buildRefunds([row({ status: "cancelled" }), row({ refund_ref: "RF-2612-00003", status: "failed" }), row({ refund_ref: "RF-2612-00004", status: "corrected" })], 339000);
    assert.deepEqual(view.refunds, []);
    assert.equal(view.returnedMinor, 0);
    assert.equal(view.net, "QAR 3,390.00");
  });

  test("nothing in the customer's row or view carries a reason, a note, a staff id or a cost", () => {
    const view = vm.buildRefunds([row({})], null);
    assert.equal(view.net, null);
    const text = JSON.stringify(view);
    assert.doesNotMatch(text, /reason|note|staff|cost|profit|margin|loyalty/i);
  });
});

describe("the import wizard's refund forms", { skip }, () => {
  test("the owner's own refund marker needs the column and the text together, long enough to be meaningful", () => {
    assert.deepEqual(f.parseRefundMapping(form({})), { ok: true, mapping: null });
    assert.deepEqual(f.parseRefundMapping(form({ refund_marker_column: "Notes", refund_marker_text: "money back", refund_amount_from: "revenue" })), {
      ok: true,
      mapping: { markerColumn: "Notes", markerText: "money back", amountFrom: "revenue" },
    });
    assert.equal(f.parseRefundMapping(form({ refund_marker_column: "Notes" })).ok, false);
    assert.equal(f.parseRefundMapping(form({ refund_marker_text: "money back" })).ok, false);
    assert.equal(f.parseRefundMapping(form({ refund_marker_column: "Notes", refund_marker_text: "rf" })).ok, false, "two letters would match ordinary words");
    assert.equal(f.parseRefundMapping(form({ refund_amount_from: "elsewhere" })).ok, false);
    // only an amount choice, with no marker: the rows the file itself marks are read from that column
    assert.deepEqual(f.parseRefundMapping(form({ refund_amount_from: "cost" })), { ok: true, mapping: { markerColumn: null, markerText: null, amountFrom: "cost" } });
  });

  test("a refund is linked to a sale of the file, to an order, or to nothing: never to anything else", () => {
    assert.deepEqual(f.parseRefundLink(form({ target: "unallocated" })), { ok: true, choice: "unallocated", row: null, orderRef: null });
    assert.deepEqual(f.parseRefundLink(form({ target: "row:12" })), { ok: true, choice: "row", row: 12, orderRef: null });
    assert.deepEqual(f.parseRefundLink(form({ target: "order:H-2509-00012" })), { ok: true, choice: "order", row: null, orderRef: "H-2509-00012" });
    for (const bad of ["", "customer:Alpha", "row:", "row:-1", "row:1e3", "order:", "order:a b", "order:'; drop table", "Alpha Test"]) assert.equal(f.parseRefundLink(form({ target: bad })).ok, false, bad);
  });

  test("a correction carries the typed text, trimmed; the amount is read by the same rules as a file", () => {
    assert.deepEqual(f.parseRefundCorrection(form({ customer: " Alpha ", phone: "+97455550100", date: "2025-05-02", refund: "150", reference: " O-2509-00001 " })), {
      customer: "Alpha", phone: "+97455550100", date: "2025-05-02", refund: "150", reference: "O-2509-00001",
    });
  });

  test("a file of sales needs the three sales statements and the cost answer; a file of refunds needs only the refund statement", () => {
    const base = { intent: "import", phrase: "IMPORT 2 ORDERS", expected_orders: "2", expected_revenue_minor: "500000", expected_cost_minor: "400000", expected_points: "40" };
    const sales = f.parseCommit(form({ ...base, attest_date: "on", attest_revenue: "on", attest_paid: "on", costs_complete: "yes" }));
    assert.equal(sales.ok, true, JSON.stringify(sales.errors));
    assert.equal(sales.confirmation.attest.refunds_returned, undefined, "a file with no refunds says nothing about refunds");
    assert.deepEqual(Object.keys(sales.confirmation.expected).sort(), ["cost_minor", "orders", "points", "revenue_minor"]);
    assert.equal(f.parseCommit(form({ ...base, attest_date: "on", attest_revenue: "on", costs_complete: "yes" })).ok, false);
    assert.equal(f.parseCommit(form({ ...base, attest_date: "on", attest_revenue: "on", attest_paid: "on" })).ok, false);

    const refundsOnly = { intent: "import", phrase: "IMPORT 3 REFUNDS", expected_orders: "0", expected_revenue_minor: "0", expected_cost_minor: "0", expected_points: "0", expected_refunds: "3", expected_refund_minor: "37000" };
    const without = f.parseCommit(form(refundsOnly));
    assert.equal(without.ok, false);
    assert.ok(without.errors.attest_refunds);
    const refunds = f.parseCommit(form({ ...refundsOnly, attest_refunds: "on" }));
    assert.equal(refunds.ok, true, JSON.stringify(refunds.errors));
    assert.equal(refunds.confirmation.attest.refunds_returned, true);
    assert.deepEqual(refunds.confirmation.expected, { orders: 0, revenue_minor: 0, cost_minor: 0, points: 0, refunds: 3, refund_minor: 37000 });

    const mixed = f.parseCommit(form({ ...base, phrase: "IMPORT 2 ORDERS AND 1 REFUNDS", expected_refunds: "1", expected_refund_minor: "22000", attest_date: "on", attest_revenue: "on", attest_paid: "on", costs_complete: "no" }));
    assert.equal(mixed.ok, false, "a mixed file also needs the refund statement");
    assert.ok(mixed.errors.attest_refunds);
  });

  test("the figures the owner saw must be whole numbers: anything else is 'the page is out of date'", () => {
    const base = { intent: "check", phrase: "", expected_orders: "1", expected_revenue_minor: "100", expected_cost_minor: "50", expected_points: "0", attest_date: "on", attest_revenue: "on", attest_paid: "on", costs_complete: "yes" };
    assert.equal(f.parseCommit(form(base)).ok, true);
    for (const bad of [{ expected_orders: "-1" }, { expected_revenue_minor: "1.5" }, { expected_refunds: "x" }, { expected_refund_minor: "-3" }]) {
      const parsed = f.parseCommit(form({ ...base, ...bad }));
      assert.equal(parsed.ok, false, JSON.stringify(bad));
      assert.ok(parsed.errors.expected, JSON.stringify(bad));
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// PLAT-0011 cost recovery: the recoverable product cost, as pure rules (what the form reads, what it hints, what it says an amount does to the books).
// ---------------------------------------------------------------------------------------------------------------------------------------------------------
describe("the recoverable product cost: blank is not zero, nothing is assumed (cost recovery, pure rules)", { skip }, () => {
  const money = (minor) => `QAR ${(minor / 100).toFixed(2)}`;

  test("an empty field is 'not stated'; 0, 0.00 and 'QAR 0' are the amount 0; anything that is not an amount of QAR from 0 upward is an error to show", () => {
    assert.deepEqual(r.parseRecoveryAmount(undefined), { ok: true, minor: null });
    assert.deepEqual(r.parseRecoveryAmount(""), { ok: true, minor: null });
    assert.deepEqual(r.parseRecoveryAmount("   "), { ok: true, minor: null });
    for (const zero of ["0", "0.00", "00", "QAR 0"]) assert.deepEqual(r.parseRecoveryAmount(zero), { ok: true, minor: 0 }, zero);
    assert.deepEqual(r.parseRecoveryAmount("170"), { ok: true, minor: 17000 });
    assert.deepEqual(r.parseRecoveryAmount("1,000.50"), { ok: true, minor: 100050 });
    for (const bad of ["-1", "-0.01", "abc", "1.234", "170 or so", "1e3"]) {
      const parsed = r.parseRecoveryAmount(bad);
      assert.equal(parsed.ok, false, bad);
      assert.match(parsed.error, /from 0 upward/);
    }
    assert.equal(r.parseRecoveryAmount("100000000.01").ok, false, "an amount beyond the accepted range is refused");
  });

  test("the create form carries the recovery as typed: blank stays null, 0 stays 0, a bad value is a field error and never a guess", () => {
    const blank = r.parseRefundCreate(form(good({ recovery: "" })));
    assert.equal(blank.ok, true);
    assert.equal(blank.value.recoveryMinor, null);
    const zero = r.parseRefundCreate(form(good({ recovery: "0" })));
    assert.equal(zero.value.recoveryMinor, 0);
    const some = r.parseRefundCreate(form(good({ recovery: "170" })));
    assert.equal(some.value.recoveryMinor, 17000);
    const missing = r.parseRefundCreate(form(good()));
    assert.equal(missing.value.recoveryMinor, null, "a form that does not carry the field (an older page) states nothing");
    const bad = r.parseRefundCreate(form(good({ recovery: "-5" })));
    assert.equal(bad.ok, false);
    assert.ok(bad.errors.recovery);
    // it is never filled in from the refund amount
    assert.equal(r.parseRefundCreate(form(good({ amount: "220", recovery: "" }))).value.recoveryMinor, null);
  });

  test("confirming states the recovery only when the field differs from the value the form was shown; the same value leaves the proposal alone", () => {
    const id = ORDER;
    const same = r.parseRefundConfirm(form({ refund_id: id, acknowledged: "yes", recovery: "170.00", recovery_initial: "170.00" }));
    assert.deepEqual(same.value.recovery, { set: false, minor: 17000 });
    const changed = r.parseRefundConfirm(form({ refund_id: id, acknowledged: "yes", recovery: "0", recovery_initial: "170.00" }));
    assert.deepEqual(changed.value.recovery, { set: true, minor: 0 });
    const cleared = r.parseRefundConfirm(form({ refund_id: id, acknowledged: "yes", recovery: "", recovery_initial: "170.00" }));
    assert.deepEqual(cleared.value.recovery, { set: true, minor: null }, "emptying the field is a statement: not stated");
    const bad = r.parseRefundConfirm(form({ refund_id: id, acknowledged: "yes", recovery: "x", recovery_initial: "" }));
    assert.equal(bad.ok, false);
    assert.ok(bad.errors.recovery);
  });

  test("recording a recovery later needs an amount (0 is one), a reason, and a date that is not in the future", () => {
    const base = { refund_id: ORDER, recovery: "170", effective_date: "", note: "The product came back" };
    assert.deepEqual(r.parseRecoveryRecord(form(base), "2026-12-01").value, { refundId: ORDER, amountMinor: 17000, effectiveDate: null, note: "The product came back" });
    assert.equal(r.parseRecoveryRecord(form({ ...base, recovery: "0" }), "2026-12-01").value.amountMinor, 0);
    assert.ok(r.parseRecoveryRecord(form({ ...base, recovery: "" }), "2026-12-01").errors.recovery, "an empty amount is not a statement here");
    assert.ok(r.parseRecoveryRecord(form({ ...base, note: "x" }), "2026-12-01").errors.note);
    assert.ok(r.parseRecoveryRecord(form({ ...base, effective_date: "2026-12-02" }), "2026-12-01").errors.effective_date);
    assert.ok(r.parseRecoveryRecord(form({ ...base, effective_date: "2026-02-30" }), "2026-12-01").errors.effective_date);
    assert.equal(r.parseRecoveryRecord(form({ ...base, effective_date: "2026-11-30" }), "2026-12-01").value.effectiveDate, "2026-11-30");
  });

  test("the form's hint never decides: it speaks only when the amount is plainly impossible, and says why", () => {
    const headroom = { cost_state: "complete", recorded_cost_minor: 290000, recovered_minor: 0, reserved_minor: 0, remaining_minor: 290000 };
    assert.equal(r.recoveryProblem(null, headroom, true, money), null);
    assert.equal(r.recoveryProblem(0, headroom, true, money), null);
    assert.equal(r.recoveryProblem(290000, headroom, true, money), null, "exactly the recorded cost is fine");
    assert.match(r.recoveryProblem(290001, headroom, true, money), /more than the direct cost still recoverable.*QAR 2900\.00 left of QAR 2900\.00 recorded/);
    assert.match(r.recoveryProblem(100, { ...headroom, cost_state: "missing", recorded_cost_minor: null, remaining_minor: 0 }, true, money), /no recorded direct cost/);
    assert.match(r.recoveryProblem(100, headroom, false, money), /No revenue was recognised/);
    assert.equal(r.recoveryProblem(100, null, true, money), null, "no figures yet: nothing to judge");
    assert.equal(r.recoveryProblem(100, undefined, undefined, money), null);
  });

  test("what an amount does to the books, in words: costs fall by the recovery, profit falls by refund minus recovery (and can rise)", () => {
    const lines = (recoveryMinor, over = {}) => r.recoveryImpactLines({ refundMinor: 22000, recoveryMinor, revenueEffect: true, confirmed: true, format: money, ...over });
    assert.deepEqual(lines(17000), ["Direct costs are reduced by QAR 170.00.", "Profit is reduced by QAR 50.00 (the refund QAR 220.00 minus the recovered cost QAR 170.00)."]);
    assert.deepEqual(lines(0), ["Recoverable cost: 0 (nothing recovered). Direct costs do not change.", "Profit is reduced by QAR 220.00 (the refund QAR 220.00 minus the recovered cost QAR 0.00)."]);
    assert.match(lines(30000)[1], /^Profit rises by QAR 80\.00/);
    assert.deepEqual(lines(null), ["Recoverable cost: not stated. No cost is credited; you can record it later on the refund page."]);
    assert.match(lines(17000, { confirmed: false })[0], /once the refund is confirmed/);
    assert.deepEqual(lines(0, { revenueEffect: false }), ["Recoverable cost: 0 (nothing recovered)."]);
    assert.deepEqual(lines(17000, { revenueEffect: false }), []);
  });

  test("the projected figures of an order are whole-unit arithmetic: example A (refund 220, recovery 170) is 3,170 / 2,730 / 440 / 50, B is 3,170 / 2,900 / 270 / 220, C is 0 / 0 / 0 / 490", () => {
    const fin = { recognised: true, gross_revenue_minor: 339000, refunds_minor: 0, pending_refunds_minor: 0, net_revenue_minor: 339000, cost_state: "complete", original_costs_minor: 290000, recovered_costs_minor: 0, proposed_recovery_minor: 0, recoveries_not_stated: 0, adjusted_costs_minor: 290000, original_profit_minor: 49000, adjusted_profit_minor: 49000, profit_reduction_minor: 0, recoverable_remaining_minor: 290000 };
    assert.deepEqual(r.projectOrderFinancials(fin, 22000, 17000, true), { netRevenueMinor: 317000, adjustedCostsMinor: 273000, adjustedProfitMinor: 44000, profitReductionMinor: 5000 });
    assert.deepEqual(r.projectOrderFinancials(fin, 22000, 0, true), { netRevenueMinor: 317000, adjustedCostsMinor: 290000, adjustedProfitMinor: 27000, profitReductionMinor: 22000 });
    assert.deepEqual(r.projectOrderFinancials(fin, 339000, 290000, true), { netRevenueMinor: 0, adjustedCostsMinor: 0, adjustedProfitMinor: 0, profitReductionMinor: 49000 });
    assert.deepEqual(r.projectOrderFinancials(fin, 22000, null, true), { netRevenueMinor: 317000, adjustedCostsMinor: 290000, adjustedProfitMinor: 27000, profitReductionMinor: 22000 }, "not stated credits nothing");
    assert.equal(r.projectOrderFinancials({ ...fin, original_costs_minor: null }, 22000, null, true).adjustedProfitMinor, null, "an unknown cost is never a zero");
    assert.equal(r.projectOrderFinancials({ ...fin, recognised: false }, 22000, 0, true), null);
    assert.equal(r.projectOrderFinancials(null, 22000, 0, true), null);
    assert.equal(r.projectOrderFinancials(fin, 22000, 17000, false).netRevenueMinor, 339000, "a returned deposit moves no revenue and no cost");
  });

  test("the words: 'Not stated' is never shown as QAR 0.00; the history line says what changed; the field starts as '0.00' for a stated zero and empty for blank", () => {
    assert.equal(r.recoveryAmountText(null, money), "Not stated");
    assert.equal(r.recoveryAmountText(undefined, money), "Not stated");
    assert.equal(r.recoveryAmountText(0, money), "QAR 0.00");
    assert.equal(r.recoveryInputText(0), "0.00");
    assert.equal(r.recoveryInputText(null), "");
    assert.equal(r.recoveryInputText(17000), "170.00");
    assert.equal(r.recoveryStateLabel("proposed"), "Proposed (counts once confirmed)");
    assert.equal(r.recoveryStateLabel(null), "Not stated");
    assert.match(r.recoveryEventText({ action: "changed", from_minor: 10000, amount_minor: 17000 }, money), /changed from QAR 100\.00 to QAR 170\.00/);
    assert.match(r.recoveryEventText({ action: "released", amount_minor: 17000 }, money), /stopped counting/);
    assert.match(r.recoveryEventText({ action: "recorded", amount_minor: 0 }, money), /recorded: QAR 0\.00/);
  });

  test("the import commit sends the recovered figure the owner saw, and a page that does not send one is still accepted (an older page)", () => {
    const base = { intent: "import", phrase: "IMPORT 1 ORDERS AND 1 REFUNDS", expected_orders: "1", expected_revenue_minor: "339000", expected_cost_minor: "290000", expected_points: "339", expected_refunds: "1", expected_refund_minor: "22000", attest_date: "on", attest_revenue: "on", attest_paid: "on", attest_refunds: "on", costs_complete: "yes" };
    const withRecovery = f.parseCommit(form({ ...base, expected_recovered_minor: "17000" }));
    assert.equal(withRecovery.ok, true, JSON.stringify(withRecovery.errors));
    assert.equal(withRecovery.confirmation.expected.recovered_minor, 17000);
    const zero = f.parseCommit(form({ ...base, expected_recovered_minor: "0" }));
    assert.equal(zero.confirmation.expected.recovered_minor, 0, "0 is a figure the owner saw");
    const older = f.parseCommit(form(base));
    assert.equal(older.ok, true);
    assert.equal("recovered_minor" in older.confirmation.expected, false);
    assert.equal(f.parseCommit(form({ ...base, expected_recovered_minor: "-1" })).ok, false);
    // the review's own decision form
    assert.deepEqual(f.parseRefundRecovery(form({ choice: "amount", amount: "170" })), { ok: true, choice: "amount", amountMinor: 17000 });
    assert.deepEqual(f.parseRefundRecovery(form({ choice: "amount", amount: "0" })), { ok: true, choice: "amount", amountMinor: 0 });
    assert.deepEqual(f.parseRefundRecovery(form({ choice: "not_stated" })), { ok: true, choice: "not_stated", amountMinor: null });
    assert.ok(f.parseRefundRecovery(form({ choice: "amount", amount: "" })).errors.amount, "an empty amount is not silently 0");
    assert.ok(f.parseRefundRecovery(form({ choice: "amount", amount: "-3" })).errors.amount);
    assert.ok(f.parseRefundRecovery(form({ choice: "maybe" })).errors.choice);
  });
});
