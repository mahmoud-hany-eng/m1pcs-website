// PLAT-0014: the pure logic of the owner's refinements: the package route model, the cashback and location parsers. LOCAL tests with plain inputs;
// what the database does with these values is proved in refinements.db.test.mjs.
import assert from "node:assert/strict";
import { register } from "node:module";
import { describe, test } from "node:test";

register("./support/alias-loader.mjs", import.meta.url);

let s = null;
let pk = null;
let skip = false;
try {
  s = await import("../../src/lib/staff/simplify.ts");
  pk = await import("../../src/lib/platform/packages.ts");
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
const ev = (status, at, extra = {}) => ({ status, message: null, location: null, created_at: at, ...extra });

suite("the package route and the owner's refinements (PLAT-0014)", () => {
  test("the route is the seven statuses in the order a package moves; no status was invented, and 'issue' is not a stage of the route", () => {
    assert.deepEqual([...pk.PACKAGE_ROUTE], ["not_ordered", "ordered", "shipped", "in_transit", "arrived_in_qatar", "out_for_delivery", "delivered"]);
    assert.deepEqual(pk.PACKAGE_STATUSES.map((x) => x.value), [...pk.PACKAGE_ROUTE, "issue"]);
    const stages = pk.packageRoute("shipped", []);
    assert.equal(stages.length, 7);
    assert.ok(!stages.some((x) => x.code === "issue"));
  });

  test("completed, current and upcoming stages are distinct, and exactly one stage is the current one", () => {
    for (const [status, done, current] of [["not_ordered", 0, 0], ["ordered", 1, 1], ["in_transit", 3, 3], ["out_for_delivery", 5, 5]]) {
      const stages = pk.packageRoute(status, []);
      assert.equal(stages.filter((x) => x.state === "done").length, done, status);
      assert.equal(stages.filter((x) => x.isCurrent).length, 1, status);
      assert.equal(stages.findIndex((x) => x.isCurrent), current, status);
      assert.deepEqual(stages.map((x) => x.state), stages.map((_, i) => (i < current ? "done" : i === current ? "current" : "upcoming")), status);
      assert.ok(stages.every((x) => !x.held));
    }
  });

  test("a delivered package is complete: every stage is done and the last one is still marked as the current stage", () => {
    const stages = pk.packageRoute("delivered", []);
    assert.ok(stages.every((x) => x.state === "done"));
    assert.equal(stages.filter((x) => x.isCurrent).length, 1);
    assert.equal(stages[6].isCurrent, true);
  });

  test("a problem holds the package at the last stage an update reported (newest first), highlighted as held; with no earlier update it is held at the first stage", () => {
    const events = [ev("issue", "2026-12-05T09:00:00Z"), ev("in_transit", "2026-12-04T09:00:00Z"), ev("ordered", "2026-12-01T09:00:00Z")];
    const stages = pk.packageRoute("issue", events);
    assert.equal(stages.findIndex((x) => x.isCurrent), 3);
    assert.equal(stages[3].held, true);
    assert.equal(stages.filter((x) => x.held).length, 1);
    assert.deepEqual(stages.map((x) => x.state), ["done", "done", "done", "current", "upcoming", "upcoming", "upcoming"]);
    const bare = pk.packageRoute("issue", [ev("issue", "2026-12-05T09:00:00Z")]);
    assert.equal(bare.findIndex((x) => x.held), 0);
  });

  test("each stage carries the newest update that reported it (place and time); a stage passed without an update, or not reached, has none", () => {
    const events = [ev("arrived_in_qatar", "2026-12-06T10:00:00Z", { location: "Hamad Airport, Doha" }), ev("shipped", "2026-12-03T10:00:00Z", { location: "Memphis" }), ev("shipped", "2026-12-02T10:00:00Z", { location: "older" })];
    const stages = pk.packageRoute("arrived_in_qatar", events);
    assert.equal(stages[2].event.location, "Memphis", "the newest update of that stage");
    assert.equal(stages[4].event.location, "Hamad Airport, Doha");
    assert.equal(stages[3].event, null, "passed without an update of its own");
    assert.equal(stages[5].event, null, "not reached yet");
  });

  test("two packages of one order are drawn independently: the route of one is a function of that package's own status and events only", () => {
    const a = pk.packageRoute("delivered", [ev("delivered", "2026-12-08T10:00:00Z")]);
    const b = pk.packageRoute("ordered", [ev("ordered", "2026-12-02T10:00:00Z")]);
    assert.ok(a.every((x) => x.state === "done"));
    assert.deepEqual(b.map((x) => x.state), ["done", "current", "upcoming", "upcoming", "upcoming", "upcoming", "upcoming"]);
    assert.equal(pk.packageRoute("ordered", [ev("ordered", "2026-12-02T10:00:00Z")])[1].isCurrent, true, "the same input, the same route, whatever else exists");
  });

  test("the update form accepts an optional location (120 characters at most) and the same eight statuses", () => {
    const ok = s.parsePackageUpdate(form({ status: "shipped", tracking_number: "AB1", carrier: "Aramex", message: "Left", location: " Doha " }));
    assert.equal(ok.ok, true);
    assert.equal(ok.value.location, "Doha");
    assert.equal(s.parsePackageUpdate(form({ status: "shipped" })).value.location, null);
    assert.equal(s.parsePackageUpdate(form({ status: "shipped", location: "x".repeat(121) })).ok, false);
    assert.equal(s.parsePackageUpdate(form({ status: "teleported" })).ok, false);
  });

  test("the Add Cost form has two entry types; anything else is a purchase cost; cashback needs a known vendor (Amazon among them), a description and a positive amount in QAR", () => {
    assert.deepEqual(s.ENTRY_TYPES.map((t) => t.label), ["Purchase Cost", "Cashback"]);
    assert.equal(s.entryType(form({ entry_type: "cashback" })), "cashback");
    assert.equal(s.entryType(form({ entry_type: "purchase" })), "purchase");
    assert.equal(s.entryType(form({})), "purchase");
    assert.equal(s.entryType(form({ entry_type: "expected" })), "purchase", "there is no expected cashback to choose");
    assert.ok(s.VENDORS.includes("Amazon US") && s.VENDORS.includes("Amazon Qatar"));
    const ok = s.parseCashback(form({ vendor: "Amazon US", description: "Amazon cashback", amount: "50.25" }));
    assert.equal(ok.ok, true);
    assert.deepEqual(ok.value, { vendor: "Amazon US", description: "Amazon cashback", amountMinor: 5025 });
    for (const bad of [{ vendor: "Nobody", description: "x", amount: "5" }, { vendor: "Amazon US", description: "", amount: "5" }, { vendor: "Amazon US", description: "x", amount: "0" }, { vendor: "Amazon US", description: "x", amount: "-5" }, { vendor: "Amazon US", description: "x", amount: "abc" }]) {
      assert.equal(s.parseCashback(form(bad)).ok, false, JSON.stringify(bad));
    }
  });

  test("the order's profit uses the NET direct cost it is given (purchase costs less cashback received), a final profit only when the costs are declared complete", () => {
    // 3,390 value, 1,000 purchase, 50 cashback: the page receives the net 950 from the database
    const m = s.orderMoney({ orderValueMinor: 339000, costsMinor: 95000, costsComplete: false, refundedMinor: 0, recoveredMinor: 0, outstandingMinor: 339000 });
    assert.equal(m.profitMinor, 244000);
    assert.equal(m.profitKind, "estimate");
    assert.equal(m.outstandingMinor, 339000, "cashback never changes what the customer owes");
    const final = s.orderMoney({ orderValueMinor: 339000, costsMinor: 95000, costsComplete: true, refundedMinor: 0, recoveredMinor: 0, outstandingMinor: 0 });
    assert.equal(final.profitKind, "final");
    assert.equal(final.marginBps, Math.round((244000 * 10000) / 339000));
  });
});
