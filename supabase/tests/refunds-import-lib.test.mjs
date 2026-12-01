// PLAT-0011: the historical importer's refund rules, as pure functions. LOCAL tests with SYNTHETIC cells only (no real customer, no real file).
// What the database does with a staged refund row is proved in refunds.import.db.test.mjs.
import assert from "node:assert/strict";
import { register } from "node:module";
import { describe, test } from "node:test";

register("./support/alias-loader.mjs", import.meta.url);

let m = null;
let skip = false;
try {
  m = {
    n: await import("../../src/lib/staff/historical/normalize.ts"),
    p: await import("../../src/lib/staff/historical/parse.ts"),
    pl: await import("../../src/lib/staff/historical/payload.ts"),
  };
} catch (error) {
  if (process.env.M1_REQUIRE_PG === "1") throw error;
  skip = `this Node version cannot import TypeScript directly (${error.code ?? error.message}); use Node 22.18 or newer`;
}
const { n, p, pl } = m ?? {};

const TODAY = { y: 2026, m: 12, d: 1 };
const analyze = (text, extra = {}) => p.analyzeHistoricalCsv(text, { today: TODAY, ratePerPointMinor: 1000, ...extra });
const H = "Customer,Phone Number,Date,Revenue,Cost,Profit,Month,Receipt";
const withType = (cells) => analyze(`${H},Type\n${cells}\n`);
const withRefund = (cells) => analyze(`${H},Refund\n${cells}\n`);
const first = (r) => {
  assert.equal(r.ok, true, r.message);
  return r.rows[0];
};
const codes = (row) => row.issues.map((i) => i.code);

describe("refund rows in the historical import: explicit indicators only", { skip }, () => {
  test("a row marked as a refund in the Type column is accepted with a BLANK sales revenue when the amount is clear", () => {
    const row = first(withType("Alice Tester,+97455550001,2026-11-10,,,-220,,,Refund"));
    assert.equal(row.kind, "refund");
    assert.equal(row.refundMinor, 22000);
    assert.equal(row.refundSource, "profit");
    assert.equal(row.revenueMinor, null);
    assert.equal(row.costMinor, null);
    assert.ok(!codes(row).includes("revenue_missing"));
  });

  test("a refund column with an amount is accepted with a blank or a ZERO sales revenue", () => {
    for (const revenue of ["", "0", "0.00"]) {
      const row = first(withRefund(`Alice Tester,+97455550001,2026-11-10,${revenue},,,,,220.00`));
      assert.equal(row.kind, "refund", `revenue "${revenue}"`);
      assert.equal(row.refundMinor, 22000);
      assert.equal(row.refundSource, "refund_column");
      assert.equal(row.revenueMinor, null);
    }
  });

  test("a NORMAL sale with a missing or zero revenue is still blocked; a negative amount alone is not a refund", () => {
    for (const cells of ["Alice Tester,+97455550001,2026-11-10,,2900,,,", "Alice Tester,+97455550001,2026-11-10,0,2900,,,", "Alice Tester,+97455550001,2026-11-10,-220,,,,"]) {
      const row = first(analyze(`${H}\n${cells}\n`));
      assert.equal(row.kind, "invalid", cells);
      assert.ok(codes(row).includes("revenue_missing") || codes(row).includes("revenue_not_positive"), cells);
    }
  });

  test("a note that merely mentions a refund does not make a row a refund", () => {
    const row = first(analyze(`${H},Notes\nAlice Tester,+97455550001,2026-11-10,,,,,,customer asked about a refund\n`));
    assert.equal(row.kind, "invalid");
    assert.ok(codes(row).includes("revenue_missing"));
  });

  test("only a cell that SAYS refund marks a row: a sentence in the Type column does not", () => {
    for (const kindCell of ["Refund", "refunded", "Partial refund", "FULL REFUND"]) assert.equal(first(withType(`Alice Tester,+97455550001,2026-11-10,,,-5,,,${kindCell}`)).kind, "refund", kindCell);
    for (const kindCell of ["Sale", "Refund request pending review", "no refund"]) assert.notEqual(first(withType(`Alice Tester,+97455550001,2026-11-10,,,-5,,,${kindCell}`)).kind, "refund", kindCell);
  });

  test("an ambiguous or conflicting amount is never guessed: the row is invalid, with a reason, until the owner decides", () => {
    const onlyCost = first(withType("Alice Tester,+97455550001,2026-11-10,,220,,,,Refund"));
    assert.equal(onlyCost.kind, "invalid");
    assert.ok(codes(onlyCost).includes("refund_amount_ambiguous"));
    const positiveRevenue = first(withType("Alice Tester,+97455550001,2026-11-10,220,,,,,Refund"));
    assert.equal(positiveRevenue.kind, "invalid");
    assert.ok(codes(positiveRevenue).includes("refund_has_revenue"));
    const conflict = first(withType("Alice Tester,+97455550001,2026-11-10,-220,,-300,,,Refund"));
    assert.ok(codes(conflict).includes("refund_amount_conflict"));
    const both = first(withRefund("Alice Tester,+97455550001,2026-11-10,500,,,,,220"));
    assert.ok(codes(both).includes("refund_has_revenue"));
    const none = first(withType("Alice Tester,+97455550001,2026-11-10,,,,,,Refund"));
    assert.ok(codes(none).includes("refund_amount_missing"));
    for (const row of [onlyCost, positiveRevenue, conflict, both, none]) assert.equal(row.refundMinor, null);
  });

  test("the owner can name the column that holds the amount, and the importer then reads exactly that", () => {
    const cost = first(analyze(`${H},Type\nAlice Tester,+97455550001,2026-11-10,,220,,,,Refund\n`, { refundMapping: { amountFrom: "cost" } }));
    assert.equal(cost.kind, "refund");
    assert.equal(cost.refundMinor, 22000);
    assert.equal(cost.refundSource, "cost");
    const revenue = first(analyze(`${H},Type\nAlice Tester,+97455550001,2026-11-10,220,,,,,Refund\n`, { refundMapping: { amountFrom: "revenue" } }));
    assert.equal(revenue.kind, "refund");
    assert.equal(revenue.refundMinor, 22000);
    const missing = first(analyze(`${H},Type\nAlice Tester,+97455550001,2026-11-10,,,,,,Refund\n`, { refundMapping: { amountFrom: "cost" } }));
    assert.equal(missing.kind, "invalid");
    assert.ok(codes(missing).includes("refund_amount_missing"));
  });

  test("the owner can name the column and text that mark a refund, for a file that words it differently", () => {
    const text = `${H},Remark\nAlice Tester,+97455550001,2026-11-10,-50,,,,,RETURNED ITEM\nBob Tester,+97455550002,2026-11-11,-50,,,,,gift\n`;
    const r = analyze(text, { refundMapping: { markerColumn: "Remark", markerText: "returned" } });
    assert.equal(r.rows[0].kind, "refund");
    assert.equal(r.rows[0].refundIndicator, "owner_marker");
    assert.equal(r.rows[1].kind, "invalid", "a row the marker does not match is judged as a sale");
    const bad = analyze(text, { refundMapping: { markerColumn: "Nope", markerText: "returned" } });
    assert.equal(bad.ok, false);
    assert.equal(bad.code, "marker_column");
  });

  test("amounts are exact integer minor units; bad amounts are refused", () => {
    assert.equal(first(withRefund('Alice Tester,+97455550001,2026-11-10,,,,,,"QAR 1,234.50"')).refundMinor, 123450);
    assert.equal(first(withRefund("Alice Tester,+97455550001,2026-11-10,,,,,,(220.10)")).refundMinor, 22010);
    for (const bad of ["abc", '"12,50"', "1.234", "1e3"]) {
      const row = first(withRefund(`Alice Tester,+97455550001,2026-11-10,,,,,,${bad}`));
      assert.equal(row.kind, "invalid", bad);
    }
    assert.equal(first(withRefund("Alice Tester,+97455550001,2026-11-10,,,,,,0")).kind, "invalid");
  });

  test("the date, the source row, the reference and the customer are kept; a cost on a refund row is not imported", () => {
    const r = analyze(`${H},Refund,Order Ref,Notes\nAlice Tester,+97455550001,2026-11-10,,500,,,,220,H-2611-00001,one component returned\n`);
    const row = first(r);
    assert.equal(row.kind, "refund");
    assert.equal(row.happenedOn, "2026-11-10");
    assert.equal(row.rowNumber, 2);
    assert.equal(row.refundReference, "H-2611-00001");
    assert.equal(row.refundNote, "one component returned");
    assert.equal(row.costMinor, null);
    assert.ok(codes(row).includes("refund_cost_ignored"));
    assert.equal(row.customerName, "Alice Tester");
  });

  test("a refund row still needs a customer and a date", () => {
    assert.equal(first(withRefund("+97455550001,,,,,,,,220")).kind, "invalid");
    const noDate = first(withRefund("Alice Tester,+97455550001,,,,,,,220"));
    assert.equal(noDate.kind, "invalid");
    assert.ok(codes(noDate).some((c) => c.startsWith("date_")));
  });

  test("the identity of a refund is stable, numbered when identical, and different from a purchase's", () => {
    const r = analyze(`${H},Refund\nAlice Tester,+97455550001,2026-11-10,,,,,,220\nAlice Tester,+97455550001,2026-11-10,,,,,,220\nAlice Tester,+97455550001,2026-11-10,,,,,,221\n`);
    const [a, b, c] = r.rows;
    assert.deepEqual([a.occurrence, b.occurrence, c.occurrence], [1, 2, 1]);
    assert.notEqual(a.fingerprint, b.fingerprint);
    assert.equal(a.fingerprint, n.fingerprintOf(n.refundCanonical({ nameKey: a.nameKey, phoneKey: a.phoneKey, happenedOn: "2026-11-10", refundMinor: 22000, reference: null }, 1)));
    assert.ok(codes(b).includes("identical_refund"));
    assert.match(n.refundCanonical({ nameKey: "x", phoneKey: "1", happenedOn: "2026-11-10", refundMinor: 5, reference: " R1 " }, 1), /^rf1\|x\|1\|2026-11-10\|5\|R1\|1$/);
  });

  test("the staged document carries the refund fields for refund rows only, and a typed correction is read by the same rules", () => {
    const r = analyze(`${H},Refund\nAlice Tester,+97455550001,2026-11-10,,,,,,220\nBob Tester,+97455550002,2026-11-11,1000,800,200,,,\n`);
    const payload = pl.stagePayload(r, "synthetic");
    assert.equal(payload.rows[0].kind, "refund");
    assert.equal(payload.rows[0].refund_minor, 22000);
    assert.equal(payload.rows[0].refund_source, "refund_column");
    assert.equal(payload.rows[0].revenue_minor, null);
    assert.equal(payload.rows[1].kind, "purchase");
    assert.equal("refund_minor" in payload.rows[1], false);
    const ctx = { today: TODAY, ratePerPointMinor: 1000 };
    const ok = pl.correctedRefundRow(7, { customer: "Alice Tester", phone: "+97455550001", date: "2026-11-10", refund: "220", reference: "" }, ctx);
    assert.equal(ok.ok, true);
    assert.equal(ok.row.row_number, 7);
    assert.equal(ok.row.refund_source, "owner");
    assert.equal(ok.row.refund_minor, 22000);
    for (const refund of ["", "0", "abc"]) assert.equal(pl.correctedRefundRow(7, { customer: "Alice Tester", phone: "", date: "2026-11-10", refund, reference: "" }, ctx).ok, false, refund);
  });

  test("the summary counts refund rows and their total apart from sales", () => {
    const r = analyze(`${H},Refund\nAlice Tester,+97455550001,2026-11-10,,,,,,220\nBob Tester,+97455550002,2026-11-11,1000,800,200,,,\n`);
    assert.equal(r.summary.refundRows, 1);
    assert.equal(r.summary.refundMinor, 22000);
    assert.equal(r.summary.validPurchases, 1);
    assert.equal(r.summary.revenueMinor, 100000);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// PLAT-0011 cost recovery: the recovery column of a refund row, read from a DEDICATED column only.
// ---------------------------------------------------------------------------------------------------------------------------------------------------------
describe("the recoverable product cost column of a refund row", { skip }, () => {
  const H2 = `${H},Refund,Recoverable Product Cost`;
  const row = (refund, recovery) => first(analyze(`${H2}\nAlice Tester,+97455550001,2026-11-10,,,,,,${refund},${recovery}\n`));

  test("blank = the file does not say; 0 = nothing recovered; an amount is read in integer minor units; none of them is derived from the refund or the cost", () => {
    assert.equal(row("220", "").recoveryMinor, null);
    assert.equal(row("220", "0").recoveryMinor, 0);
    assert.equal(row("220", "0.00").recoveryMinor, 0);
    assert.equal(row("220", "170").recoveryMinor, 17000);
    assert.equal(row("220", '"1,000.50"').recoveryMinor, 100050, "a thousands separator inside a quoted cell");
    assert.equal(row("220", "300").recoveryMinor, 30000, "larger than the refund is accepted: there is no such rule");
  });

  test("a negative or unreadable value makes the row a row to correct, with the reason", () => {
    for (const bad of ["-1", "abc", "1.234"]) {
      const r = row("220", bad);
      assert.equal(r.kind, "invalid", bad);
      assert.ok(codes(r).some((c) => c.startsWith("recovery_")), bad);
    }
  });

  test("the ordinary Cost column is never read as a recovery, and a file with no such column states none", () => {
    const viaCost = first(analyze(`${H},Refund\nAlice Tester,+97455550001,2026-11-10,,170,,,,220\n`));
    assert.equal(viaCost.kind, "refund");
    assert.equal(viaCost.recoveryMinor, null);
    assert.ok(codes(viaCost).includes("refund_cost_ignored"));
    const noColumn = first(analyze(`${H},Refund\nAlice Tester,+97455550001,2026-11-10,,,,,,220\n`));
    assert.equal(noColumn.recoveryMinor, null);
  });

  test("several spellings of the header are the same column; a sale row with a value ignores it and says so", () => {
    for (const name of ["Recoverable Product Cost", "recoverable cost", "Recovered cost", "Cost recovered", "Recoverable Product Cost (QAR)"]) {
      const r = first(analyze(`${H},Refund,${name}\nAlice Tester,+97455550001,2026-11-10,,,,,,220,170\n`));
      assert.equal(r.recoveryMinor, 17000, name);
    }
    const sale = first(analyze(`${H},Recoverable Product Cost\nAlice Tester,+97455550001,2026-11-10,3390,2900,490,,,170\n`));
    assert.equal(sale.kind, "purchase");
    assert.equal(sale.recoveryMinor, null);
    assert.ok(codes(sale).includes("recovery_ignored"));
  });

  test("the identity of a refund row does not depend on the recovery: blank, 0 and a stated amount are all the same refund (rf1), so adding a recovery later can never make another refund", () => {
    const a = row("220", "");
    const b = row("220", "0");
    const c = row("220", "170");
    assert.match(n.refundCanonical({ nameKey: "alicetester", phoneKey: "97455550001", happenedOn: "2026-11-10", refundMinor: 22000, reference: null }, 1), /^rf1\|/);
    assert.match(n.refundCanonical({ nameKey: "alicetester", phoneKey: "97455550001", happenedOn: "2026-11-10", refundMinor: 22000, reference: null, recoveryMinor: 0 }, 1), /^rf1\|alicetester\|97455550001\|2026-11-10\|22000\|-\|1$/);
    assert.equal(a.fingerprint, b.fingerprint);
    assert.equal(b.fingerprint, c.fingerprint);
    assert.equal(row("220", "170").fingerprint, c.fingerprint, "the same row gives the same identity");
    const payload = pl.toDbRow(c);
    assert.equal(payload.recovery_minor, 17000);
    assert.equal(pl.toDbRow(a).recovery_minor, null, "blank is sent as null, never as 0");
  });

  test("the summary counts the file's stated recoveries", () => {
    const text = `${H2}\nAlice Tester,+97455550001,2026-11-10,,,,,,220,170\nBob Tester,+97455550002,2026-11-11,,,,,,100,0\nCara Tester,+97455550003,2026-11-12,,,,,,50,\n`;
    const r = analyze(text);
    assert.equal(r.ok, true);
    assert.equal(r.summary.refundRows, 3);
    assert.equal(r.summary.recoveryRows, 2, "the 0 counts as stated, the blank does not");
    assert.equal(r.summary.recoveryMinor, 17000);
  });
});
