// PLAT-0014: THE OWNER'S REFINEMENTS IN A REAL BROWSER (desktop, tablet and phone widths): the route-style package tracking (staff and customer), the Add Cost form with its two entry
// types and the cashback breakdown, and the New Order form with its Pricing & Rewards. The pages are the real pages, drawn with data from the real database functions and styled with the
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

suite("the owner's refinements in a real browser: route tracking, cashback, pricing", { skip }, () => {
  let db;
  let browser;
  let css = "";
  let ownerPerms;
  let packagesPanel;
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
    for (const [n, status, tn, msg, loc] of [[1, "ordered", "AB-111", "Ordered from Amazon", null], [1, "shipped", "AB-111", "Left the warehouse", "Memphis, US"], [1, "in_transit", "AB-111", "Cleared customs", "Hamad International Airport, Doha, Qatar"], [2, "ordered", "CD-222", null, null], [2, "issue", "CD-222", "Held at customs: waiting for the invoice", "Doha customs"]]) {
      one(`select admin.update_order_package('${pk(n)}', '${tn}', 'Aramex', '${status}', ${lit(msg)}, ${lit(loc)});`);
    }
    one(`select admin.add_order_cost_simple('${ids.pc}', gen_random_uuid(), 'Amazon US', 'RTX 5070 Ti graphics card with a long description to test the wrapping', 250000);`);
    one(`select admin.add_order_cashback('${ids.pc}', gen_random_uuid(), 'Amazon US', 'Amazon cashback on the graphics card', 12500);`);
    ownerPerms = new Set(JSON.parse(read("select coalesce(jsonb_agg(p), '[]'::jsonb)::text from admin.my_permissions() p", AS.olivia)));
    const orderPage = await import("../../src/app/admin/orders/[id]/page.tsx");
    const newPage = await import("../../src/app/admin/orders/new/page.tsx");
    packagesPanel = await import("../../src/components/account/PackagesPanel.tsx");
    html.order = document(await draw(orderPage, { params: Promise.resolve({ id: ids.pc }) }));
    html.neworder = document(await draw(newPage, { searchParams: Promise.resolve({ customer: ID.custA }) }));
    const rows = (sql) => q(`select coalesce(jsonb_agg(t), '[]'::jsonb)::text from (${sql}) t`, AS.alice);
    const packs = rows(`select * from public.order_packages where order_id = '${ids.pc}' order by position`);
    const events = (id) => rows(`select id, package_id, status, message, location, created_at from public.order_package_events where package_id = '${id}' order by created_at desc, id desc`);
    html.customer = document(renderToStaticMarkup(packagesPanel.PackagesPanel({ packages: packs.map((pack) => ({ pack, events: events(pack.id) })) })));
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
      for (const name of ["order", "neworder", "customer"]) {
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

      it("the package route: seven connected stages, completed / current / upcoming drawn differently, the current stage highlighted, the place and time of the latest update visible", async () => {
        const { page, close } = await open("order", viewport);
        try {
          const stages = page.locator('[data-testid="package-panel"] [data-testid="route-stage"]');
          assert.equal(await stages.count(), 7);
          assert.equal(await page.locator('[data-testid="package-panel"] [data-state="done"]').count() >= 3, true);
          const current = page.locator('[data-testid="package-panel"] [data-testid="route-stage"][data-current="true"]');
          assert.equal(await current.count(), 1, "exactly one current stage");
          assert.match(await current.innerText(), /In transit[\s\S]*Current/i);
          const dots = await page.evaluate(() => [...document.querySelectorAll('[data-testid="package-panel"] [data-dot]')].map((d) => [d.getAttribute("data-dot"), getComputedStyle(d).backgroundColor, getComputedStyle(d).borderTopColor]));
          const kinds = new Set(dots.map((d) => d[0]));
          assert.ok(kinds.has("done") && kinds.has("current") && kinds.has("upcoming"), `three dot kinds (${[...kinds]})`);
          assert.notEqual(JSON.stringify(dots.find((d) => d[0] === "done").slice(1)), JSON.stringify(dots.find((d) => d[0] === "upcoming").slice(1)), "a completed stage does not look like an upcoming one");
          const latest = await page.locator('[data-testid="package-latest"]').innerText();
          assert.match(latest, /Cleared customs/);
          assert.match(latest, /Hamad International Airport, Doha, Qatar/, "a long place name is not cut off");
          for (const stage of await stages.all()) {
            const box = await stage.boundingBox();
            assert.ok(box && box.x >= -1 && box.x + box.width <= viewport.width + 1, "every stage fits the screen");
          }
          // the rail connects the stages (all but the last carry one)
          assert.equal(await page.locator('[data-testid="package-panel"] [data-testid="package-route-stages"] [data-rail]').count(), 6);
        } finally {
          await close();
        }
      });

      it("the tabs, the full-history control and the update button are comfortable touch targets; the history opens and keeps every update with its place and time", async () => {
        const { page, close } = await open("order", viewport);
        try {
          for (const n of [1, 2, 3]) {
            const box = await page.locator(`[data-testid="package-tab-${n}"]`).boundingBox();
            assert.ok(box && box.height >= 34 && box.x >= -1 && box.x + box.width <= viewport.width + 1, `tab ${n} (${JSON.stringify(box)})`);
          }
          const toggle = page.locator('[data-testid="package-history-toggle"]');
          assert.ok((await toggle.boundingBox()).height >= 40);
          assert.equal(await page.locator('[data-testid="package-history"]').isVisible(), false, "collapsed until asked for");
          await toggle.click();
          assert.equal(await page.locator('[data-testid="package-history"]').isVisible(), true);
          const text = await page.locator('[data-testid="package-history"]').innerText();
          for (const must of ["Ordered from Amazon", "Left the warehouse", "Cleared customs", "Memphis, US"]) assert.ok(text.includes(must), must);
          assert.equal(await page.locator('[data-testid="package-history"] [data-latest="true"]').count(), 1, "the newest update is marked Latest");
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

      it("the customer sees one package at a time with the same route; the other packages are hidden, each with its own status", async () => {
        const { page, close } = await open("customer", viewport);
        try {
          assert.equal(await page.locator('[data-testid="customer-package-1"]').isVisible(), true);
          assert.equal(await page.locator('[data-testid="customer-package-2"]').isVisible(), false);
          assert.equal(await page.locator('[data-testid="customer-package-1"] [data-testid="route-stage"]').count(), 7);
          assert.match(await page.locator('[data-testid="customer-package-1"] [data-testid="route-stage"][data-current="true"]').innerText(), /In transit/);
          await page.evaluate(() => document.querySelectorAll("[hidden]").forEach((e) => e.removeAttribute("hidden")));
          assert.match(await page.locator('[data-testid="customer-package-2"] [data-testid="route-current-mark"]').innerText(), /Held up here/i);
          assert.match(await page.locator('[data-testid="customer-package-3"] [data-testid="route-stage"][data-current="true"]').innerText(), /Not ordered yet/);
          assert.doesNotMatch(await page.locator('[data-testid="customer-packages"]').innerText(), /Owner \(test\)/, "no staff name");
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
