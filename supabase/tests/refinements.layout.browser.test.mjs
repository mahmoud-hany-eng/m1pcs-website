// PLAT-0014 / PLAT-0015: THE OWNER'S REFINEMENTS IN A REAL BROWSER (desktop, tablet and phone widths): the order's status journey with Live Tracking as ONE nested, expandable stage (staff and
// customer), the packages inside it, the Add Cost form with its two entry types and the cashback breakdown, and the New Order form with its Pricing & Rewards. The pages are the real pages, drawn with data from the real database functions and styled with the
// website's own compiled stylesheet (the dashboard needs a real second factor, so the pages are not reached through a login; markup and CSS are what is checked).
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { createRequire, register } from "node:module";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { findPgBin } from "./harness.mjs";
import { AS, ID, startDatabase } from "./fixtures.mjs";
import { ensureBuild, loadPlaywright, ROOT } from "./support/browser.mjs";
import { lines } from "./support/idempotency-helpers.mjs";
import { refundApi } from "./support/refund-api.mjs";

const playwright = loadPlaywright();
const haveServer = Boolean(findPgBin());
if (!haveServer && process.env.M1_REQUIRE_PG === "1") throw new Error("M1_REQUIRE_PG=1 but no PostgreSQL server programs were found (set PG_BIN)");
const skip = !playwright ? "Playwright is not installed (it is not a project dependency); CI installs a pinned copy" : !haveServer ? "no PostgreSQL server programs" : false;
const suite = skip ? describe.skip : describe;

register("./support/page-render-loader.mjs", import.meta.url);
const require = createRequire(import.meta.url);
const { renderToStaticMarkup } = require("react-dom/server");
const lit = (v) => (v === null || v === undefined ? "null" : `'${String(v).replaceAll("'", "''")}'`);

suite("the owner's refinements in a real browser: status journey with nested Live Tracking, cashback, pricing", { skip }, () => {
  let db;
  let browser;
  let css = "";
  let ownerPerms;
  let timelineModel;
  let timelineView;
  const html = {};
  const ids = {};
  const read = (sql, who = "") => lines(db.ok(/;\s*$/.test(sql) ? sql : `${sql};`, who)).pop() ?? "";
  const q = (sql, who = AS.olivia) => JSON.parse(read(sql, who));
  const one = (script, who = AS.olivia) => lines(db.commit(`${who}\\pset tuples_only on\n\\pset format unaligned\n${script}`)).pop()?.trim();
  const api = {
    ...refundApi((sql) => q(sql)),
    getOrder: async (id) => q(`select admin.get_order(${lit(id)})::text`),
    getCustomer: async (cid) => q(`select admin.get_customer(${lit(cid)})::text`),
    orderPricingContext: async (cid) => q(`select admin.order_pricing_context(${lit(cid)})::text`),
    searchCustomers: async () => [],
    orderCosts: async (oid) => q(`select admin.order_costs(${lit(oid)})::text`),
    orderCompletion: async (oid) => q(`select admin.order_completion(${lit(oid)})::text`),
    orderOrigin: async (oid) => q(`select admin.order_origin(${lit(oid)})::text`),
    orderPackages: async (oid) => q(`select admin.order_packages(${lit(oid)})::text`),
    orderCostVendors: async (oid) => q(`select admin.order_cost_vendors(${lit(oid)})::text`),
    orderCashback: async (oid) => q(`select admin.order_cashback(${lit(oid)})::text`),
    orderPaidNow: async (oid) => q(`select admin.order_paid_now(${lit(oid)})::text`),
    orderPackageLabels: async (oid) => q(`select admin.order_package_labels(${lit(oid)})::text`),
    orderTestMark: async () => ({ available: false, marked: false }),
    orderPayLater: async (oid) => q(`select admin.order_paylater(${lit(oid)})::text`),
  };
  async function draw(page, args) {
    globalThis.__M1_STAFF__ = { staff: { email: "owner@example.test" }, permissions: ownerPerms, api };
    return renderToStaticMarkup(await page.default(args));
  }
  const document = (body) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style></head><body>${body}</body></html>`;

  before(async () => {
    ensureBuild();
    const cssDir = join(ROOT, ".next", "static", "css");
    css = readdirSync(cssDir).filter((f) => f.endsWith(".css")).map((f) => readFileSync(join(cssDir, f), "utf8")).join("\n");
    db = startDatabase({ schedule: "confirmed" });
    const dep = (total) => `(admin.preview_deposit(${total}) ->> 'amount_minor')::bigint`;
    ids.pc = one(`select admin.create_simple_order('${ID.custA}', 'whole_pc', 'Ryzen 7 9800X3D + RTX 5070 Ti Gaming PC', 3, 339000, 'layout-pc-1', ${dep(339000)});`);
    const pk = (n) => one(`select id from public.order_packages where order_id='${ids.pc}' and position=${n};`, AS.superuser);
    // a new simplified order follows the current workflow: shipment updates open once it is in Live Tracking, after the real deposit
    one(`select admin.transition_order('${ids.pc}', 'awaiting_deposit');`);
    one(`select admin.record_payment('${ids.pc}', 'deposit', (select deposit_required_minor from public.orders where id='${ids.pc}'), 'card', null, null, null, null, 'layout-dep-1', 0);`);
    for (const to of ["deposit_received", "order_confirmed", "live_tracking"]) one(`select admin.transition_order('${ids.pc}', '${to}');`);
    for (const [n, status, tn, msg, loc] of [[1, "ordered", "AB-111", "Ordered from Amazon", null], [1, "shipped", "AB-111", "Left the warehouse", "Memphis, US"], [1, "in_transit", "AB-111", "Cleared customs", "Hamad International Airport, Doha, Qatar"], [2, "ordered", "CD-222", null, null], [2, "issue", "CD-222", "Held at customs: waiting for the invoice", "Doha customs"]]) {
      one(`select admin.update_order_package('${pk(n)}', '${tn}', 'Aramex', '${status}', ${lit(msg)}, ${lit(loc)});`);
    }
    one(`select admin.set_package_tracking_share('${pk(1)}', true);`); // new packages start private; this one is shared so the customer's page shows it
    one(`select admin.add_order_cost_simple('${ids.pc}', gen_random_uuid(), 'Amazon US', 'RTX 5070 Ti graphics card with a long description to test the wrapping', 250000);`);
    one(`select admin.add_order_cashback('${ids.pc}', gen_random_uuid(), 'Amazon US', 'Amazon cashback on the graphics card', 12500);`);
    ownerPerms = new Set(JSON.parse(read("select coalesce(jsonb_agg(p), '[]'::jsonb)::text from admin.my_permissions() p", AS.olivia)));
    const orderPage = await import("../../src/app/admin/orders/[id]/page.tsx");
    const newPage = await import("../../src/app/admin/orders/new/page.tsx");
    timelineModel = await import("../../src/lib/workflow/timeline.ts");
    timelineView = await import("../../src/components/workflow/WorkflowTimeline.tsx");
    html.order = document(await draw(orderPage, { params: Promise.resolve({ id: ids.pc }) }));
    html.neworder = document(await draw(newPage, { searchParams: Promise.resolve({ customer: ID.custA }) }));
    // an order whose Live Tracking has ended: every package arrived, the order moved on
    ids.ended = one(`select admin.create_simple_order('${ID.custA}', 'component', 'Gigabyte RTX 5070 12GB', 2, 250000, 'layout-ended-1', ${dep(250000)});`);
    const pe = (n) => one(`select id from public.order_packages where order_id='${ids.ended}' and position=${n};`, AS.superuser);
    one(`select admin.transition_order('${ids.ended}', 'awaiting_deposit');`);
    one(`select admin.record_payment('${ids.ended}', 'deposit', (select deposit_required_minor from public.orders where id='${ids.ended}'), 'card', null, null, null, null, 'layout-dep-2', 0);`);
    for (const to of ["deposit_received", "order_confirmed", "live_tracking"]) one(`select admin.transition_order('${ids.ended}', '${to}');`);
    for (const n of [1, 2]) {
      one(`select admin.update_order_package('${pe(n)}', 'EN-${n}', 'Aramex', 'shipped', 'Left the warehouse', 'Memphis, US');`);
      one(`select admin.update_order_package('${pe(n)}', 'EN-${n}', 'Aramex', 'arrived_in_qatar', 'Arrived at the hub', 'Doha');`);
    }
    one(`select admin.transition_order('${ids.ended}', 'arrived_in_qatar');`);
    html.ended = document(await draw(orderPage, { params: Promise.resolve({ id: ids.ended }) }));
    // what the customer's own session reads, drawn with the same shared timeline
    const rows = (sql) => q(`select coalesce(jsonb_agg(t), '[]'::jsonb)::text from (${sql}) t`, AS.alice);
    const packs = rows(`select id, order_id, position, status, created_at, updated_at, shared_tracking_number, shared_carrier from public.order_packages where order_id = '${ids.pc}' order by position`);
    const events = rows(`select id, package_id, status, message, location, created_at, event_kind from public.order_package_events where package_id in (select id from public.order_packages where order_id = '${ids.pc}') order by created_at, id`);
    const stages = ["awaiting_deposit", "deposit_received", "order_confirmed", "live_tracking", "arrived_in_qatar", "carrier_delivering", "building", "quality_check", "ready_for_delivery", "delivered"].map((code, i) => ({ code, label: { live_tracking: "Live Tracking", arrived_in_qatar: "Order has arrived in Qatar", carrier_delivering: "Carrier is delivering the order to M1" }[code] ?? code.replaceAll("_", " "), description: "", position: (i + 1) * 10, shows_tracking: code === "live_tracking" }));
    const timeline = timelineModel.buildWorkflowTimeline({
      stages,
      status: { code: "live_tracking", label: "Live Tracking" },
      events: [],
      packages: packs.map((p) => ({ id: p.id, position: p.position, trackingNumber: p.shared_tracking_number, carrier: p.shared_carrier, statusLabel: p.status, events: events.filter((e) => e.package_id === p.id).map((e) => ({ id: e.id, title: e.status.replaceAll("_", " "), message: e.message, location: e.location, created_at: e.created_at, kind: e.event_kind })) })),
    });
    html.customer = document(renderToStaticMarkup(timelineView.WorkflowTimeline({ timeline, formatTime: (iso) => iso.slice(0, 16).replace("T", " "), audience: "customer" })));
    browser = await playwright.chromium.launch({ args: ["--no-sandbox"] });
  });
  after(async () => {
    await browser?.close();
    db?.stop();
  });

  const WIDTHS = [["desktop", { width: 1280, height: 900 }], ["tablet", { width: 768, height: 1024 }], ["phone", { width: 390, height: 844 }], ["small phone", { width: 360, height: 740 }]];
  async function open(name, viewport) {
    const context = await browser.newContext({ viewport });
    const page = await context.newPage();
    await page.setContent(html[name], { waitUntil: "load" });
    return { page, close: () => context.close() };
  }
  const overflow = (page) => page.evaluate(() => ({ scroll: document.documentElement.scrollWidth, inner: window.innerWidth }));

  for (const [label, viewport] of WIDTHS) {
    describe(`${label} (${viewport.width}px)`, () => {
      for (const name of ["order", "neworder", "customer", "ended"]) {
        it(`${name}: the page is never wider than the screen, even with everything open`, async () => {
          const { page, close } = await open(name, viewport);
          try {
            await page.evaluate(() => document.querySelectorAll("details").forEach((d) => (d.open = true)));
            const { scroll, inner } = await overflow(page);
            assert.ok(scroll <= inner, `${name} at ${viewport.width}px scrolls sideways: ${scroll}px on a ${inner}px screen`);
          } finally {
            await close();
          }
        });
      }

      it("the journey is a connected timeline (completed / current / upcoming drawn differently) with Live Tracking as ONE nested stage that holds the packages; no seven-stage route", async () => {
        const { page, close } = await open("order", viewport);
        try {
          const stages = page.locator('[data-testid="workflow-stage"]');
          assert.equal(await stages.count(), 10, "Awaiting deposit to Delivered / Collected for a Whole PC");
          assert.equal(await page.locator('[data-testid="workflow-stage"][data-state="done"]').count(), 3);
          const current = page.locator('[data-testid="workflow-stage"][data-state="current"]');
          assert.equal(await current.count(), 1, "exactly one current stage");
          assert.match(await current.locator("p").first().innerText(), /Live Tracking/);
          assert.equal(await page.locator('[data-testid="workflow-stage"][data-state="upcoming"]').count(), 6);
          const dots = await page.evaluate(() => [...document.querySelectorAll('[data-testid="workflow-stage"] [data-dot]')].map((d) => [d.getAttribute("data-dot"), getComputedStyle(d).backgroundColor, getComputedStyle(d).borderTopColor]));
          const kinds = new Set(dots.map((d) => d[0]));
          assert.ok(kinds.has("done") && kinds.has("current") && kinds.has("upcoming"), `three dot kinds (${[...kinds]})`);
          assert.notEqual(JSON.stringify(dots.find((d) => d[0] === "done").slice(1)), JSON.stringify(dots.find((d) => d[0] === "upcoming").slice(1)), "a completed stage does not look like an upcoming one");
          for (const stage of await stages.all()) {
            const box = await stage.boundingBox();
            assert.ok(box && box.x >= -1 && box.x + box.width <= viewport.width + 1, "every stage fits the screen");
          }
          // the rail connects the stages (all but the last carry one)
          assert.equal(await page.locator('[data-testid="workflow-stage"] > [data-rail]').count(), 9);
          // Live Tracking is the one expandable stage that holds the packages, open while the order is in it
          assert.equal(await page.locator('[data-testid="live-tracking-section"]').count(), 1);
          assert.equal(await page.locator('[data-testid="workflow-stage"][data-stage="live_tracking"] [data-testid="live-tracking-section"]').count(), 1, "it is nested in the Live Tracking stage");
          assert.equal(await page.locator('[data-testid="live-tracking-section"]').evaluate((d) => d.open), true);
          assert.equal(await page.locator('[data-testid="route-stage"]').count(), 0, "the earlier seven-stage route is gone");
        } finally {
          await close();
        }
      });

      it("inside Live Tracking: one tab per package as a comfortable touch target, the connected timeline of the events entered (latest marked, place and time visible, long names not cut off), and the compact form", async () => {
        const { page, close } = await open("order", viewport);
        try {
          for (const n of [1, 2, 3]) {
            const box = await page.locator(`[data-testid="package-tab-${n}"]`).boundingBox();
            assert.ok(box && box.height >= 34 && box.x >= -1 && box.x + box.width <= viewport.width + 1, `tab ${n} (${JSON.stringify(box)})`);
          }
          assert.match(await page.locator('[data-testid="package-tab-2"]').innerText(), /Package 2 of 3/);
          const panel = page.locator('[data-testid="package-timeline"]').first();
          assert.match(await panel.innerText(), /Tracking number: AB-111/);
          assert.equal(await panel.locator('[data-testid="tracking-update"]').count(), 3);
          assert.equal(await panel.locator('[data-testid="tracking-update"][data-latest="true"]').count(), 1, "the newest update is marked Latest");
          assert.equal(await panel.locator("[data-rail]").count(), 3, "the events are connected (all but the last carry a rail)");
          const text = await panel.innerText();
          for (const must of ["Ordered from Amazon", "Left the warehouse", "Cleared customs", "Memphis, US", "Hamad International Airport, Doha, Qatar"]) assert.ok(text.includes(must), must);
          for (const event of await panel.locator('[data-testid="tracking-update"]').all()) {
            const box = await event.boundingBox();
            assert.ok(box && box.x >= -1 && box.x + box.width <= viewport.width + 1, "every event fits the screen");
          }
          // another package keeps its own history
          await page.evaluate(() => document.querySelectorAll("[hidden]").forEach((e) => e.removeAttribute("hidden")));
          assert.match(await page.locator('[data-testid="package-timeline"]').nth(1).innerText(), /Held up|Issue|Held at customs/i);
          assert.match(await page.locator('[data-testid="package-timeline"]').nth(2).innerText(), /No update has been entered/);
          // the compact form: five fields and one button, nothing wider than the screen
          const form = page.locator('[data-testid="package-update-form"]');
          const box = await form.boundingBox();
          assert.ok(box && box.x >= -1 && box.x + box.width <= viewport.width + 1, "the form fits");
          const button = await form.locator('button[type="submit"]').first().boundingBox();
          assert.ok(button && button.height >= 40, "the Add tracking update button is a comfortable target");
          assert.equal(await form.locator("input[name], select[name]").evaluateAll((els) => els.map((e) => e.name).filter((n) => !["order_id"].includes(n)).join(",")), "contents,package_id,status,tracking_number,carrier,location,message,share_present,share_tracking");
        } finally {
          await close();
        }
      });

      it("after Live Tracking the whole history is still there, collapsed until asked for, with no tracking form (only the owner's correction); opening it shows every package's events", async () => {
        const { page, close } = await open("ended", viewport);
        try {
          assert.equal(await page.locator('[data-testid="live-tracking-section"]').evaluate((d) => d.open), false, "collapsed once the order has moved on");
          assert.equal(await page.locator('[data-testid="package-update-form"]').count(), 0);
          assert.match(await page.locator('[data-testid="live-tracking-latest"]').innerText(), /Latest: .*Arrived/);
          const toggle = page.locator('[data-testid="live-tracking-toggle"]');
          assert.ok((await toggle.boundingBox()).height >= 40, "the stage header is a comfortable touch target");
          await toggle.click();
          assert.equal(await page.locator('[data-testid="live-tracking-section"]').evaluate((d) => d.open), true);
          await page.evaluate(() => document.querySelectorAll("[hidden]").forEach((e) => e.removeAttribute("hidden")));
          for (const n of [0, 1]) {
            const text = await page.locator('[data-testid="package-timeline"]').nth(n).innerText();
            for (const must of ["Left the warehouse", "Arrived at the hub", "Memphis, US", "Doha"]) assert.ok(text.includes(must), `package ${n + 1}: ${must}`);
          }
          assert.match(await page.locator('[data-testid="tracking-closed"]').innerText(), /Live Tracking has ended/);
          assert.equal(await page.locator('[data-testid="package-correction-form"]').count(), 1, "the owner can add an audited correction");
          const box = await page.locator('[data-testid="package-correction-form"]').boundingBox();
          assert.ok(box && box.x >= -1 && box.x + box.width <= viewport.width + 1, "the correction form fits");
        } finally {
          await close();
        }
      });

      it("the cost form has the two entry types as touch targets, and the cashback breakdown (purchase, cashback received, net) fits", async () => {
        const { page, close } = await open("order", viewport);
        try {
          await page.evaluate(() => document.querySelectorAll("[hidden]").forEach((e) => e.removeAttribute("hidden")));
          for (const type of ["purchase", "cashback"]) {
            const box = await page.locator(`[data-testid="entry-type-${type}"]`).locator("xpath=..").boundingBox();
            assert.ok(box && box.height >= 34 && box.x + box.width <= viewport.width + 1, `${type} (${JSON.stringify(box)})`);
          }
          const b = await page.locator('[data-testid="cost-breakdown"]').boundingBox();
          assert.ok(b && b.x >= -1 && b.x + b.width <= viewport.width + 1, "the breakdown fits");
          const text = await page.locator('[data-testid="cost-breakdown"]').innerText();
          assert.match(text, /Purchase costs[\s\S]*QAR 2,500\.00/);
          assert.match(text, /Cashback received[\s\S]*QAR 125\.00/);
          assert.match(text, /Net direct costs[\s\S]*QAR 2,375\.00/);
        } finally {
          await close();
        }
      });

      it("the customer sees Live Tracking as one nested stage of the journey, one package at a time, with the events staff entered (place and time) and no staff name; nothing wider than the screen", async () => {
        const { page, close } = await open("customer", viewport);
        try {
          assert.equal(await page.locator('[data-testid="workflow-stage"][data-state="current"] [data-testid="live-tracking-section"]').count(), 1);
          assert.equal(await page.locator('[data-testid="route-stage"]').count(), 0);
          assert.equal(await page.locator('[data-testid="package-tab-1"]').isVisible(), true);
          assert.equal(await page.locator('[data-testid="package-timeline"]').first().isVisible(), true);
          assert.equal(await page.locator('[data-testid="package-timeline"]').nth(1).isVisible(), false, "one package at a time");
          const first = await page.locator('[data-testid="package-timeline"]').first().innerText();
          for (const must of ["AB-111", "Cleared customs", "Hamad International Airport, Doha, Qatar"]) assert.ok(first.includes(must), must);
          await page.evaluate(() => document.querySelectorAll("[hidden]").forEach((e) => e.removeAttribute("hidden")));
          assert.match(await page.locator('[data-testid="package-timeline"]').nth(2).innerText(), /No update has been entered/, "nothing invented for a package with no event");
          assert.doesNotMatch(await page.locator('[data-testid="workflow-timeline"]').innerText(), /Owner \(test\)|Published by/, "no staff name");
        } finally {
          await close();
        }
      });

      it("the New Order form: gross price, discount, loyalty points and the live summary are all on the page and fit the screen", async () => {
        const { page, close } = await open("neworder", viewport);
        try {
          for (const id of ["pricing-rewards", "pricing-summary", "redeem-toggle"]) {
            const box = await page.locator(`[data-testid="${id}"]`).boundingBox();
            assert.ok(box && box.x >= -1 && box.x + box.width <= viewport.width + 1, id);
          }
          const toggle = await page.locator('[data-testid="redeem-toggle"]').boundingBox();
          assert.ok(toggle.height >= 24, "the redeem switch is a real control");
          const submit = await page.locator('[data-testid="simple-order-form"] button[type="submit"]').first().boundingBox();
          assert.ok(submit && submit.height >= 40 && submit.x + submit.width <= viewport.width + 1, "the Create order button is a comfortable target");
        } finally {
          await close();
        }
      });
    });
  }
});
