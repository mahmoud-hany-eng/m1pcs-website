// The rules of the Customers and Orders pages' selection (src/lib/staff/selection.ts) and of the deletion form that carries it (readSelectionDeletionForm): pure functions, checked exhaustively.
import assert from "node:assert/strict";
import { register } from "node:module";
import { describe, it } from "node:test";

register("./support/alias-loader.mjs", import.meta.url);
const sel = await import("../../src/lib/staff/selection.ts");
const cleanup = await import("../../src/lib/staff/synthetic-cleanup.ts");

const U = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const many = (n, from = 1) => Array.from({ length: n }, (_, i) => U(from + i));

describe("cleanIds: a list of ids from a browser is whole or refused, never most of it", () => {
  it("accepts UUIDs, drops duplicates (first wins, order kept), lower-cases them", () => {
    assert.deepEqual(sel.cleanIds([U(2), U(1), U(2), U(1).toUpperCase()]), [U(2), U(1)]);
    assert.deepEqual(sel.cleanIds([]), []);
  });
  it("refuses anything that is not a list of UUID strings", () => {
    for (const bad of [null, undefined, "x", 7, {}, ["x"], [U(1), 3], [U(1), null], [U(1), "00000000-0000-4000-8000-00000000000"], [`${U(1)} `], ["1' or '1'='1"]]) assert.equal(sel.cleanIds(bad), null, JSON.stringify(bad));
  });
  it("accepts exactly the limit and refuses one more", () => {
    assert.equal(sel.MAX_SELECTION, 500);
    assert.equal(sel.cleanIds(many(500))?.length, 500);
    assert.equal(sel.cleanIds(many(501)), null);
    assert.equal(sel.cleanIds([...many(500), ...many(500)])?.length, 500, "duplicates do not count twice");
    assert.equal(sel.cleanIds(many(1001)), null, "an absurdly long list is refused before it is even scanned");
  });
});

describe("cleanSelection: both lists, at least one record", () => {
  it("needs something selected, and both lists valid", () => {
    assert.equal(sel.cleanSelection([], []), null);
    assert.equal(sel.cleanSelection(null, null), null);
    assert.deepEqual(sel.cleanSelection([U(1)], []), { customers: [U(1)], orders: [] });
    assert.deepEqual(sel.cleanSelection(undefined, [U(2)]), { customers: [], orders: [U(2)] });
    assert.equal(sel.cleanSelection([U(1)], ["no"]), null);
    assert.equal(sel.cleanSelection(many(501), [U(1)]), null);
    assert.ok(sel.cleanSelection(many(500), many(500, 1000)));
  });
});

describe("what a selection belongs to", () => {
  it("only the choices that decide WHICH records match are in the key; page, sort and page size are not", () => {
    assert.equal(sel.customersScopeKey({ q: "ann" }), "customers|ann");
    assert.notEqual(sel.customersScopeKey({ q: "ann" }), sel.customersScopeKey({ q: "bob" }));
    const base = { q: "", status: "", year: null, month: null, from: null, to: null };
    assert.equal(sel.ordersScopeKey(base), sel.ordersScopeKey({ ...base, sort: "oldest", page: 3, size: 25 }));
    for (const change of [{ q: "x" }, { status: "delivered" }, { year: 2026 }, { month: 3 }, { from: "2026-01-01" }, { to: "2026-02-01" }]) {
      assert.notEqual(sel.ordersScopeKey(base), sel.ordersScopeKey({ ...base, ...change }), JSON.stringify(change));
    }
    assert.notEqual(sel.ordersScopeKey({ ...base, year: 2026 }), sel.ordersScopeKey({ ...base, month: 2026 }), "a year and a month are different choices");
  });
});

describe("the words on screen", () => {
  it("selectionText and counterText say exactly what is ticked", () => {
    assert.equal(sel.selectionText(0, 1), "1 order");
    assert.equal(sel.selectionText(2, 3), "3 orders and 2 customers");
    assert.equal(sel.selectionText(1, 0), "1 customer");
    assert.equal(sel.selectionText(0, 0), "");
    assert.equal(sel.counterText("orders", 0, 30), "Nothing selected");
    assert.equal(sel.counterText("orders", 1, 30), "1 order selected of 30 matching");
    assert.equal(sel.counterText("customers", 65, 65), "65 customers selected");
    assert.equal(sel.counterText("customers", 2, null), "2 customers selected");
    assert.equal(sel.counterText("customers", 1000, 65), "1,000 customers selected");
  });
});

describe("readSelectionDeletionForm: only ids, the fingerprint, the typed words and one acknowledgement are read", () => {
  const FP = "a".repeat(32);
  const form = (pairs) => {
    const data = new FormData();
    for (const [k, v] of pairs) data.append(k, v);
    return data;
  };
  it("reads a good form", () => {
    const r = cleanup.readSelectionDeletionForm(form([["customer_id", U(1)], ["order_id", U(2)], ["order_id", U(3)], ["fingerprint", FP], ["typed_confirmation", "DELETE 2 ORDERS 1 CUSTOMER"], ["acknowledge", "yes"], ["extra", "ignored"]]));
    assert.deepEqual(r, { customers: [U(1)], orders: [U(2), U(3)], fingerprint: FP, typed: "DELETE 2 ORDERS 1 CUSTOMER", acknowledge: true });
    assert.equal(cleanup.readSelectionDeletionForm(form([["order_id", U(2)], ["fingerprint", FP], ["typed_confirmation", ""]]))?.acknowledge, false);
  });
  it("refuses a form with no ids, a bad id, a missing or malformed fingerprint, a missing phrase, or more than the limit", () => {
    const ok = [["order_id", U(2)], ["fingerprint", FP], ["typed_confirmation", "x"]];
    assert.ok(cleanup.readSelectionDeletionForm(form(ok)));
    assert.equal(cleanup.readSelectionDeletionForm(form([["fingerprint", FP], ["typed_confirmation", "x"]])), null);
    assert.equal(cleanup.readSelectionDeletionForm(form([["order_id", "nope"], ["fingerprint", FP], ["typed_confirmation", "x"]])), null);
    assert.equal(cleanup.readSelectionDeletionForm(form([["order_id", U(2)], ["typed_confirmation", "x"]])), null);
    assert.equal(cleanup.readSelectionDeletionForm(form([["order_id", U(2)], ["fingerprint", "xyz"], ["typed_confirmation", "x"]])), null);
    assert.equal(cleanup.readSelectionDeletionForm(form([["order_id", U(2)], ["fingerprint", FP]])), null);
    assert.equal(cleanup.readSelectionDeletionForm(form([...many(501).map((id) => ["order_id", id]), ["fingerprint", FP], ["typed_confirmation", "x"]])), null);
    assert.equal(cleanup.readSelectionDeletionForm(form([["order_id", U(2)], ["fingerprint", FP], ["typed_confirmation", "x".repeat(201)]])), null);
  });
});
