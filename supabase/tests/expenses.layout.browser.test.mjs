// PLAT-0020: THE EXPENSES PAGE IN A REAL BROWSER at desktop (1280), laptop (1024), tablet (768) and phone (390) widths. The page is the real page drawn with the database's own answers and the website's own
// compiled stylesheet (the same method as historical.layout.browser.test.mjs; the dashboard needs a real second factor, so it is not reached through a login). It proves: nothing scrolls sideways, the
// "Add expense" button is visible and a comfortable target, the table is a table on a wide screen and cards on a phone with the same rows, the period filter fits, and the compact dialog fits the screen.
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, readdirSync } from "node:fs";
import { createRequire, register } from "node:module";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { findPgBin } from "./harness.mjs";
import { AS, startDatabase } from "./fixtures.mjs";
import { ensureBuild, loadPlaywright, ROOT } from "./support/browser.mjs";
import { lines } from "./support/idempotency-helpers.mjs";

const playwright = loadPlaywright();
const haveServer = Boolean(findPgBin());
if (!haveServer && process.env.M1_REQUIRE_PG === "1") throw new Error("M1_REQUIRE_PG=1 but no PostgreSQL server programs were found (set PG_BIN)");
const skip = !playwright ? "Playwright is not installed (it is not a project dependency); CI installs a pinned copy" : !haveServer ? "no PostgreSQL server programs" : false;
const suite = skip ? describe.skip : describe;

register("./support/page-render-loader.mjs", import.meta.url);
const require = createRequire(import.meta.url);
const { renderToStaticMarkup } = require("react-dom/server");
const SHOTS = process.env.M1_SCREENSHOT_DIR || null;
const num = (v) => (v === null || v === undefined ? "null" : String(Number(v)));

suite("the Expenses page in a real browser: desktop, laptop, tablet and phone widths", { skip }, () => {
  let db;
  let browser;
  let css = "";
  let html = "";
  const read = (sql, who = "") => lines(db.ok(/;\s*$/.test(sql) ? sql : `${sql};`, who)).pop() ?? "";
  const q = (sql, who) => JSON.parse(read(sql, who));
  const EX = (n) => `00000000-0000-4000-8000-0000000b${String(n).padStart(4, "0")}`;

  before(async () => {
    ensureBuild();
    const cssDir = join(ROOT, ".next", "static", "css");
    css = readdirSync(cssDir).filter((f) => f.endsWith(".css")).map((f) => readFileSync(join(cssDir, f), "utf8")).join("\n");
    assert.ok(css.length > 10_000, "the compiled stylesheet was found");
    db = startDatabase({ schedule: "confirmed" });
    const ownerPerms = new Set(JSON.parse(read("select coalesce(jsonb_agg(p), '[]'::jsonb)::text from admin.my_permissions() p", AS.olivia)));
    const types = ["advertising", "subscription", "licensing", "transportation", "equipment", "other"];
    for (let i = 1; i <= 8; i += 1) db.commit(`${AS.olivia}select admin.add_expense('${EX(i)}', '${types[i % 6]}', 'A rather long synthetic expense description number ${i} to test wrapping on a phone', ${i * 12345}, '2026-12-0${(i % 9) + 1}');`);
    const api = {
      listExpenses: async (y, m) => q(`select admin.list_expenses(${num(y)}, ${num(m)})::text`, AS.olivia),
      listRecurringExpenses: async () => q(`select admin.list_recurring_expenses()::text`, AS.olivia),
      expenseEntryInfo: async (y, m) => q(`select admin.expense_entry_info(${num(y)}, ${num(m)})::text`, AS.olivia),
    };
    globalThis.__M1_STAFF__ = { staff: { email: "owner@example.test" }, permissions: ownerPerms, api };
    const page = await import("../../src/app/admin/expenses/page.tsx");
    const body = renderToStaticMarkup(await page.default({ searchParams: Promise.resolve({ year: "2026" }) }));
    // the compact dialog as it looks when open (the page's script draws it on a click): the same classes, a form of the same four fields
    const dialog = `<dialog open data-testid="dlg" class="glass m-auto w-[min(26rem,calc(100vw-2rem))] max-w-full rounded-glass p-0 text-white" style="position:fixed;inset:0"><div class="flex flex-col gap-4 p-5"><h2>Add expense</h2><form class="flex flex-col gap-3"><select class="glass-input min-h-[2.75rem] w-full px-3.5 py-2 text-sm"><option>Advertising</option></select><input class="glass-input min-h-[2.75rem] w-full px-3.5 py-2 text-sm"><div class="grid grid-cols-2 gap-3"><input class="glass-input min-h-[2.75rem] w-full px-3.5 py-2 text-sm"><input type="date" class="glass-input min-h-[2.75rem] w-full px-3.5 py-2 text-sm"></div></form></div></dialog>`;
    html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style></head><body>${body}${dialog}</body></html>`;
    browser = await playwright.chromium.launch({ args: ["--no-sandbox"] });
    if (SHOTS) mkdirSync(SHOTS, { recursive: true });
  });
  after(async () => {
    await browser?.close();
    db?.stop();
  });

  for (const [label, viewport] of [["desktop", { width: 1280, height: 900 }], ["laptop", { width: 1024, height: 800 }], ["tablet", { width: 768, height: 1024 }], ["phone", { width: 390, height: 844 }]]) {
    it(`${label} (${viewport.width}px): nothing scrolls sideways, Add expense is visible and large enough, the table or the cards show every row, and the dialog fits`, async () => {
      const context = await browser.newContext({ viewport, deviceScaleFactor: SHOTS ? 2 : 1 });
      const page = await context.newPage();
      try {
        await page.setContent(html, { waitUntil: "load" });
        if (SHOTS) await page.screenshot({ path: join(SHOTS, `expenses-${label}.png`), fullPage: true });
        const { scroll, inner } = await page.evaluate(() => ({ scroll: document.documentElement.scrollWidth, inner: window.innerWidth }));
        assert.ok(scroll <= inner, `scrolls sideways: ${scroll}px on a ${inner}px screen`);
        const box = await page.locator('[data-testid="add-expense"]').boundingBox();
        assert.ok(box && box.height >= 40 && box.width >= 80 && box.x >= 0 && box.x + box.width <= viewport.width, "Add expense is on screen and a comfortable target");
        const shown = await page.evaluate(() => {
          const vis = (el) => el.getClientRects().length > 0 && getComputedStyle(el).visibility !== "hidden";
          return { tableRows: [...document.querySelectorAll("table tbody tr")].filter(vis).length, cards: [...document.querySelectorAll("ul > li")].filter((el) => vis(el) && el.querySelector('[data-testid="edit-expense"]')).length };
        });
        assert.equal(shown.tableRows + shown.cards, 8, `eight expenses are shown (${JSON.stringify(shown)})`);
        if (viewport.width >= 768) assert.equal(shown.tableRows, 8, "a table on a wide screen");
        else assert.equal(shown.cards, 8, "cards on a narrow screen");
        const filter = await page.locator('[data-testid="expenses-period"]').boundingBox();
        assert.ok(filter && filter.x + filter.width <= viewport.width + 1, "the period filter fits");
        const dlg = await page.locator('[data-testid="dlg"]').boundingBox();
        assert.ok(dlg && dlg.x >= 0 && dlg.x + dlg.width <= viewport.width && dlg.width <= 416 + 1, `the dialog fits the screen (${JSON.stringify(dlg)})`);
        const total = await page.locator('[data-testid="expenses-total"]').innerText();
        assert.match(total, /total expenses, 2026/i);
      } finally {
        await context.close();
      }
    });
  }
});
