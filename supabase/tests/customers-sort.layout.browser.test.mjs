// THE CUSTOMERS PAGE IN A REAL BROWSER, at a desktop (1280), a laptop (1024), a tablet (768) and a phone (390 and 360) width. The page is the real page, drawn
// with data from the real database function (the same loader and sign-in stub as customers-sort.pages.db.test.mjs) and styled with the website's own compiled
// stylesheet from a real production build. The staff dashboard needs a real second factor, so the page is not reached through a login; its markup and CSS are
// what is checked here, and the Sort by menu is operated by real clicks and key presses.
//
// What it proves: the screen is a search field and ONE compact "Sort by" button above the table (cards below 768px); the button sits at the right of the
// search field on a wide screen and under it, full width, on a phone; it says which sort is in force and is never cut; nothing scrolls sideways in any state
// (with the menu open too); the menu is closed until clicked, opens ON TOP of the table without moving it, is opaque, stays inside the screen, lists the seven
// sorts (five for a person without orders.read), marks the current one, and every choice is tall enough to tap; a press outside or Escape closes it and puts focus
// back on its button; it opens and closes from the keyboard; the two group headings of the default sort are small quiet labels inside the one table (or between
// the cards on a phone), above their own customers; the pager sits below the list. When M1_SCREENSHOT_DIR is set, screenshots are written for the owner's review.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync } from "node:fs";
import { createRequire, register } from "node:module";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { asRole, findPgBin } from "./harness.mjs";
import { AS, startDatabase } from "./fixtures.mjs";
import { ensureBuild, loadPlaywright, ROOT } from "./support/browser.mjs";
import { lines, makeHelpers, ONE, seedIdempotencyFixtures } from "./support/idempotency-helpers.mjs";

const playwright = loadPlaywright();
const haveServer = Boolean(findPgBin());
if (!haveServer && process.env.M1_REQUIRE_PG === "1") throw new Error("M1_REQUIRE_PG=1 but no PostgreSQL server programs were found (set PG_BIN)");
const skip = !playwright ? "Playwright is not installed (it is not a project dependency); CI installs a pinned copy" : !haveServer ? "no PostgreSQL server programs" : false;
const suite = skip ? describe.skip : describe;

register("./support/page-render-loader.mjs", import.meta.url);
const require = createRequire(import.meta.url);
const { renderToStaticMarkup } = require("react-dom/server");
const ts = require("typescript");

const lit = (v) => (v === null || v === undefined ? "null" : `'${String(v).replaceAll("'", "''")}'`);
const SHOTS = process.env.M1_SCREENSHOT_DIR || null;
const T = (id) => `[data-testid="${id}"]`;
const LOOKUP = "00000000-0000-4000-8000-0000000000d1"; // staff with ONLY customers.read
const AS_LOOKUP = asRole({ sub: LOOKUP, aal: "aal2" });
const SEVEN = ["Historical first (oldest first)", "Oldest customers first", "Newest customers first", "Customer name: A–Z", "Customer name: Z–A", "Highest total spent", "Lowest total spent"];

// The page's own behaviour script for the menus (src/lib/menu-dismiss.ts), compiled and run in the page exactly as the browser runs it.
const DISMISS = `${ts.transpileModule(readFileSync(join(ROOT, "src/lib/menu-dismiss.ts"), "utf8"), { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2020 } }).outputText.replace(/^export /m, "")}\nwindow.__dismiss = attachMenuDismiss(document);`;

suite("the Customers page in a real browser: desktop, laptop, tablet and phone widths", { skip }, () => {
  let db;
  let h;
  let browser;
  let css = "";
  let ownerPerms;
  let lookupPerms;
  let page;
  const html = {};

  const read = (sql, who = "") => lines(db.ok(/;\s*$/.test(sql) ? sql : `${sql};`, who)).pop() ?? "";
  const q = (sql, who) => JSON.parse(read(sql, who));
  const rewrite = (script) => db.commit(`set local session_replication_role = replica;\n${script}`);
  const apiFor = (who) => ({ listCustomersPage: async (o) => q(`select admin.list_customers_page(${lit(o.search)}, ${lit(o.sort)}, ${o.page}, ${o.pageSize})::text`, who) });
  async function draw(search, who = AS.olivia, permissions = ownerPerms) {
    globalThis.__M1_STAFF__ = { staff: { email: "owner@example.test" }, permissions, api: apiFor(who) };
    return renderToStaticMarkup(await page.default({ searchParams: Promise.resolve(search) }));
  }
  const document = (body) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style></head><body>${body}</body></html>`;
  const addCustomer = (name, phone, created, source = "website") => {
    const id = randomUUID();
    db.commit(`insert into public.customers (id, full_name, phone, email, source) values ('${id}', ${lit(name)}, ${lit(phone)}, null, '${source}');`);
    rewrite(`update public.customers set created_at = '${created}', updated_at = '${created}' where id = '${id}';`);
    return id;
  };
  const historicalOrder = (customer, total, completedOn) => {
    const id = h.make(ONE(total), customer);
    rewrite(`update public.orders set origin = 'historical_import', status = 'delivered', placed_via = 'whatsapp', completed_at = timestamptz '${completedOn} 12:00+03' where id = '${id}';`);
  };

  before(async () => {
    ensureBuild();
    const cssDir = join(ROOT, ".next", "static", "css");
    css = readdirSync(cssDir).filter((f) => f.endsWith(".css")).map((f) => readFileSync(join(cssDir, f), "utf8")).join("\n");
    assert.ok(css.length > 10_000, "the compiled stylesheet was found");
    db = startDatabase({ schedule: "confirmed" });
    seedIdempotencyFixtures(db);
    h = makeHelpers(db);
    db.commit(`insert into auth.users (id, email) values ('${LOOKUP}', 'lookup@example.test');
      insert into private.staff_roles (code, description) values ('lookup', 'TEST ONLY: may read customers and nothing else');
      insert into private.role_permissions (role_code, permission_code) values ('lookup', 'customers.read');
      insert into private.staff_members (user_id, role_code, display_name, is_active) values ('${LOOKUP}', 'lookup', 'Lookup (test)', true);`);
    const perms = (as) => new Set(JSON.parse(read("select coalesce(jsonb_agg(p), '[]'::jsonb)::text from admin.my_permissions() p", as)));
    ownerPerms = perms(AS.olivia);
    // this suite measures the default owner layout; the administrative deletion controls (records.delete, PLAT-0012) are tested in the pages suites
    ownerPerms.delete("records.delete");
    lookupPerms = perms(AS_LOOKUP);

    // historical customers (one with an Arabic name and a long name), then website customers of every kind
    historicalOrder(addCustomer("Hadi Historic", "+97455557001", "2026-10-01T09:00:00Z", "whatsapp"), 500_000, "2022-03-03");
    historicalOrder(addCustomer("Mohammed Abdulrahman Al-Thani Historic Customer Account", "+97455557002", "2026-10-01T09:00:00Z", "whatsapp"), 1_250_000, "2023-07-07");
    historicalOrder(addCustomer("هدى التاريخية", "+97455557003", "2026-10-01T09:00:00Z", "whatsapp"), 120_000, "2024-01-01");
    historicalOrder(addCustomer("Yasser Historic", "+97455557004", "2026-10-01T09:00:00Z", "whatsapp"), 4_320_000, "2024-08-08");
    h.make(ONE(300_000), addCustomer("Wael Web", "+97455557101", "2023-01-01T09:00:00Z"));
    addCustomer("Waleed Web", "+97455557102", "2025-05-05T09:00:00Z");
    h.make(ONE(250_000), addCustomer("سلمى ويب", "+97455557103", "2024-02-02T09:00:00Z"));
    page = await import("../../src/app/admin/customers/page.tsx");
    html.plain = document(await draw({}));
    html.spend = document(await draw({ sort: "spent_desc" }));
    html.name = document(await draw({ sort: "name_desc" }));
    html.search = document(await draw({ q: "web", sort: "oldest" }));
    html.lookup = document(await draw({}, AS_LOOKUP, lookupPerms));
    html.empty = document(await draw({ q: "zzzz nobody" }));
    // 60 more website customers, so there are two pages
    db.commit(`insert into public.customers (id, full_name, phone, source)
      select gen_random_uuid(), 'Bulk ' || lpad(n::text, 2, '0'), '+9745555' || lpad((8000 + n)::text, 4, '0'), 'website' from generate_series(1, 60) n;`);
    rewrite(`with n as (select id, row_number() over (order by full_name) as i from public.customers where full_name like 'Bulk %')
             update public.customers c set created_at = timestamptz '2021-01-01 09:00+00' + (n.i * interval '1 day') from n where n.id = c.id;`);
    html.pager = document(await draw({}));
    html.pager2 = document(await draw({ page: "2" }));
    browser = await playwright.chromium.launch({ args: ["--no-sandbox"] });
    if (SHOTS) mkdirSync(SHOTS, { recursive: true });
  });
  after(async () => {
    await browser?.close();
    db?.stop();
  });

  const WIDTHS = [
    ["desktop", { width: 1280, height: 900 }],
    ["laptop", { width: 1024, height: 768 }],
    ["tablet", { width: 768, height: 1024 }],
    ["phone", { width: 390, height: 844 }],
    ["small-phone", { width: 360, height: 740 }],
  ];
  async function open(name, viewport, { script = false } = {}) {
    const context = await browser.newContext({ viewport, deviceScaleFactor: SHOTS ? 2 : 1 });
    const p = await context.newPage();
    await p.setContent(html[name], { waitUntil: "load" });
    if (script) await p.addScriptTag({ content: DISMISS });
    return { page: p, close: () => context.close() };
  }
  const box = async (p, selector) => {
    const b = await p.locator(selector).first().boundingBox();
    assert.ok(b, `${selector} is on the page and visible`);
    return b;
  };
  const sideways = (p) => p.evaluate(() => ({ page: document.documentElement.scrollWidth - window.innerWidth, shell: Math.max(0, ...[...document.querySelectorAll(".admin-root")].map((el) => el.scrollWidth - el.clientWidth)) }));
  const isOpen = (p, selector) => p.locator(selector).first().evaluate((el) => el.open === true);
  const onTop = (p, selector) =>
    p.locator(selector).first().evaluate((el) => {
      const r = el.getBoundingClientRect();
      const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      return Boolean(hit) && el.contains(hit);
    });
  const inside = (b, viewport, label) => {
    assert.ok(b.x >= -0.5 && b.x + b.width <= viewport.width + 0.5, `${label} is inside the screen (x ${Math.round(b.x)}, width ${Math.round(b.width)} of ${viewport.width})`);
  };
  /** The list as it is shown at this width (the default view): the table from 768px, a card per customer below it. */
  const firstRow = (viewport) => (viewport.width >= 768 ? "table tbody tr:not([data-group-row])" : "ul > li:not(:has(h3[data-group]))");

  for (const [label, viewport] of WIDTHS) {
    describe(`${label} (${viewport.width}px)`, () => {
      it("nothing scrolls sideways, in any state of the page (and with the menu open)", async () => {
        for (const name of ["plain", "spend", "name", "search", "lookup", "empty", "pager", "pager2"]) {
          const { page: p, close } = await open(name, viewport);
          try {
            const x = await sideways(p);
            assert.ok(x.page <= 0 && x.shell <= 0, `${name} at ${viewport.width}px scrolls sideways (${JSON.stringify(x)})`);
            await p.locator(T("customers-sort-button")).click();
            const withMenu = await sideways(p);
            assert.ok(withMenu.page <= 0 && withMenu.shell <= 0, `${name} with the menu open scrolls sideways (${JSON.stringify(withMenu)})`);
          } finally {
            await close();
          }
        }
      });

      it("above the table: the search field and the Sort by button; the button is at the right of the search on a wide screen and full width under it on a phone", async () => {
        const { page: p, close } = await open("plain", viewport);
        try {
          const b = {
            search: await box(p, "#customers-search-q"),
            searchButton: await box(p, `${T("customers-search")} button`),
            sort: await box(p, T("customers-sort-button")),
            summary: await box(p, T("customers-summary")),
          };
          for (const [k, x] of Object.entries(b)) inside(x, viewport, k);
          const bottom = (x) => x.y + x.height;
          const middle = (x) => x.y + x.height / 2;
          if (viewport.width >= 640) {
            for (const k of ["searchButton", "sort"]) assert.ok(Math.abs(middle(b[k]) - middle(b.search)) < 8, `${k} shares a row with the search field`);
            assert.ok(b.sort.x > b.search.x + b.search.width - 1, "Sort by is to the right of the search");
            assert.ok(b.search.width >= 200, `the search field is a real field (${Math.round(b.search.width)}px)`);
            const table = await box(p, "table");
            assert.ok(Math.abs(b.sort.x + b.sort.width - (table.x + table.width)) < 3, `the button's right edge lines up with the table's (${Math.round(b.sort.x + b.sort.width)} vs ${Math.round(table.x + table.width)})`);
          } else {
            assert.ok(b.sort.y >= bottom(b.search) - 1, "on a phone Sort by is on its own row under the search field");
            assert.ok(b.sort.width >= viewport.width - 80, `and takes the full width (${Math.round(b.sort.width)}px)`);
            assert.ok(b.search.width >= 200, `the search field is wide on a phone (${Math.round(b.search.width)}px)`);
          }
          for (const k of ["search", "searchButton", "sort"]) assert.ok(b[k].height >= 40, `${k} is tall enough to tap (${Math.round(b[k].height)}px)`);
          const rows = await p.evaluate(() => [...document.querySelectorAll("table tbody tr:not([data-group-row]), ul > li")].filter((el) => el.getClientRects().length > 0).map((el) => el.getBoundingClientRect().top));
          assert.ok(Math.min(...rows) >= bottom(b.sort) - 1, "the customers come after the controls");
        } finally {
          await close();
        }
      });

      it("the button says 'Sort by' and the sort in force, whole: the current choice is never cut off (the default's is the longest)", async () => {
        for (const [name, expected] of [["plain", SEVEN[0]], ["spend", SEVEN[5]], ["name", SEVEN[4]], ["search", SEVEN[1]]]) {
          const { page: p, close } = await open(name, viewport);
          try {
            assert.equal((await p.locator(T("customers-sort-current")).innerText()).trim(), expected);
            assert.equal(await p.locator(T("customers-sort-button")).getAttribute("aria-label"), `Sort by: ${expected}`);
            const cut = await p.locator(T("customers-sort-current")).evaluate((el) => el.scrollWidth - el.clientWidth);
            assert.ok(cut <= 1, `${name}: the current sort is cut off by ${cut}px`);
            assert.equal((await p.locator(`${T("customers-sort-button")} > span > span`).first().innerText()).trim(), "Sort by");
            const text = await box(p, T("customers-sort-current"));
            const btn = await box(p, T("customers-sort-button"));
            assert.ok(text.x + text.width <= btn.x + btn.width + 1, "the label stays inside its button");
          } finally {
            await close();
          }
        }
      });

      it("the list is a table from 768px and one card per customer below it; every column fits; the customer's name is a link in both", async () => {
        for (const name of ["plain", "spend"]) {
          const { page: p, close } = await open(name, viewport);
          try {
            const shown = await p.evaluate(() => ({
              table: [...document.querySelectorAll("table")].some((el) => el.getClientRects().length > 0),
              cards: [...document.querySelectorAll("ul > li")].some((el) => el.getClientRects().length > 0 && el.closest("main, .admin-root")),
            }));
            // the default is a table from 768px; the total-spent view has eight columns and is a table from 1280px (cards below it, as on the Orders page)
            if (viewport.width >= (name === "spend" ? 1280 : 768)) {
              assert.equal(shown.table, true, `${name}: a table at ${viewport.width}px`);
              const cols = await p.locator("table th[scope=col]").evaluateAll((els) => els.map((el) => ({ text: el.innerText.trim(), width: el.getBoundingClientRect().width })));
              assert.deepEqual(
                cols.map((c) => c.text.toUpperCase()),
                (name === "spend" ? ["CUSTOMER", "CODE", "PHONE", "SOURCE", "ORDERS", "TOTAL SPENT", "WEBSITE ACCOUNT", "SINCE"] : ["CUSTOMER", "CODE", "PHONE", "SOURCE", "ORDERS", "WEBSITE ACCOUNT", "SINCE"]),
              );
              // the table's own scroller (not the dashboard's row of section tabs, which scrolls by design)
              const cut = await p.locator("table").evaluate((t) => t.parentElement.scrollWidth - t.parentElement.clientWidth);
              assert.ok(cut <= 1, `${name}: the table is ${cut}px wider than the room it has`);
            } else {
              assert.equal(shown.table, false, `${name}: no table at ${viewport.width}px`);
              const card = await p.locator("ul > li").filter({ hasText: "Hadi Historic" }).first().innerText();
              for (const word of ["Code", "Phone", "Source", "Orders", "Website account", "Since"]) assert.match(card.toUpperCase(), new RegExp(word.toUpperCase()), `${name}: the card shows ${word}`);
              if (name === "spend") assert.match(card.toUpperCase(), /TOTAL SPENT/, "and the spending");
            }
            const link = p.locator("a[href^='/admin/customers/']:not([href$='/new'])").filter({ visible: true }).first();
            const b = await link.boundingBox();
            assert.ok(b.height >= 14 && b.width >= 40, `the customer's name is a readable link (${Math.round(b.width)}x${Math.round(b.height)}px)`);
          } finally {
            await close();
          }
        }
      });

      it("the two group headings are small quiet labels: Historical Customers above the historical customers, Website Customers above the rest, and none under another sort", async () => {
        const { page: p, close } = await open("plain", viewport);
        try {
          const heading = viewport.width >= 768 ? "th[data-group]" : "h3[data-group]";
          const labels = await p.locator(heading).filter({ visible: true }).evaluateAll((els) => els.map((el) => ({ text: el.innerText.trim(), font: parseFloat(getComputedStyle(el).fontSize), y: el.getBoundingClientRect().top, w: el.getBoundingClientRect().width })));
          assert.deepEqual(labels.map((l) => l.text.toUpperCase()), ["HISTORICAL CUSTOMERS", "WEBSITE CUSTOMERS"]);
          for (const l of labels) assert.ok(l.font <= 12, `a small label (${l.font}px), not a section title`);
          const rowFont = await p.locator(viewport.width >= 768 ? "table tbody td" : "ul > li a").filter({ visible: true }).first().evaluate((el) => parseFloat(getComputedStyle(el).fontSize));
          assert.ok(labels[0].font < rowFont, `quieter than the rows (${labels[0].font}px against ${rowFont}px)`);
          const y = async (text) => (await p.locator(`text=${text}`).filter({ visible: true }).first().boundingBox()).y;
          assert.ok(labels[0].y < (await y("Hadi Historic")), "the Historical Customers label is above Hadi Historic");
          assert.ok((await y("Hadi Historic")) < labels[1].y, "and Hadi Historic is above the Website Customers label");
          assert.ok(labels[1].y < (await y("Wael Web")), "the Website Customers label is above the first website customer");
          if (viewport.width >= 768) assert.equal(await p.locator("table").count(), 1, "one table, not two");
          for (const name of ["spend", "name", "search"]) {
            const other = await open(name, viewport);
            try {
              assert.equal(await other.page.locator("[data-group]").count(), 0, `${name}: no heading`);
            } finally {
              await other.close();
            }
          }
        } finally {
          await close();
        }
      });

      it("the menu is closed until clicked, then opens ON TOP of the list without moving it: opaque, inside the screen, seven choices (the current one marked), each tall enough to tap", async () => {
        const { page: p, close } = await open("name", viewport);
        try {
          const row = firstRow(viewport);
          // Where the list sits IN THE DOCUMENT (its position plus the page's scroll), so a click that nudges the page's scroll cannot look like the list moving.
          const placed = (selector) => p.locator(selector).first().evaluate((el) => ({ y: el.getBoundingClientRect().top + window.scrollY, height: el.getBoundingClientRect().height }));
          await p.locator(T("customers-sort-button")).scrollIntoViewIfNeeded();
          const before = await placed(row);
          assert.ok(!(await isOpen(p, T("customers-sort-menu"))), "closed until clicked");
          await p.locator(T("customers-sort-button")).click();
          assert.ok(await isOpen(p, T("customers-sort-menu")));
          const panel = await box(p, T("customers-sort-panel"));
          inside(panel, viewport, "the sort menu");
          assert.ok(panel.width >= 240, `wide enough to read (${Math.round(panel.width)}px)`);
          const after = await placed(row);
          assert.ok(Math.abs(after.y - before.y) < 1.5 && Math.abs(after.height - before.height) < 1.5, `the list did not move: the menu overlays it (${JSON.stringify(before)} then ${JSON.stringify(after)})`);
          const items = await p.locator(`${T("customers-sort-panel")} a`).evaluateAll((els) => els.map((el) => ({ text: el.innerText.trim(), h: el.getBoundingClientRect().height, w: el.scrollWidth - el.clientWidth, current: el.getAttribute("aria-current") })));
          assert.deepEqual(items.map((i) => i.text), SEVEN);
          for (const i of items) {
            assert.ok(i.h >= 40, `${i.text} is ${Math.round(i.h)}px tall`);
            assert.ok(i.w <= 1, `${i.text} is not cut off`);
          }
          assert.deepEqual(items.filter((i) => i.current === "true").map((i) => i.text), ["Customer name: Z–A"]);
          const bg = await p.locator(T("customers-sort-panel")).evaluate((el) => getComputedStyle(el).backgroundColor);
          assert.match(bg, /^rgb\(/, `the menu is opaque (${bg}), so the list never shows through`);
          await p.locator(`${T("customers-sort-panel")} li:last-child a`).scrollIntoViewIfNeeded(); // on a small phone the end of the menu is below the fold; the page scrolls to it
          assert.ok(await onTop(p, `${T("customers-sort-panel")} li:last-child a`), "the last choice is on top of the list (nothing covers or clips it)");
          assert.ok(await onTop(p, `${T("customers-sort-panel")} li:first-child a`), "and so is the first");
          const button = await box(p, T("customers-sort-button"));
          assert.ok(panel.y >= button.y + button.height - 1, "the menu hangs below its button");
          if (viewport.width >= 640) assert.ok(Math.abs(panel.x + panel.width - (button.x + button.width)) < 3, "and is right-aligned under it");
          if (SHOTS) {
            await p.setViewportSize({ width: viewport.width, height: Math.max(viewport.height, 900) });
            await p.screenshot({ path: join(SHOTS, `customers-sort-open-${label}.png`) });
          }
        } finally {
          await close();
        }
      });

      it("the menu closed, and the default page, as screenshots (when asked for), plus the total-spent view", async () => {
        if (!SHOTS) return;
        for (const [name, file] of [["plain", "closed-default"], ["spend", "closed-spend"], ["search", "closed-search"], ["lookup", "closed-no-orders-permission"], ["pager", "pager"], ["empty", "empty"]]) {
          const { page: p, close } = await open(name, viewport);
          try {
            await p.setViewportSize({ width: viewport.width, height: viewport.width >= 1024 ? 900 : 1100 });
            await p.screenshot({ path: join(SHOTS, `customers-${file}-${label}.png`) });
          } finally {
            await close();
          }
        }
        const { page: p, close } = await open("lookup", viewport);
        try {
          await p.locator(T("customers-sort-button")).click();
          await p.setViewportSize({ width: viewport.width, height: 900 });
          await p.screenshot({ path: join(SHOTS, `customers-sort-open-no-orders-permission-${label}.png`) });
        } finally {
          await close();
        }
        const spend = await open("spend", viewport);
        try {
          await spend.page.locator(T("customers-sort-button")).click();
          await spend.page.setViewportSize({ width: viewport.width, height: 900 });
          await spend.page.screenshot({ path: join(SHOTS, `customers-sort-open-spend-${label}.png`) });
        } finally {
          await spend.close();
        }
      });

      it("a person without orders.read is offered five choices in the same menu, and no spending is on the screen", async () => {
        const { page: p, close } = await open("lookup", viewport);
        try {
          await p.locator(T("customers-sort-button")).click();
          const items = await p.locator(`${T("customers-sort-panel")} a`).evaluateAll((els) => els.map((el) => el.innerText.trim()));
          assert.deepEqual(items, SEVEN.slice(0, 5));
          inside(await box(p, T("customers-sort-panel")), viewport, "the five-choice menu");
          const text = await p.evaluate(() => document.body.innerText);
          assert.equal(/total spent|QAR/i.test(text), false, "no spending anywhere");
        } finally {
          await close();
        }
      });

      it("a press outside the menu closes it, Escape closes it and puts focus back on its button, a press inside the panel keeps it open (the page's behaviour script, run for real)", async () => {
        const { page: p, close } = await open("plain", viewport, { script: true });
        try {
          await p.locator(T("customers-sort-button")).click();
          assert.ok(await isOpen(p, T("customers-sort-menu")));
          await p.locator("h1").first().click();
          assert.ok(!(await isOpen(p, T("customers-sort-menu"))), "a press on the page closes the menu");
          await p.locator(T("customers-sort-button")).click();
          await p.locator(T("customers-sort-panel")).click({ position: { x: 100, y: 3 } }); // the panel's own padding, clear of its rounded corner
          assert.ok(await isOpen(p, T("customers-sort-menu")), "a press on the panel's own padding keeps it open");
          await p.keyboard.press("Escape");
          assert.ok(!(await isOpen(p, T("customers-sort-menu"))), "Escape closes it");
          assert.equal(await p.evaluate(() => document.activeElement?.getAttribute("data-testid")), "customers-sort-button", "focus is back on the button");
          await p.locator(T("customers-sort-button")).click();
          await p.locator("#customers-search-q").click();
          assert.ok(!(await isOpen(p, T("customers-sort-menu"))), "a press on the search field closes the open menu");
          await p.locator(T("customers-sort-button")).click();
          await p.locator(T("customers-sort-button")).click();
          assert.ok(!(await isOpen(p, T("customers-sort-menu"))), "a second press on the button closes it");
        } finally {
          await close();
        }
      });

      it("the menu works from the keyboard: Tab reaches the button, Enter or Space opens it, Tab walks the seven choices, Escape closes it", async () => {
        const { page: p, close } = await open("plain", viewport, { script: true });
        try {
          await p.locator("#customers-search-q").focus();
          await p.keyboard.press("Tab"); // the Search button
          await p.keyboard.press("Tab"); // the Sort by button
          assert.equal(await p.evaluate(() => document.activeElement?.getAttribute("data-testid")), "customers-sort-button", "Tab reaches the Sort by button after the search");
          await p.keyboard.press("Enter");
          assert.ok(await isOpen(p, T("customers-sort-menu")), "Enter opens it");
          await p.keyboard.press("Tab");
          assert.equal(await p.evaluate(() => document.activeElement?.getAttribute("data-testid")), "customers-sort-historical_first", "Tab moves to the first choice");
          for (let i = 0; i < 6; i += 1) await p.keyboard.press("Tab");
          assert.equal(await p.evaluate(() => document.activeElement?.getAttribute("data-testid")), "customers-sort-spent_asc", "seven choices in a row");
          const ring = await p.locator(T("customers-sort-spent_asc")).evaluate((el) => {
            const s = getComputedStyle(el);
            return `${s.outlineStyle} ${s.outlineWidth}`;
          });
          assert.doesNotMatch(ring, /^none/, `a visible focus ring (${ring})`);
          await p.keyboard.press("Escape");
          assert.ok(!(await isOpen(p, T("customers-sort-menu"))));
          await p.keyboard.press("Space");
          assert.ok(await isOpen(p, T("customers-sort-menu")), "Space opens it again");
        } finally {
          await close();
        }
      });

      it("with more than 50 customers the pager sits below the list, inside the screen, with tappable Previous and Next, and carries the sort", async () => {
        const { page: p, close } = await open("pager", viewport);
        try {
          const pager = await box(p, T("customers-pager"));
          inside(pager, viewport, "the pager");
          const rows = await p.evaluate(() => [...document.querySelectorAll("table tbody tr:not([data-group-row]), ul > li")].filter((el) => el.getClientRects().length > 0).map((el) => el.getBoundingClientRect().bottom));
          assert.ok(pager.y >= Math.max(...rows) - 1, "the pager is below the customers");
          const next = await box(p, T("customers-next"));
          assert.ok(next.height >= 38, `Next is ${Math.round(next.height)}px tall`);
          assert.equal((await p.locator(T("customers-page-of")).innerText()).trim(), "Page 1 of 2");
          assert.equal(await p.locator(T("customers-next")).getAttribute("href"), "/admin/customers?page=2");
          assert.equal(await p.locator(T("customers-prev")).getAttribute("aria-disabled"), "true");
          const two = await open("pager2", viewport);
          try {
            assert.equal(await two.page.locator(T("customers-prev")).getAttribute("href"), "/admin/customers");
            inside(await box(two.page, T("customers-pager")), viewport, "the pager on page 2");
          } finally {
            await two.close();
          }
          const small = await open("plain", viewport);
          try {
            assert.equal(await small.page.locator(T("customers-pager")).count(), 0, "no pager while 50 or fewer customers match");
          } finally {
            await small.close();
          }
        } finally {
          await close();
        }
      });
    });
  }
});
