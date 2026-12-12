// PLAT-0017: the customer's orders table and the order page structure. The table logic (search, filter, sort, paging) is checked on plain data; the table itself is drawn by the
// real component and measured in a real browser at desktop, tablet and phone widths with the website's own compiled stylesheet (no sideways scrolling, a table on a tablet and
// desktop, cards on a phone, the files popover opens). The order page's section order is checked against the page source.
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { createRequire, register } from "node:module";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { ensureBuild, loadPlaywright, ROOT } from "./support/browser.mjs";

const playwright = loadPlaywright();
const skip = playwright ? false : "Playwright is not installed (it is not a project dependency); CI installs a pinned copy";
const suite = skip ? describe.skip : describe;
register("./support/page-render-loader.mjs", import.meta.url);
const require = createRequire(import.meta.url);
const { renderToStaticMarkup } = require("react-dom/server");
const { createElement } = require("react");

const status = (code, label, tone = "progress") => ({ code, label, description: "", tone, step: 1, steps: 10 });
const row = (n, { summary: extra, ...over } = {}) => ({
  summary: { ref: `261${String(n).padStart(3, "0")}`, href: `/account/orders/261${String(n).padStart(3, "0")}`, placedOn: `${n} Dec 2026`, dateLabel: "Placed", isHistorical: false, status: status("live_tracking", "Live Tracking"), total: "QAR 3,390.00", netPayable: "QAR 3,390.00", paid: "QAR 847.50", balanceDue: "QAR 2,542.50", ...extra },
  description: `Ryzen 7 9800X3D + RTX 5070 Ti Gaming PC number ${n} with a long description to test wrapping`,
  sortDate: `2026-12-${String(n).padStart(2, "0")}T10:00:00Z`,
  totalMinor: 100000 * n,
  attachments: n % 2 ? [{ id: `00000000-0000-4000-8000-00000000000${n % 9}`, file_name: "deposit-receipt.pdf", category: "deposit_receipt" }, { id: "00000000-0000-4000-8000-0000000000aa", file_name: "warranty.pdf", category: "warranty" }] : [],
  ...over,
});

suite("the customer's orders table and order page (PLAT-0017)", { skip }, () => {
  let table;
  let lib;
  let browser;
  let css = "";
  let html = "";
  let markup = "";
  const rows = Array.from({ length: 23 }, (_, i) => row(i + 1, i === 4 ? { summary: { status: status("delivered", "Delivered / Collected", "done") } } : {}));

  before(async () => {
    lib = await import("../../src/lib/accounts/shared/orders-table.ts");
    table = await import("../../src/components/account/orders-table.tsx");
    ensureBuild();
    const dir = join(ROOT, ".next", "static", "css");
    css = readdirSync(dir).filter((f) => f.endsWith(".css")).map((f) => readFileSync(join(dir, f), "utf8")).join("\n");
    const query = lib.parseOrdersQuery({});
    const result = lib.applyOrdersQuery(rows, query);
    const body = renderToStaticMarkup(createElement(table.OrdersTable, { rows: result.rows, total: result.total, pages: result.pages, page: result.page, query, statuses: [{ code: "live_tracking", label: "Live Tracking" }, { code: "delivered", label: "Delivered / Collected" }] }));
    markup = body;
    html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style></head><body><main style="padding:16px">${body}</main></body></html>`;
    browser = await playwright.chromium.launch({ args: ["--no-sandbox"] });
  });
  after(async () => browser?.close());

  it("search, status filter, sorting and paging work on the customer's own rows; bad parameters fall back safely", () => {
    const all = lib.applyOrdersQuery(rows, lib.parseOrdersQuery({}));
    assert.deepEqual([all.total, all.pages, all.page, all.rows.length], [23, 3, 1, 10]);
    assert.equal(all.rows[0].summary.ref, "261023", "newest first");
    assert.equal(lib.applyOrdersQuery(rows, lib.parseOrdersQuery({ page: "3" })).rows.length, 3);
    assert.equal(lib.applyOrdersQuery(rows, lib.parseOrdersQuery({ page: "99" })).page, 3, "a page past the end shows the last");
    assert.equal(lib.applyOrdersQuery(rows, lib.parseOrdersQuery({ q: "261007" })).total, 1);
    assert.equal(lib.applyOrdersQuery(rows, lib.parseOrdersQuery({ q: "number 12 " })).rows[0].summary.ref, "261012");
    assert.equal(lib.applyOrdersQuery(rows, lib.parseOrdersQuery({ status: "delivered" })).total, 1);
    assert.equal(lib.applyOrdersQuery(rows, lib.parseOrdersQuery({ sort: "total_asc" })).rows[0].summary.ref, "261001");
    assert.equal(lib.applyOrdersQuery(rows, lib.parseOrdersQuery({ sort: "date_asc", size: "25" })).rows.length, 23);
    const bad = lib.parseOrdersQuery({ sort: "DROP TABLE", size: "9999", page: "-4", q: "x".repeat(500) });
    assert.deepEqual([bad.sort, bad.size, bad.page, bad.q.length], ["date_desc", 10, 1, 80]);
    assert.equal(lib.applyOrdersQuery(rows, lib.parseOrdersQuery({ q: "no such order" })).total, 0);
  });

  it("the table has the eight columns, the order links to its page, files show as a button, and nothing private is in it", () => {
    for (const must of ["Order", "Description", "Date", "Total", "Paid", "Remaining", "Status", "Files"]) assert.match(html, new RegExp(`<th[^>]*>${must}</th>`));
    assert.equal([...html.matchAll(/data-testid="order-link"/g)].length, 10);
    assert.match(html, /href="\/account\/orders\/261023"/);
    assert.ok(html.includes('data-testid="attachments-button"'));
    assert.doesNotMatch(markup, /cost|profit|margin|supplier|cashback|private note/i);
    assert.match(html, /\/attachments\/[0-9a-f-]+\?download=1/, "files are served through the checked route, never a public address");
    assert.doesNotMatch(markup, /https?:\/\/[^"]*(storage|supabase)/i);
  });

  for (const [name, viewport] of [["desktop", { width: 1280, height: 900 }], ["tablet", { width: 768, height: 1024 }], ["phone", { width: 390, height: 844 }], ["small phone", { width: 360, height: 740 }]]) {
    it(`${name} (${viewport.width}px): no sideways scrolling; ${viewport.width >= 768 ? "a table" : "cards"}; the files popover opens; the filters fit`, async () => {
      const context = await browser.newContext({ viewport });
      const page = await context.newPage();
      try {
        await page.setContent(html, { waitUntil: "load" });
        const s = await page.evaluate(() => ({ scroll: document.documentElement.scrollWidth, inner: window.innerWidth }));
        assert.ok(s.scroll <= s.inner, `${name}: ${s.scroll}px on a ${s.inner}px screen`);
        const tableVisible = await page.locator('[data-testid="orders-table"]').isVisible();
        const cardsVisible = await page.locator('[data-testid="orders-cards"]').isVisible();
        assert.equal(tableVisible, viewport.width >= 768);
        assert.equal(cardsVisible, viewport.width < 768);
        assert.ok(!(await page.locator('[data-testid="orders-filters"]').isVisible()), "the filters start collapsed");
        await page.locator('[data-testid="orders-filter-toggle"]').click();
        const filters = await page.locator('[data-testid="orders-filters"]').boundingBox();
        assert.ok(filters && filters.x >= 0 && filters.x + filters.width <= viewport.width + 1, "the filters fit");
        const button = page.locator('[data-testid="attachments-button"]:visible').first();
        const box = await button.boundingBox();
        assert.ok(box && box.height >= 32, "the files button is a touch target");
        await button.click();
        const panel = page.locator('[data-testid="attachments-panel"]:visible').first();
        assert.ok(await panel.isVisible(), "the popover opens");
        assert.match(await panel.innerText(), /deposit-receipt\.pdf[\s\S]*View[\s\S]*Download/);
        const pb = await panel.boundingBox();
        assert.ok(pb && pb.x >= 0 && pb.x + pb.width <= viewport.width + 1, "the popover fits the screen");
      } finally {
        await context.close();
      }
    });
  }

  // ----------------------------------------------------------------------------------------------------------------------------------------------------------------
  // The collapsible filters and the clickable cards and rows (PLAT-0017 UI refinements): a tiny local server that draws the REAL component for every request, so Apply, Reset, paging and
  // opening an order are exercised as a browser really does them (a GET form, a link), with the website's own compiled stylesheet.
  describe("collapsible filters and clickable orders", () => {
    const BASE = "http://m1.test";
    const STATUSES = [{ code: "live_tracking", label: "Live Tracking" }, { code: "delivered", label: "Delivered / Collected" }];
    const shell = (body) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style></head><body><main style="padding:16px">${body}</main></body></html>`;
    const open = async (viewport, path = "/account/orders") => {
      const context = await browser.newContext({ viewport });
      await context.route("**/*", (route) => {
        const url = new URL(route.request().url());
        if (url.origin !== BASE) return route.abort();
        if (url.pathname === "/account/orders") {
          const query = lib.parseOrdersQuery(Object.fromEntries(url.searchParams));
          const r = lib.applyOrdersQuery(rows, query);
          return route.fulfill({ contentType: "text/html", body: shell(renderToStaticMarkup(createElement(table.OrdersTable, { rows: r.rows, total: r.total, pages: r.pages, page: r.page, query, statuses: STATUSES }))) });
        }
        if (url.pathname === "/account") {
          return route.fulfill({ contentType: "text/html", body: shell(renderToStaticMarkup(createElement(dashboard.OrderCard, { order: rows[22].summary }))) });
        }
        return route.fulfill({ contentType: "text/html", body: shell(`<h1 data-testid="order-page">Order page ${url.pathname}</h1>`) });
      });
      const page = await context.newPage();
      await page.goto(`${BASE}${path}`);
      return { context, page };
    };
    let dashboard;
    before(async () => {
      dashboard = await import("../../src/components/account/dashboard.tsx");
    });
    const SIZES = [["desktop", { width: 1280, height: 900 }], ["tablet", { width: 768, height: 1024 }], ["phone", { width: 390, height: 844 }]];

    for (const [name, viewport] of SIZES) {
      it(`${name}: the filters are collapsed by default, the first orders are on screen without scrolling, and the Filter button (with its icon) is at the right`, async () => {
        const { context, page } = await open(viewport);
        try {
          assert.equal(await page.locator('[data-testid="orders-filter-details"]').evaluate((d) => d.open), false);
          assert.ok(!(await page.locator('[data-testid="orders-filters"]').isVisible()));
          const first = await page.locator(viewport.width >= 768 ? '[data-testid="order-row"]' : '[data-testid="order-card"]').first().boundingBox();
          assert.ok(first && first.y + Math.min(first.height, 60) <= viewport.height, `the first order starts on the screen (y=${first?.y})`);
          const toggle = page.locator('[data-testid="orders-filter-toggle"]');
          assert.match((await toggle.innerText()).trim(), /Filter/);
          assert.equal(await toggle.locator("svg").count(), 1, "a filter icon");
          const t = await toggle.locator("span").last().boundingBox();
          assert.ok(t && t.x + t.width >= viewport.width - 40, "the button sits at the right");
          assert.equal(await page.locator('[data-testid="orders-active-filters"]').count(), 0, "no filter is on");
          const s = await page.evaluate(() => ({ scroll: document.documentElement.scrollWidth, inner: window.innerWidth }));
          assert.ok(s.scroll <= s.inner, "no sideways scrolling");
        } finally {
          await context.close();
        }
      });

      it(`${name}: Filter expands the panel with Search, Status, Sort by and Per page; Apply filters and collapses it; the filter stays visible as active; Reset filters clears it`, async () => {
        const { context, page } = await open(viewport);
        try {
          await page.locator('[data-testid="orders-filter-toggle"]').click();
          const form = page.locator('[data-testid="orders-filters"]');
          assert.ok(await form.isVisible());
          const text = await form.innerText();
          for (const label of ["Search", "Status", "Sort by", "Per page", "Apply", "Reset filters"]) assert.match(text, new RegExp(label));
          await form.locator('[data-testid="orders-search"]').fill("number 12");
          await form.getByRole("button", { name: "Apply" }).click();
          await page.waitForURL(/q=number\+12|q=number%2012/);
          assert.equal(await page.locator('[data-testid="orders-filter-details"]').evaluate((d) => d.open), false, "Apply collapses the panel");
          assert.equal((await page.locator('[data-testid="orders-count"]').innerText()).trim(), "1 order");
          assert.equal(await page.locator('[data-testid="order-link"], [data-testid="order-card-link"]').evaluateAll((a) => a.filter((x) => x.offsetParent).length), 1);
          assert.equal((await page.locator('[data-testid="orders-filter-count"]').innerText()).trim(), "1", "the badge counts the active filters");
          assert.match(await page.locator('[data-testid="orders-active-filters"]').innerText(), /Search “number 12”/);
          await page.locator('[data-testid="orders-reset-inline"]').click();
          await page.waitForURL(`${BASE}/account/orders`);
          assert.equal((await page.locator('[data-testid="orders-count"]').innerText()).trim(), "23 orders");
          assert.equal(await page.locator('[data-testid="orders-active-filters"]').count(), 0);
          // the reset inside the open panel works too
          await page.locator('[data-testid="orders-filter-toggle"]').click();
          await page.locator('[data-testid="orders-status"]').selectOption("delivered");
          await page.getByRole("button", { name: "Apply" }).click();
          await page.waitForURL(/status=delivered/);
          assert.equal((await page.locator('[data-testid="orders-count"]').innerText()).trim(), "1 order");
          await page.locator('[data-testid="orders-filter-toggle"]').click();
          await page.locator('[data-testid="orders-reset"]').click();
          await page.waitForURL(`${BASE}/account/orders`);
          assert.equal((await page.locator('[data-testid="orders-count"]').innerText()).trim(), "23 orders");
          const s = await page.evaluate(() => ({ scroll: document.documentElement.scrollWidth, inner: window.innerWidth }));
          assert.ok(s.scroll <= s.inner);
        } finally {
          await context.close();
        }
      });
    }

    it("paging keeps the filters: the next page of a sorted list comes from the same query", async () => {
      const { context, page } = await open({ width: 1280, height: 900 }, "/account/orders?sort=total_asc");
      try {
        assert.equal((await page.locator('[data-testid="order-link"]').first().innerText()).trim(), "261001");
        await page.getByRole("link", { name: "Next" }).click();
        await page.waitForURL(/sort=total_asc.*page=2/);
        assert.equal((await page.locator('[data-testid="order-link"]').first().innerText()).trim(), "261011");
        assert.match(await page.locator('[data-testid="orders-active-filters"]').innerText(), /Sort: Lowest total/);
      } finally {
        await context.close();
      }
    });

    for (const [name, viewport, sel] of [["desktop", { width: 1280, height: 900 }, "order-row"], ["phone", { width: 390, height: 844 }, "order-card"]]) {
      it(`${name}: clicking anywhere on the ${sel === "order-row" ? "row" : "card"} opens that order; the pointer shows it is clickable`, async () => {
        const { context, page } = await open(viewport);
        try {
          const target = page.locator(`[data-testid="${sel}"]`).filter({ hasText: "261022" }).first();
          assert.equal(await target.evaluate((e) => getComputedStyle(e).cursor), "pointer");
          // a spot far from the order number: the description, the date, the payment figures
          const spots = sel === "order-row" ? ["td:nth-child(2)", "td:nth-child(3)", "td:nth-child(5)", "td:nth-child(7)"] : ["p:nth-of-type(1)", "dl", "dd >> nth=1"];
          for (const spot of spots) {
            await page.goto(`${BASE}/account/orders`);
            await page.locator(`[data-testid="${sel}"]`).filter({ hasText: "261022" }).first().locator(spot).first().click({ force: true }); // a real mouse click at that spot (the stretched link is what receives it)
            await page.waitForURL(`${BASE}/account/orders/261022`, { timeout: 5000 }).catch((e) => { throw new Error(`clicking ${spot} did not open the order: ${e.message.split("\n")[0]}`); });
            assert.equal(await page.locator('[data-testid="order-page"]').count(), 1);
          }
          await page.goto(`${BASE}/account/orders`);
          await page.locator(`[data-testid="${sel}"]`).filter({ hasText: "261022" }).first().click({ position: { x: 20, y: 12 }, force: true });
          await page.waitForURL(`${BASE}/account/orders/261022`);
        } finally {
          await context.close();
        }
      });

      it(`${name}: Receipts and attachments is its own action: it opens the files and does not open the order`, async () => {
        const { context, page } = await open(viewport);
        try {
          const target = page.locator(`[data-testid="${sel}"]`).filter({ hasText: "261023" }).first();
          await target.locator('[data-testid="attachments-button"]').click();
          assert.ok(await page.locator('[data-testid="attachments-panel"]:visible').first().isVisible());
          assert.equal(page.url(), `${BASE}/account/orders`, "still on the list");
          await page.keyboard.press("Escape");
          assert.ok(!(await page.locator('[data-testid="attachments-panel"]:visible').count()));
          assert.equal(page.url(), `${BASE}/account/orders`);
        } finally {
          await context.close();
        }
      });
    }

    it("keyboard: the Filter control opens with Enter or Space, an order is reached with Tab and opened with Enter, and a visible focus shows where you are", async () => {
      const { context, page } = await open({ width: 1280, height: 900 });
      try {
        await page.locator('[data-testid="orders-filter-toggle"]').focus();
        await page.keyboard.press("Enter");
        assert.equal(await page.locator('[data-testid="orders-filter-details"]').evaluate((d) => d.open), true);
        await page.keyboard.press("Enter");
        assert.equal(await page.locator('[data-testid="orders-filter-details"]').evaluate((d) => d.open), false);
        await page.keyboard.press("Space");
        assert.equal(await page.locator('[data-testid="orders-filter-details"]').evaluate((d) => d.open), true);
        await page.keyboard.press("Space");
        const link = page.locator('[data-testid="order-link"]').first();
        assert.equal(await link.getAttribute("aria-label"), "Open order 261023", "a screen reader hears where the row goes");
        await link.focus();
        assert.equal(await link.evaluate((e) => document.activeElement === e), true);
        await page.keyboard.press("Enter");
        await page.waitForURL(`${BASE}/account/orders/261023`);
      } finally {
        await context.close();
      }
    });

    it("no interactive element is nested in another: a row or card holds exactly one link and its files button is a separate sibling", async () => {
      const { context, page } = await open({ width: 1280, height: 900 });
      try {
        const bad = await page.evaluate(() => [...document.querySelectorAll("a a, a button, button a, button button, a [tabindex]")].length);
        assert.equal(bad, 0);
        const perRow = await page.locator('[data-testid="order-row"]').evaluateAll((rs) => rs.map((r) => r.querySelectorAll("a[data-testid='order-link']").length));
        assert.ok(perRow.length === 10 && perRow.every((n) => n === 1), "one order link per row");
      } finally {
        await context.close();
      }
    });

    it("the Overview order card is clickable all over, has no separate View order button, and keeps one link", async () => {
      const { context, page } = await open({ width: 390, height: 844 }, "/account");
      try {
        const card = page.locator('[data-testid="order-card"]');
        assert.equal(await card.evaluate((e) => getComputedStyle(e).cursor), "pointer");
        assert.doesNotMatch(await card.innerText(), /View order/);
        assert.equal(await card.locator("a").count(), 1);
        await card.locator("dl").click({ force: true });
        await page.waitForURL(`${BASE}/account/orders/261023`);
        await page.goBack();
        await card.locator("h3").click({ position: { x: 2, y: 2 }, force: true });
        await page.waitForURL(`${BASE}/account/orders/261023`);
        await page.goBack();
        await card.locator("a").focus();
        await page.keyboard.press("Enter");
        await page.waitForURL(`${BASE}/account/orders/261023`);
      } finally {
        await context.close();
      }
    });
  });

  it("the order page is in the owner's order: details, payments and balance, receipts and attachments, then tracking; tracking logic is the same components as before", () => {
    const src = readFileSync(join(ROOT, "src/app/account/orders/[ref]/page.tsx"), "utf8");
    const at = (needle) => src.indexOf(needle);
    assert.ok(at('data-testid="order-details"') > 0);
    assert.ok(at('data-testid="order-details"') < at('title="Payments and balance"'));
    assert.ok(at('title="Payments and balance"') < at('title="Receipts and attachments"'));
    assert.ok(at('title="Receipts and attachments"') < at('title="Order tracking"'));
    for (const reused of ["WorkflowTimeline", "PackageTimelines", "buildWorkflowTimeline", "stagesForOrder"]) assert.ok(src.includes(reused), `${reused} is still used`);
    assert.ok(src.includes("attachments-empty"), "an empty state");
    // the cleanup: no repeated item table and no payment rows on the customer's order page; the summary, refunds, receipts and tracking stay
    for (const gone of ["ItemsTable", "PaymentList", "buildItems", "buildPayments", "No payment has been recorded", "individual payment records"]) assert.ok(!src.includes(gone), `${gone} is no longer on the customer order page`);
    for (const kept of ["MoneySummary", "RefundList", "WorkflowTimeline", "PackageTimelines", 'title="Receipts and attachments"', 'title="Order tracking"']) assert.ok(src.includes(kept), `${kept} stays`);
    // the route checks ownership and visibility in the database on every request, and is never cached
    const route = readFileSync(join(ROOT, "src/app/account/orders/[ref]/attachments/[id]/route.ts"), "utf8");
    assert.match(route, /my_attachment_download/);
    assert.match(route, /no-store/);
    assert.doesNotMatch(route, /service_role|createClient|SUPABASE_SERVICE/i);
  });
});
