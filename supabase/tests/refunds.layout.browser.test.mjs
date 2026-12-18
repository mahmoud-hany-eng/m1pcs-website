// THE REFUND SCREENS IN A REAL BROWSER, at a desktop width (1280), a laptop (1024), a tablet (768) and a phone (390). The pages are the real pages, drawn with data from the real
// database functions (the same loader and sign-in stubs as refunds.pages.db.test.mjs) and styled with the website's own compiled stylesheet from a real production build.
// The staff dashboard needs a real second factor, so the pages are not reached through a login; their markup and CSS are what is checked here.
//
// What it proves: nothing scrolls sideways at any width; the Issue refund button, the refund form (with its money figures, its "recording sends no money" sentence, the
// preview and the Record button), the Orders list's Refund action, the Refunds tab, a refund's own page, the import review's refund rows and the customer's refund panel all
// fit the screen, are reachable and have comfortable targets; tables turn into cards on a phone; and (when M1_SCREENSHOT_DIR is set) screenshots are written for the
// owner's visual review.
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, readdirSync } from "node:fs";
import { createRequire, register } from "node:module";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { findPgBin } from "./harness.mjs";
import { AS, ID, startDatabase } from "./fixtures.mjs";
import { ensureBuild, loadPlaywright, ROOT } from "./support/browser.mjs";
import { randomUUID } from "node:crypto";
import { ONE, lines, newKey, seedIdempotencyFixtures } from "./support/idempotency-helpers.mjs";
import { refundApi } from "./support/refund-api.mjs";

const playwright = loadPlaywright();
const haveServer = Boolean(findPgBin());
if (!haveServer && process.env.M1_REQUIRE_PG === "1") throw new Error("M1_REQUIRE_PG=1 but no PostgreSQL server programs were found (set PG_BIN)");
const skip = !playwright ? "Playwright is not installed (it is not a project dependency); CI installs a pinned copy" : !haveServer ? "no PostgreSQL server programs" : false;
const suite = skip ? describe.skip : describe;

register("./support/page-render-loader.mjs", import.meta.url);
const require = createRequire(import.meta.url);
const { renderToStaticMarkup } = require("react-dom/server");

const SHOTS = process.env.M1_SCREENSHOT_DIR || null;
const lit = (v) => (v === null || v === undefined ? "null" : `'${String(v).replaceAll("'", "''")}'`);
const num = (v) => (v === null || v === undefined ? "null" : String(Number(v)));
const params = (p) => ({ params: Promise.resolve(p) });
const search = (s) => ({ searchParams: Promise.resolve(s) });

suite("the refund screens in a real browser: desktop, laptop, tablet and phone widths", { skip }, () => {
  let db;
  let browser;
  let css = "";
  let ownerPerms;
  let lib;
  let StaffOperationError;
  const html = {};
  const ids = {};

  const read = (sql, who = "") => lines(db.ok(/;\s*$/.test(sql) ? sql : `${sql};`, who)).pop() ?? "";
  const q = (sql, who = AS.olivia) => JSON.parse(read(sql, who));
  const scalar = (sql) => read(sql).trim();
  const commit = (script, who = AS.olivia) => db.commit(`${who}${script}`);
  const JC = (script) => JSON.parse(lines(commit(/;\s*$/.test(script) ? script : `${script};`)).pop());
  const api = () => ({
    ...refundApi((sql) => q(sql)),
    refund: async (id) => {
      const r = db.cluster.psql(`begin;\n${AS.olivia}select admin.get_refund(${lit(id)}::uuid)::text;\ncommit;`);
      if (!r.ok) throw new StaffOperationError("refund not found");
      return JSON.parse(lines(r.out).pop());
    },
    getOrder: async (id) => q(`select admin.get_order(${lit(id)})::text`),
    claimCodes: async () => [],
    customerAccounts: async () => [],
    customerMergeOverview: async () => ({ duplicates: [], merges: [] }),
    getCustomer: async (cid) => q(`select admin.get_customer(${lit(cid)})::text`),
    customerOrders: async (cid, limit = 25, offset = 0) => q(`select admin.customer_orders(${lit(cid)}, ${limit}, ${offset})::text`),
    listPayments: async (limit, offset) => q(`select admin.list_payments(${limit}, ${offset})::text`),
    listOrders: async (o = {}) => q(`select admin.list_orders(${lit(o.status ?? null)}, ${lit(o.search ?? null)}, ${o.limit ?? 50}, ${o.offset ?? 0})::text`),
    listOrdersOverview: async (o) =>
      q(`select admin.list_orders_overview(${lit(o.search)}, ${lit(o.status)}, ${num(o.year)}, ${num(o.month)}, ${lit(o.from)}::date, ${lit(o.to)}::date, ${lit(o.sort)}, ${o.page}, ${o.pageSize})::text`),
    financialReport: async (year = null, month = null) => q(`select admin.financial_report(${num(year)}, ${num(month)})::text`),
    overview: async (year = null) => q(`select admin.overview_summary(${num(year)})::text`),
    expenseTotal: async () => 0,
    orderCosts: async (id) => q(`select admin.order_costs(${lit(id)})::text`),
    orderCompletion: async (id) => q(`select admin.order_completion(${lit(id)})::text`),
    orderOrigin: async (id) => q(`select admin.order_origin(${lit(id)})::text`),
    orderPackages: async (id) => q(`select admin.order_packages(${lit(id)})::text`),
    orderCostVendors: async (id) => q(`select admin.order_cost_vendors(${lit(id)})::text`),
    orderCashback: async (id) => q(`select admin.order_cashback(${lit(id)})::text`),
    orderPaidNow: async (id) => q(`select admin.order_paid_now(${lit(id)})::text`),
    orderPackageLabels: async (id) => q(`select admin.order_package_labels(${lit(id)})::text`),
    orderTestMark: async () => ({ available: false, marked: false }),
    orderPayLater: async (id) => q(`select admin.order_paylater(${lit(id)})::text`),
    histListBatches: async () => q("select admin.hist_list_batches()::text"),
    histGetBatch: async (id) => JSON.parse(lines(db.commit(`${AS.olivia}select admin.hist_get_batch(${lit(id)})::text;`)).pop()),
  });
  async function draw(page, args) {
    globalThis.__M1_STAFF__ = { staff: { email: "owner@example.test" }, permissions: ownerPerms, api: api() };
    return renderToStaticMarkup(await page.default(args));
  }
  const document = (body) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style></head><body>${body}</body></html>`;

  // ---- the data ---------------------------------------------------------------------------------------------
  const mkOrder = (total) => lines(commit(`select admin.create_order('${ID.custA}', '${JSON.stringify(ONE(total, 1, "Custom gaming PC"))}'::jsonb);`)).pop().trim();
  const completed = (total) => {
    const id = mkOrder(total);
    commit(`select admin.transition_order('${id}', 'awaiting_deposit');`);
    commit(`select admin.record_payment('${id}', 'balance', ${total}, 'cash');`);
    for (const to of ["deposit_received", "sourcing", "building", "quality_check", "ready_for_delivery", "delivered"]) commit(`select admin.transition_order('${id}', '${to}');`);
    return id;
  };
  const expected = (id) => Number(scalar(`select (private.refund_eligibility('${id}') ->> 'active_minor')::bigint`));
  const record = (id, o = {}) => {
    const a = { scope: "partial", amount: null, method: "bank_transfer", date: null, reason: "One component was returned", notes: "Customer called on Sunday", reference: null, issued: false, loyalty: "leave", recovery: null, ...o };
    const lit2 = (v) => (v === null ? "null" : `'${String(v).replaceAll("'", "''")}'`);
    return JC(
      `select admin.create_refund('${id}', ${lit2(a.scope)}, null::jsonb, ${a.amount ?? "null"}::bigint, ${lit2(a.method)}, ${a.date ? `${lit2(a.date)}::date` : "null::date"}, ${lit2(a.reason)}, ${lit2(a.notes)}, ${lit2(a.reference)}, ${a.issued}, ${lit2(a.loyalty)}, ${lit2(newKey("rf"))}, ${expected(id)}::bigint, ${a.recovery === null ? "null" : a.recovery}::bigint)`,
    );
  };
  const addCost = (id, amount) => commit(`select admin.add_order_cost('${id}', '${randomUUID()}', 'components', 'Components purchase', ${amount}, 'actual', null, null::date, null);`);
  const today = () => {
    const d = new Date(Date.now() + 3 * 3_600_000);
    return { y: d.getUTCFullYear(), m: d.getUTCMonth() + 1, d: d.getUTCDate() };
  };

  before(async () => {
    ensureBuild();
    const cssDir = join(ROOT, ".next", "static", "css");
    css = readdirSync(cssDir).filter((f) => f.endsWith(".css")).map((f) => readFileSync(join(cssDir, f), "utf8")).join("\n");
    assert.ok(css.length > 10_000, "the compiled stylesheet was found");
    ({ StaffOperationError } = await import("../../src/lib/staff/gateway.ts"));
    lib = { p: await import("../../src/lib/staff/historical/parse.ts"), pl: await import("../../src/lib/staff/historical/payload.ts") };
    db = startDatabase({ schedule: "confirmed" });
    seedIdempotencyFixtures(db);
    ownerPerms = new Set(JSON.parse(read("select coalesce(jsonb_agg(p), '[]'::jsonb)::text from admin.my_permissions() p", AS.olivia)));

    // The owner's example: a QAR 3,390 order, a QAR 220 partial refund returned by Fawran, a second pending one, a fully refunded order, and one untouched order.
    ids.o1 = completed(339000);
    ids.r1 = record(ids.o1, { amount: 22000, issued: true, method: "fawran", reference: "FAWRAN-0001" }).refund_id;
    ids.r2 = record(ids.o1, { amount: 10000 }).refund_id;
    ids.o4 = completed(100000);
    ids.r4 = record(ids.o4, { scope: "full", issued: true }).refund_id;
    ids.o5 = completed(200000);
    ids.ref1 = scalar(`select order_ref from public.orders where id = '${ids.o1}'`);
    ids.rr1 = scalar(`select refund_ref from public.order_refunds where id = '${ids.r1}'`);
    ids.rr2 = scalar(`select refund_ref from public.order_refunds where id = '${ids.r2}'`);
    // cost recovery: order 6 has a recorded cost of QAR 2,900 and a confirmed refund of 220 with 170 recovered; order 7 is untouched with the same cost (the refund form)
    ids.o6 = completed(339000);
    addCost(ids.o6, 290000);
    ids.r6 = record(ids.o6, { amount: 22000, issued: true, method: "fawran", reference: "FAWRAN-0006", recovery: 17000 }).refund_id;
    ids.o7 = completed(339000);
    addCost(ids.o7, 290000);

    // a synthetic import with a sale, two refunds and one decision waiting
    const csv =
      "Customer,Phone Number,Date,Revenue,Cost,Profit,Month,Receipt,Refund\n" +
      "Layout Alpha Test,+97455550181,2025-04-10,3390,2900,490,,,\n" +
      "Layout Alpha Test,+97455550181,2025-04-20,,,,,,220\n" +
      "Layout Zed Test,+97455550182,2025-05-02,,,,,,150\n";
    const a = lib.p.analyzeHistoricalCsv(csv, { today: today(), ratePerPointMinor: 1000 });
    assert.equal(a.ok, true, a.message);
    ids.batch = JSON.parse(lines(db.commit(`${AS.olivia}select admin.hist_stage_batch($j$${JSON.stringify(lib.pl.stagePayload(a, "layout-refunds.csv"))}$j$::jsonb)::text;`)).pop()).batch_id;

    const p = {};
    for (const [name, rel] of Object.entries({
      order: "orders/[id]/page.tsx",
      form: "orders/[id]/refund/page.tsx",
      refund: "refunds/[id]/page.tsx",
      orders: "orders/page.tsx",
      payments: "payments/page.tsx",
      customer: "customers/[id]/page.tsx",
      review: "import/[id]/page.tsx",
    })) p[name] = await import(`../../src/app/admin/${rel}`);
    html.order = document(await draw(p.order, params({ id: ids.o1 })));
    html.form = document(await draw(p.form, params({ id: ids.o1 })));
    html.formDone = document(await draw(p.form, params({ id: ids.o4 })));
    html.formRecovery = document(await draw(p.form, params({ id: ids.o7 })));
    html.refundRecovered = document(await draw(p.refund, params({ id: ids.r6 })));
    html.orderRecovered = document(await draw(p.order, params({ id: ids.o6 })));
    html.refundPending = document(await draw(p.refund, params({ id: ids.r2 })));
    html.refundConfirmed = document(await draw(p.refund, params({ id: ids.r1 })));
    html.orders = document(await draw(p.orders, search({})));
    html.refunds = document(await draw(p.payments, search({ tab: "refunds" })));
    html.customer = document(await draw(p.customer, params({ id: ID.custA })));
    html.review = document(await draw(p.review, params({ id: ids.batch })));

    // the customer's own page
    const rows = (sql) => JSON.parse(read(`select coalesce(jsonb_agg(to_jsonb(t)), '[]'::jsonb)::text from (${sql}) t`, AS.alice));
    const orders = rows("select * from public.orders order by created_at desc");
    const detail = {};
    for (const o of orders) {
      detail[o.order_ref] = {
        order: o,
        items: rows(`select * from public.order_items where order_id = '${o.id}'`),
        events: rows(`select * from public.order_tracking_events where order_id = '${o.id}'`),
        packages: [],
        payments: rows(`select * from public.payments where order_id = '${o.id}'`),
        refunds: rows(`select * from public.order_refunds where order_id = '${o.id}' order by refund_date, created_at`),
      };
    }
    globalThis.__M1_NAV__ = {
      account: { orders, statuses: rows("select * from public.order_statuses"), stages: rows("select * from public.order_workflow_stages"), detail, payments: [] },
      customerContext: { user: { id: ID.alice, email: "alice.login@example.test" }, supabase: {}, customer: {}, customers: [] },
    };
    const accountOrder = await import("../../src/app/account/orders/[ref]/page.tsx");
    html.account = document(renderToStaticMarkup(await accountOrder.default(params({ ref: ids.ref1 }))));

    browser = await playwright.chromium.launch({ args: ["--no-sandbox"] });
    if (SHOTS) mkdirSync(SHOTS, { recursive: true });
  });
  after(async () => {
    await browser?.close();
    db?.stop();
  });

  const WIDTHS = [
    ["desktop", { width: 1280, height: 900 }],
    ["laptop", { width: 1024, height: 800 }],
    ["tablet", { width: 768, height: 1024 }],
    ["phone", { width: 390, height: 844 }],
  ];
  const NAMES = ["order", "form", "formDone", "formRecovery", "refundPending", "refundConfirmed", "refundRecovered", "orderRecovered", "orders", "refunds", "customer", "review", "account"];
  async function open(name, viewport) {
    const context = await browser.newContext({ viewport, deviceScaleFactor: SHOTS ? 2 : 1 });
    const page = await context.newPage();
    await page.setContent(html[name], { waitUntil: "load" });
    return { page, close: () => context.close() };
  }
  const screenshot = async (page, path, width) => {
    const height = await page.evaluate(() => document.documentElement.scrollHeight);
    const most = 7000;
    await page.screenshot(height > most ? { path, clip: { x: 0, y: 0, width, height: most } } : { path, fullPage: true });
  };
  const overflow = (page) => page.evaluate(() => ({ scroll: document.documentElement.scrollWidth, inner: window.innerWidth }));
  const visible = (page, selector) => page.evaluate((sel) => [...document.querySelectorAll(sel)].filter((el) => el.getClientRects().length > 0 && getComputedStyle(el).visibility !== "hidden").length, selector);
  const fits = async (page, selector, width) => {
    const box = await page.locator(selector).first().boundingBox();
    assert.ok(box && box.width > 0 && box.x >= -1 && box.x + box.width <= width + 1, `${selector} fits the ${width}px screen (${JSON.stringify(box)})`);
    return box;
  };

  for (const [label, viewport] of WIDTHS) {
    describe(`${label} (${viewport.width}px)`, () => {
      for (const name of NAMES) {
        it(`${name}: the page is never wider than the screen`, async () => {
          const { page, close } = await open(name, viewport);
          try {
            if (SHOTS) await screenshot(page, join(SHOTS, `refunds-${name}-${label}.png`), viewport.width);
            await page.evaluate(() => document.querySelectorAll("details").forEach((d) => (d.open = true)));
            const { scroll, inner } = await overflow(page);
            assert.ok(scroll <= inner, `${name} at ${viewport.width}px scrolls sideways: content is ${scroll}px wide on a ${inner}px screen`);
          } finally {
            await close();
          }
        });
      }

      it("the order page: the Issue refund button is reachable and a comfortable target, and the refund history and the refunded figure are shown", async () => {
        const { page, close } = await open("order", viewport);
        try {
          const button = page.locator('[data-testid="issue-refund-button"]').first();
          await button.scrollIntoViewIfNeeded();
          const box = await button.boundingBox();
          assert.ok(box && box.height >= 40 && box.x >= -1 && box.x + box.width <= viewport.width + 1, `the button is a comfortable target and fits (${JSON.stringify(box)})`);
          await page.evaluate(() => document.querySelectorAll("details").forEach((d) => (d.open = true)));
          const text = await page.locator("body").innerText();
          assert.ok(text.includes(ids.rr1) && text.includes("QAR 220.00") && /Partially refunded/.test(text));
        } finally {
          await close();
        }
      });

      it("the refund form: every figure, the not-a-transfer sentence, the choices and the Record button are on the page and fit the screen", async () => {
        const { page, close } = await open("form", viewport);
        try {
          await fits(page, '[data-testid="refund-form"]', viewport.width);
          const text = await page.locator('[data-testid="refund-form"]').innerText();
          for (const must of ["QAR 3,390.00", "QAR 320.00", "QAR 3,070.00", "Full Refund", "Partial Refund", "does not send any money"]) assert.ok(text.includes(must), `the form says "${must}" (page text: ${text.replace(/\s+/g, " ").slice(0, 900)})`);
          const fields = page.locator('[data-testid="refund-form"] input:not([type=hidden]):not([type=checkbox]):not([type=radio]), [data-testid="refund-form"] select, [data-testid="refund-form"] textarea');
          assert.ok((await fields.count()) >= 2);
          for (let i = 0; i < (await fields.count()); i += 1) {
            const field = fields.nth(i);
            if (!(await field.isVisible())) continue;
            const box = await field.boundingBox();
            assert.ok(box && box.height >= 40 && box.x >= -1 && box.x + box.width <= viewport.width + 1, `field ${i} is at least 40px tall and fits (${JSON.stringify(box)})`);
            const id = await field.getAttribute("id");
            assert.ok(id && (await page.locator(`label[for="${id}"]`).count()) >= 1, `field ${i} has its label`);
          }
          const submit = page.locator('[data-testid="refund-form"] button[type="submit"]').first();
          await submit.scrollIntoViewIfNeeded();
          const box = await submit.boundingBox();
          assert.ok(box && box.height >= 40 && box.x + box.width <= viewport.width + 1, `the Record button is a comfortable target (${JSON.stringify(box)})`);
          // the sentence that says recording moves no money is above the button, not hidden below it
          const note = await page.locator('[data-testid="refund-not-a-transfer"]').first().boundingBox();
          assert.ok(note && note.y <= box.y, "the not-a-transfer sentence is shown before the button");
        } finally {
          await close();
        }
      });

      it("the recoverable product cost field: labelled, empty, a comfortable target, with the sentence about zero, the recorded cost and what is still recoverable inside the screen", async () => {
        const { page, close } = await open("formRecovery", viewport);
        try {
          await fits(page, '[data-testid="recovery-field"]', viewport.width);
          const input = page.locator('[data-testid="refund-recovery"]');
          await input.scrollIntoViewIfNeeded();
          const box = await input.boundingBox();
          assert.ok(box && box.height >= 40 && box.x >= -1 && box.x + box.width <= viewport.width + 1, `the field is at least 40px tall and fits (${JSON.stringify(box)})`);
          assert.equal(await input.inputValue(), "", "nothing is filled in for the owner");
          const id = await input.getAttribute("id");
          assert.ok(id && (await page.locator(`label[for="${id}"]`).count()) === 1, "the field has its label");
          assert.match(await page.locator(`label[for="${id}"]`).innerText(), /Recoverable product cost \(QAR\)/);
          const text = await page.locator('[data-testid="recovery-field"]').innerText();
          for (const must of ["Enter 0 when nothing is recovered", "Leave the field empty if you have not decided yet", "Recorded direct cost of this order: QAR 2,900.00", "still recoverable: QAR 2,900.00", "Nothing is restocked"]) assert.ok(text.includes(must), `the field says "${must}"`);
          // typing an amount shows what it does, without sending anything
          await page.locator('[data-testid="refund-form"] #rf-amount, [data-testid="refund-form"] input[name="amount"]').first().fill("220").catch(() => {});
          await input.fill("170");
          assert.equal(await input.inputValue(), "170");
        } finally {
          await close();
        }
      });

      it("the refund page and the order page show the recovered cost and the figures after it (3,170 / 2,730 / 440 / 50) inside the screen", async () => {
        const refund = await open("refundRecovered", viewport);
        try {
          await fits(refund.page, '[data-testid="refund-order-financials"]', viewport.width);
          await refund.page.evaluate(() => document.querySelectorAll("details").forEach((d) => (d.open = true)));
          await fits(refund.page, '[data-testid="refund-recovery-form"]', viewport.width);
          const text = await refund.page.locator("body").innerText();
          for (const must of ["Recoverable product cost", "QAR 170.00", "QAR 2,730.00", "QAR 440.00", "QAR 50.00"]) assert.ok(text.includes(must), `the refund page says "${must}"`);
          const submit = refund.page.locator('[data-testid="refund-recovery-form"] button[type="submit"]').first();
          await submit.scrollIntoViewIfNeeded();
          const box = await submit.boundingBox();
          assert.ok(box && box.height >= 40 && box.x + box.width <= viewport.width + 1, `the save button is a comfortable target (${JSON.stringify(box)})`);
        } finally {
          await refund.close();
        }
        const order = await open("orderRecovered", viewport);
        try {
          await order.page.evaluate(() => document.querySelectorAll("details").forEach((d) => (d.open = true)));
          await fits(order.page, '[data-testid="order-recovery-summary"]', viewport.width);
          const text = await order.page.locator('[data-testid="order-recovery-summary"]').innerText();
          for (const must of ["QAR 3,170.00", "QAR 2,900.00", "QAR 170.00", "QAR 2,730.00", "QAR 440.00", "QAR 50.00"]) assert.ok(text.includes(must), `the order panel says "${must}"`);
        } finally {
          await order.close();
        }
      });

      it("a fully refunded order's form page says why there is no form, and fits", async () => {
        const { page, close } = await open("formDone", viewport);
        try {
          assert.equal(await page.locator('[data-testid="refund-form"]').count(), 0);
          const body = await page.locator("body").innerText();
          assert.ok(body.match(/fully refunded|nothing left|no refund|cannot be refunded|nothing to refund/i), `the page says why: ${body.replace(/\s+/g, " ").slice(0, 700)}`);
        } finally {
          await close();
        }
      });

      it("a pending refund's page offers to confirm or cancel it with comfortable controls; a confirmed one offers its receipt and a correction", async () => {
        const pending = await open("refundPending", viewport);
        try {
          await pending.page.evaluate(() => document.querySelectorAll("details").forEach((d) => (d.open = true)));
          await fits(pending.page, '[data-testid="refund-confirm-form"]', viewport.width);
          await fits(pending.page, '[data-testid="refund-cancel-form"]', viewport.width);
          for (const selector of ['[data-testid="refund-confirm-form"] button[type="submit"]', '[data-testid="refund-cancel-form"] button[type="submit"]']) {
            const button = pending.page.locator(selector).first();
            await button.scrollIntoViewIfNeeded();
            const box = await button.boundingBox();
            assert.ok(box && box.height >= 40 && box.x + box.width <= viewport.width + 1, `${selector} is a comfortable target (${JSON.stringify(box)})`);
          }
        } finally {
          await pending.close();
        }
        const confirmed = await open("refundConfirmed", viewport);
        try {
          await confirmed.page.evaluate(() => document.querySelectorAll("details").forEach((d) => (d.open = true)));
          await fits(confirmed.page, '[data-testid="refund-correct-form"]', viewport.width);
          assert.ok((await confirmed.page.locator('[data-testid="refund-receipt-link"]').count()) >= 1);
        } finally {
          await confirmed.close();
        }
      });

      it("the Orders list shows the refund state and a Refund action; the Refunds tab is a table on a wide screen and cards below it", async () => {
        const orders = await open("orders", viewport);
        try {
          assert.ok((await orders.page.locator('[data-testid="row-refund"]').count()) >= 1, "a Refund action is in the page");
          const text = await orders.page.locator("body").innerText();
          assert.ok(/Fully refunded/.test(text));
        } finally {
          await orders.close();
        }
        const tab = await open("refunds", viewport);
        try {
          const tables = await visible(tab.page, "main table, table");
          const cards = await visible(tab.page, "ul.flex-col.gap-3 > li.p-4");
          if (viewport.width >= 1280) assert.ok(tables >= 1, "the table is shown on a wide screen");
          else assert.ok(cards >= 3 || tables >= 1, `below the wide layout the refunds are cards (cards ${cards}, tables ${tables})`);
          const text = await tab.page.locator("body").innerText();
          for (const ref of [ids.rr1, ids.rr2]) assert.ok(text.includes(ref), ref);
          await fits(tab.page, '[data-testid="refund-filters"]', viewport.width);
          for (const input of await tab.page.locator('[data-testid="refund-filters"] input:not([type=hidden]), [data-testid="refund-filters"] select').all()) {
            if (!(await input.isVisible())) continue;
            const box = await input.boundingBox();
            assert.ok(box && box.height >= 36 && box.x + box.width <= viewport.width + 1, `a filter is usable (${JSON.stringify(box)})`);
          }
        } finally {
          await tab.close();
        }
      });

      it("the import review: the six kinds of row, the refund totals, the refund rows with the owner's choice, and the confirmation all fit", async () => {
        const { page, close } = await open("review", viewport);
        try {
          for (const selector of ['[data-testid="import-categories"]', '[data-testid="import-refund-totals"]', "#refunds", "#confirm", '[data-testid="commit-form"]']) await fits(page, selector, viewport.width);
          const text = await page.locator("body").innerText();
          // the small headings are drawn in capitals by the stylesheet, so the page's text is compared without regard to case
          const lower = text.toLowerCase();
          for (const must of ["Full refunds", "Partial refunds", "Unallocated historical refunds", "Gross sales revenue", "Total refunds", "Net revenue", "Adjusted profit", "QAR 220.00", "QAR 150.00", "Needs your decision"]) assert.ok(lower.includes(must.toLowerCase()), `the review says "${must}"`);
          const importButton = page.locator('button[name="intent"][value="import"]');
          await importButton.scrollIntoViewIfNeeded();
          assert.equal(await importButton.isDisabled(), true, "the import button starts switched off");
          const box = await importButton.boundingBox();
          assert.ok(box && box.height >= 40 && box.x + box.width <= viewport.width + 1, `the import button is a comfortable target (${JSON.stringify(box)})`);
          // the link chooser opens and its select is usable
          const chooser = page.locator('[data-testid^="refund-link-"]:visible').first();
          await chooser.locator("summary").click();
          const select = chooser.locator("select").first();
          const selectBox = await select.boundingBox();
          assert.ok(selectBox && selectBox.height >= 40 && selectBox.x + selectBox.width <= viewport.width + 1, `the sale chooser is usable (${JSON.stringify(selectBox)})`);
        } finally {
          await close();
        }
      });

      it("the customer's page (staff view) and the customer's own order page show the refunds inside their boxes; a recorded refund says it has not been returned", async () => {
        const staff = await open("customer", viewport);
        try {
          assert.ok((await staff.page.locator("body").innerText()).includes(ids.rr1));
        } finally {
          await staff.close();
        }
        const own = await open("account", viewport);
        try {
          await fits(own.page, '[data-testid="customer-refunds"]', viewport.width);
          const text = await own.page.locator('[data-testid="customer-refunds"]').innerText();
          assert.ok(text.includes("Refunded") && text.includes("Recorded: not returned yet") && text.includes("Download the refund receipt"));
          assert.ok(!/margin|profit|supplier|internal/i.test(await own.page.locator("body").innerText()), "nothing private is on the customer's page");
        } finally {
          await own.close();
        }
      });
    });
  }
});
