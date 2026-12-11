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

  it("the order page is in the owner's order: details, payments and balance, receipts and attachments, then tracking; tracking logic is the same components as before", () => {
    const src = readFileSync(join(ROOT, "src/app/account/orders/[ref]/page.tsx"), "utf8");
    const at = (needle) => src.indexOf(needle);
    assert.ok(at('data-testid="order-details"') > 0);
    assert.ok(at('data-testid="order-details"') < at('title="Payments and balance"'));
    assert.ok(at('title="Payments and balance"') < at('title="Receipts and attachments"'));
    assert.ok(at('title="Receipts and attachments"') < at('title="Order tracking"'));
    for (const reused of ["WorkflowTimeline", "PackageTimelines", "buildWorkflowTimeline", "stagesForOrder"]) assert.ok(src.includes(reused), `${reused} is still used`);
    assert.ok(src.includes("attachments-empty"), "an empty state");
    // the route checks ownership and visibility in the database on every request, and is never cached
    const route = readFileSync(join(ROOT, "src/app/account/orders/[ref]/attachments/[id]/route.ts"), "utf8");
    assert.match(route, /my_attachment_download/);
    assert.match(route, /no-store/);
    assert.doesNotMatch(route, /service_role|createClient|SUPABASE_SERVICE/i);
  });
});
