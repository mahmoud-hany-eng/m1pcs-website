// PLAT-0014: the pure logic of the owner's refinements: the package route model, the cashback and location parsers. LOCAL tests with plain inputs;
// what the database does with these values is proved in refinements.db.test.mjs.
import assert from "node:assert/strict";
import { register } from "node:module";
import { describe, test } from "node:test";

register("./support/alias-loader.mjs", import.meta.url);

let s = null;
let wf = null;
let skip = false;
try {
  s = await import("../../src/lib/staff/simplify.ts");
  wf = await import("../../src/lib/workflow/timeline.ts");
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

suite("the package route and the owner's refinements (PLAT-0014)", () => {
  test("the journey is the owner's: Awaiting deposit to Carrier delivering, then the branch of the order's type; the initial 'Order received' status is not a stage of it", () => {
    const rows = [];
    let pos = 10;
    for (const code of ["pending_confirmation", "awaiting_deposit", "deposit_received", "order_confirmed", "live_tracking", "arrived_in_qatar", "carrier_delivering"]) rows.push({ workflow_version: 2, branch: "any", position: (pos += 10), status_code: code, shows_tracking: code === "live_tracking" });
    rows.push({ workflow_version: 2, branch: "custom_pc_build", position: 100, status_code: "building", shows_tracking: false }, { workflow_version: 2, branch: "custom_pc_build", position: 110, status_code: "quality_check", shows_tracking: false });
    rows.push({ workflow_version: 2, branch: "parts_only", position: 100, status_code: "items_arrived", shows_tracking: false }, { workflow_version: 2, branch: "parts_only", position: 110, status_code: "awaiting_scheduling", shows_tracking: false });
    rows.push({ workflow_version: 2, branch: "any", position: 120, status_code: "ready_for_delivery", shows_tracking: false }, { workflow_version: 2, branch: "any", position: 130, status_code: "delivered", shows_tracking: false });
    rows.push({ workflow_version: 1, branch: "any", position: 10, status_code: "pending_confirmation", shows_tracking: false });
    const wording = [...new Set(rows.map((r) => r.status_code))].map((code) => ({ code, customer_label: code, customer_description: "" }));
    const codes = (o) => wf.stagesForOrder(o, rows, wording, ["pending_confirmation"]).map((x) => x.code);
    const main = ["awaiting_deposit", "deposit_received", "order_confirmed", "live_tracking", "arrived_in_qatar", "carrier_delivering"];
    assert.deepEqual(codes({ workflow_version: 2, fulfillment_type: "custom_pc_build" }), [...main, "building", "quality_check", "ready_for_delivery", "delivered"], "Whole PC");
    assert.deepEqual(codes({ workflow_version: 2, fulfillment_type: "parts_only" }), [...main, "items_arrived", "awaiting_scheduling", "ready_for_delivery", "delivered"], "Individual component and Bundle deal");
    assert.deepEqual(codes({ workflow_version: 2, fulfillment_type: null }), [...main, "ready_for_delivery", "delivered"], "no branch is shown until the type is known");
    assert.deepEqual(codes({ workflow_version: 1 }), ["pending_confirmation"], "an earlier-workflow order keeps its own stages untouched");
  });

  test("the Live Tracking stage nests each package with ITS OWN events (newest marked), the order's own updates stay apart, and nothing is invented", () => {
    const stages = [{ code: "order_confirmed", label: "Order confirmed", position: 1, shows_tracking: false }, { code: "live_tracking", label: "Live Tracking", position: 2, shows_tracking: true }, { code: "arrived_in_qatar", label: "Arrived", position: 3, shows_tracking: false }];
    const e = (id, title, at, extra = {}) => ({ id, title, message: null, location: null, created_at: at, ...extra });
    const t = wf.buildWorkflowTimeline({
      stages,
      status: { code: "live_tracking", label: "Live Tracking" },
      events: [],
      packages: [
        { id: "p1", position: 1, trackingNumber: "A-1", carrier: "Aramex", statusLabel: "In transit", events: [e("e1", "Shipped", "2026-12-02T10:00:00Z", { location: "Memphis" }), e("e2", "In transit", "2026-12-05T10:00:00Z", { message: "Cleared customs", location: "Doha" })] },
        { id: "p2", position: 2, trackingNumber: null, carrier: null, statusLabel: "Not ordered yet", events: [] },
      ],
    });
    const stage = t.stages.find((x) => x.isTrackingStage);
    assert.equal(stage.packages.length, 2);
    assert.deepEqual(stage.packages[0].updates.map((u) => [u.id, u.isLatest]), [["e1", false], ["e2", true]], "oldest first, the newest highlighted");
    assert.deepEqual([stage.packages[0].updates[1].location, stage.packages[0].updates[1].message], ["Doha", "Cleared customs"]);
    assert.equal(stage.packages[1].updates.length, 0, "a package with no event has none: nothing is invented");
    assert.equal(stage.packages[0].trackingNumber, "A-1");
    assert.deepEqual(stage.ownUpdates, [], "the order's own updates are a separate list");
    assert.equal(stage.updates.length, 2, "the summary counts every package's events");
    assert.equal(t.latest.id, "e2");
    assert.equal(t.trackingLive, true);
    assert.deepEqual(t.stages.filter((x) => !x.isTrackingStage).map((x) => x.packages.length), [0, 0]);
    // after the order has moved on, the whole shipment history stays in the same stage
    const later = wf.buildWorkflowTimeline({ stages, status: { code: "arrived_in_qatar", label: "Arrived" }, events: [], packages: [{ id: "p1", position: 1, trackingNumber: "A-1", carrier: null, statusLabel: "Arrived", events: [e("e1", "Shipped", "2026-12-02T10:00:00Z")] }] });
    assert.equal(later.trackingLive, false);
    assert.equal(later.stages.find((x) => x.isTrackingStage).packages[0].updates.length, 1);
    assert.equal(later.stages.find((x) => x.isTrackingStage).state, "done");
  });

  test("a correction is kept apart from an ordinary update, and each package's latest is its own newest event", () => {
    const stages = [{ code: "live_tracking", label: "Live Tracking", position: 1, shows_tracking: true }];
    const t = wf.buildWorkflowTimeline({ stages, status: { code: "live_tracking", label: "Live Tracking" }, events: [], packages: [
      { id: "p1", position: 1, trackingNumber: null, carrier: null, statusLabel: "x", events: [{ id: "a", title: "Shipped", message: null, location: null, created_at: "2026-12-01T00:00:00Z" }, { id: "b", title: "Shipped", message: "fixed the place", location: "Doha", created_at: "2026-12-09T00:00:00Z", kind: "correction" }] },
      { id: "p2", position: 2, trackingNumber: null, carrier: null, statusLabel: "x", events: [{ id: "c", title: "Ordered", message: null, location: null, created_at: "2026-12-03T00:00:00Z" }] },
    ] });
    const [p1, p2] = t.stages[0].packages;
    assert.equal(p1.updates[1].kind, "correction");
    assert.equal(p1.latest.id, "b");
    assert.equal(p2.latest.id, "c", "package 2's latest is not affected by package 1's newer event");
  });

  test("a carrier that is a plain http(s) address is a link; anything else is shown as the text staff entered", async () => {
    const { carrierDisplay } = await import("../../src/lib/workflow/carrier.ts");
    assert.deepEqual(carrierDisplay("https://track.aramex.net/x?id=1"), { text: "track.aramex.net/x", href: "https://track.aramex.net/x?id=1" });
    assert.equal(carrierDisplay("Aramex").href, null);
    assert.equal(carrierDisplay("javascript:alert(1)").href, null, "never a script address");
    assert.equal(carrierDisplay("   "), null);
    assert.equal(carrierDisplay(null), null);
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
    assert.deepEqual(s.ENTRY_TYPES.map((t) => t.label), ["Purchase Cost", "Amount paid now", "Cashback"]);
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
