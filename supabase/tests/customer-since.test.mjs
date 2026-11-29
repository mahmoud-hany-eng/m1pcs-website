// "CUSTOMER SINCE" IS ONE RULE ON EVERY SCREEN: the pure rule, and the one read the customer's own profile makes. No server, no database: plain inputs and a
// recording stand-in for the database client. (That the staff's customer page shows the same date as the Customers list, over a real database, is proved in
// customers-sort.pages.db.test.mjs; that a customer can read exactly their own historical orders, in customer-since-rls.db.test.mjs.)
import assert from "node:assert/strict";
import { register } from "node:module";
import { describe, test } from "node:test";

register("./support/alias-loader.mjs", import.meta.url);

let rule = null;
let data = null;
let skip = false;
try {
  rule = await import("../../src/lib/platform/customer-since.ts");
  data = await import("../../src/lib/accounts/server/data.ts");
} catch (error) {
  if (process.env.M1_REQUIRE_PG === "1") throw error;
  skip = `this Node version cannot import TypeScript directly (${error.code ?? error.message}); use Node 22.18 or newer`;
}

const CREATED = "2026-11-27T18:00:00+00:00"; // the day the owner imported the record
const hist = (date, extra = {}) => ({ origin: "historical_import", order_date: date, ...extra });
const web = (date) => ({ origin: "platform", order_date: date });

describe("the effective customer-since date", { skip }, () => {
  test("a customer with no orders, or with no historical order, is as old as the profile", () => {
    assert.equal(rule.effectiveCustomerSince(CREATED, []), CREATED);
    assert.equal(rule.effectiveCustomerSince(CREATED, undefined), CREATED);
    assert.equal(rule.effectiveCustomerSince(CREATED, null), CREATED);
    assert.equal(rule.effectiveCustomerSince(CREATED, [web("2025-01-01T09:00:00+00:00"), web("2024-01-01T09:00:00+00:00")]), CREATED, "a website order never moves it, however old");
    assert.equal(rule.effectiveCustomerSince(CREATED, [{ order_date: "2020-01-01T00:00:00+00:00" }]), CREATED, "an order with no origin is not a historical one");
  });

  test("a customer with historical purchases is as old as the EARLIEST one, whatever order they arrive in", () => {
    const a = hist("2024-09-02T09:00:00+00:00");
    const b = hist("2024-03-10T09:00:00+00:00");
    const c = hist("2025-07-07T09:00:00+00:00");
    assert.equal(rule.effectiveCustomerSince(CREATED, [a, b, c]), "2024-03-10T09:00:00+00:00");
    assert.equal(rule.effectiveCustomerSince(CREATED, [c, b, a]), "2024-03-10T09:00:00+00:00");
    assert.equal(rule.effectiveCustomerSince(CREATED, [a]), "2024-09-02T09:00:00+00:00");
  });

  test("a historical customer who later ordered on the website stays as old as the first historical purchase (a newer or an older website order changes nothing)", () => {
    const first = hist("2024-03-10T09:00:00+00:00");
    assert.equal(rule.effectiveCustomerSince(CREATED, [web("2026-11-28T09:00:00+00:00"), first]), "2024-03-10T09:00:00+00:00");
    assert.equal(rule.effectiveCustomerSince(CREATED, [web("2020-01-01T09:00:00+00:00"), first]), "2024-03-10T09:00:00+00:00");
  });

  test("the dates are compared as moments in time, not as text, and the answer is the original text", () => {
    const early = hist("2024-03-10T23:30:00-05:00"); // 11 Mar 04:30 UTC
    const late = hist("2024-03-11T02:00:00+03:00"); //  10 Mar 23:00 UTC: earlier in time though later as text
    assert.equal(rule.effectiveCustomerSince(CREATED, [early, late]), "2024-03-11T02:00:00+03:00");
  });

  test("the completion date is used if the order carries it instead of order_date, and unusable dates are skipped", () => {
    assert.equal(rule.effectiveCustomerSince(CREATED, [{ origin: "historical_import", completed_at: "2023-05-05T09:00:00+00:00" }]), "2023-05-05T09:00:00+00:00");
    assert.equal(rule.effectiveCustomerSince(CREATED, [hist(null), hist(undefined), hist("not a date"), hist("2024-01-01T09:00:00+00:00")]), "2024-01-01T09:00:00+00:00");
    assert.equal(rule.effectiveCustomerSince(CREATED, [hist(null)]), CREATED, "a historical order with no usable date leaves the profile's date");
  });

  test("it never changes what it is given", () => {
    const orders = Object.freeze([Object.freeze(hist("2024-03-10T09:00:00+00:00")), Object.freeze(web("2025-01-01T09:00:00+00:00"))]);
    assert.doesNotThrow(() => rule.effectiveCustomerSince(CREATED, orders));
  });
});

/** A stand-in for the database client that records the whole chain of calls and answers with what the test says. */
function recorder(answer) {
  const calls = [];
  const chain = {
    select: (...a) => (calls.push(["select", ...a]), chain),
    eq: (...a) => (calls.push(["eq", ...a]), chain),
    order: (...a) => (calls.push(["order", ...a]), chain),
    limit: (...a) => (calls.push(["limit", ...a]), Promise.resolve(answer)),
  };
  return { client: { from: (table) => (calls.push(["from", table]), chain) }, calls };
}

describe("the profile's read of the earliest historical purchase", { skip }, () => {
  test("it asks for ONE row of the customer's historical orders, oldest first, and only the two columns it needs", async () => {
    const { client, calls } = recorder({ data: [{ origin: "historical_import", order_date: "2024-03-10T09:00:00+00:00" }], error: null });
    const found = await data.loadEarliestHistoricalOrder(client, "11111111-1111-4111-8111-111111111111");
    assert.deepEqual(found, { origin: "historical_import", order_date: "2024-03-10T09:00:00+00:00" });
    assert.deepEqual(calls, [
      ["from", "orders"],
      ["select", "origin, order_date"],
      ["eq", "customer_id", "11111111-1111-4111-8111-111111111111"],
      ["eq", "origin", "historical_import"],
      ["order", "order_date", { ascending: true }],
      ["limit", 1],
    ]);
  });

  test("a customer with no historical order gets null, so the profile keeps its own creation date", async () => {
    assert.equal(await data.loadEarliestHistoricalOrder(recorder({ data: [], error: null }).client, "c"), null);
    assert.equal(await data.loadEarliestHistoricalOrder(recorder({ data: null, error: null }).client, "c"), null);
  });

  test("a failed read does not break the profile: it gives null, and only the error code is logged (never the query, the id or any row)", async () => {
    const logged = [];
    const original = console.error;
    console.error = (...a) => logged.push(a.join(" "));
    try {
      const found = await data.loadEarliestHistoricalOrder(recorder({ data: null, error: { code: "42703", message: "column orders.origin does not exist", details: "secret detail" } }).client, "22222222-2222-4222-8222-222222222222");
      assert.equal(found, null);
    } finally {
      console.error = original;
    }
    assert.equal(logged.length, 1);
    assert.match(logged[0], /42703/);
    assert.doesNotMatch(logged[0], /22222222|secret detail|does not exist|origin/);
  });
});
