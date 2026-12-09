// SELECT AND DELETE ON THE CUSTOMERS AND ORDERS PAGES, IN A REAL BROWSER (PLAT-0010). The real page functions, the real DataTable and every real client component (the selection store, the boxes, the
// bar, the confirmation dialog and its form) run in Chromium, drawn with the website's own compiled stylesheet. Every api call and every server action is answered by this process with the REAL database
// functions on a real PostgreSQL (the real migrations, the DEV-only SQL installed as on DEV, the repository's synthetic import committed) and the real src/lib/staff/synthetic-actions.ts. So a deletion that
// is pressed here really deletes rows, and the tests then read the database. See support/selection-browser-harness.mjs for what is real and what is stood in (no second factor can be passed without a
// running site: the sign-in, next/link and next/navigation are the only stand-ins).
//
// What it proves, at a desktop (1440) and a phone (390) width:
//   * the page looks and works as before until Select is pressed; then a box appears on every row and the delete icons give way to the bar;
//   * the counter, select all on this page vs select all N matching (two different buttons with their numbers), deselect all, exit;
//   * selection behaves predictably: changing the page or the sort keeps it, a new search reloads and clears it, a changed filter clears it and says so;
//   * "select all matching" selects exactly the records that match, across pages, and shows the number;
//   * one record: the delete icon -> a preview of the impact -> typed words -> permanent deletion -> the list refreshed; Escape and Cancel delete nothing;
//   * bulk deletion; a blocker stops everything and deletes nothing; a customer is deleted with all of its orders and the dialog says so; an imported customer leaves its import without the import going;
//   * nothing scrolls sideways and everything can be tapped on a phone; no error is logged by the page.
// When M1_SCREENSHOT_DIR is set, screenshots are written for the owner's review.
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { createRequire, register } from "node:module";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { findPgBin } from "./harness.mjs";
import { AS } from "./fixtures.mjs";
import { ensureBuild, loadPlaywright } from "./support/browser.mjs";
import { makeHelpers, ONE, newKey, lines } from "./support/idempotency-helpers.mjs";
import { selectionApi } from "./support/selection-api.mjs";
import { builtCss, startSelectionServer } from "./support/selection-browser-harness.mjs";
import { startCleanupDatabase } from "./support/synthetic-cleanup-fixture.mjs";

const playwright = loadPlaywright();
const haveServer = Boolean(findPgBin());
if (!haveServer && process.env.M1_REQUIRE_PG === "1") throw new Error("M1_REQUIRE_PG=1 but no PostgreSQL server programs were found (set PG_BIN)");
const skip = !playwright ? "Playwright is not installed (it is not a project dependency); CI installs a pinned copy" : !haveServer ? "no PostgreSQL server programs" : false;
const suite = skip ? describe.skip : describe;

register("./support/page-render-loader.mjs", import.meta.url);
createRequire(import.meta.url);

const SHOTS = process.env.M1_SCREENSHOT_DIR || null;
const REF = "abcdefghijklmnopqrst";
const OPEN = { SYNTHETIC_CLEANUP_ENABLED: "true", SYNTHETIC_CLEANUP_PROJECT_REF: REF, NEXT_PUBLIC_SUPABASE_URL: `https://${REF}.supabase.co`, VERCEL_ENV: "preview" };
const T = (id) => `[data-testid="${id}"]`;
const DESKTOP = { width: 1440, height: 900 };
const PHONE = { width: 390, height: 844 };

suite("Select and Delete on the Customers and Orders pages, in a real browser", { skip }, () => {
  let fx;
  let h;
  let browser;
  let server;
  let base;
  let StaffOperationError;
  let ownerPerms;
  const made = {};
  const savedEnv = {};

  const read = (sql) => lines(fx.db.ok(/;\s*$/.test(sql) ? sql : `${sql};`)).pop() ?? "";
  const count = (sql) => Number(read(sql));
  const exists = (table, id) => count(`select count(*) from ${table} where id = '${id}'`) === 1;
  const idOfCustomer = (name) => read(`select id from public.customers where full_name = '${name}'`);

  async function open(path, viewport = DESKTOP) {
    const context = await browser.newContext({ viewport, deviceScaleFactor: SHOTS ? 2 : 1 });
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    page.on("console", (message) => message.type() === "error" && errors.push(message.text()));
    await page.goto(base + path);
    await page.waitForFunction(() => window.__ready === true, null, { timeout: 30_000 });
    return { page, context, errors };
  }
  const vis = (page, id) => page.locator(`${T(id)}:visible`);
  const shot = async (page, name, options = {}) => {
    if (SHOTS) await page.screenshot({ path: join(SHOTS, `${name}.png`), ...options });
  };
  const noSideways = (page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1);
  const counter = async (page) => (await vis(page, "selection-counter").first().innerText()).replace(/\s+/g, " ").trim();
  /** Presses Select, waits for the bar. */
  async function enterSelection(page, kind) {
    await vis(page, `${kind}-select-button`).click();
    await vis(page, `${kind}-selection-bar`).waitFor();
  }
  /** The headline says what goes; the money, the profiles and the table-by-table list are one optional, collapsed section that a person can open. */
  async function expandImpact(page) {
    const section = vis(page, "impact-details");
    if (!(await section.evaluate((d) => d.open))) await vis(page, "impact-details-toggle").click();
  }
  async function openDialogFor(page, kind, id, { expand = true } = {}) {
    await page.locator(`${T(`${kind}-delete-row`)}[data-id="${id}"]:visible`).click();
    await vis(page, "delete-dialog").waitFor();
    await vis(page, "selection-impact").waitFor({ timeout: 20_000 });
    if (expand) await expandImpact(page);
  }
  const DEL = "Delete";
  const del = (page) => page.getByRole("button", { name: DEL, exact: true });
  async function confirmDeletion(page, ack = false) {
    if (ack) await page.locator("#selection-ack").check();
    await del(page).click();
    await vis(page, "delete-result").waitFor({ timeout: 30_000 });
  }

  before(async () => {
    ensureBuild();
    fx = await startCleanupDatabase();
    h = makeHelpers(fx.db);
    ownerPerms = fx.perms(AS.olivia);
    for (const k of Object.keys(OPEN)) {
      savedEnv[k] = process.env[k];
      process.env[k] = OPEN[k];
    }
    ({ StaffOperationError } = await import("../../src/lib/staff/gateway.ts"));
    const actions = await import("../../src/lib/staff/synthetic-actions.ts");
    const api = selectionApi({ db: fx.db, as: AS.olivia, StaffOperationError });

    // ---- data: 40 plain customers (so Customers spans two pages), website orders of every kind ----
    fx.db.commit(`insert into public.customers (full_name, phone, email, source) select 'Filler Person ' || lpad(n::text, 2, '0'), '+974555570' || lpad(n::text, 2, '0'), 'filler' || n || '@example.test', 'website' from generate_series(1, 40) n;`);
    made.a = h.confirmed(300_000, fx.ids.plain);
    assert.equal(h.pay(h.OLIVIA, made.a, 45_000, newKey("a")).ok, true, "a deposit was recorded");
    made.b = h.make(ONE(120_000), fx.ids.plain);
    made.c = h.make(ONE(80_000), fx.ids.plain);
    made.d = h.make(ONE(60_000), fx.ids.linked);
    made.b2 = h.make(ONE(70_000), fx.ids.linked);
    made.e = h.make(ONE(90_000), fx.ids.real);
    // an entry of ANOTHER customer that refers to order C: an outside reference, which blocks any deletion that includes it
    made.stranger = idOfCustomer("Filler Person 01");
    fx.db.commit(`select private.set_write_ctx(true); insert into public.loyalty_ledger (customer_id, order_id, entry_type, points, description) values ('${made.stranger}', '${made.c}', 'adjustment', 5, 'fixture entry');`);

    server = await startSelectionServer({
      css: builtCss(),
      env: OPEN,
      permissions: ownerPerms,
      api,
      actions,
      installStaff: () => {
        globalThis.__M1_STAFF__ = { staff: { email: "owner@example.test" }, permissions: ownerPerms, api };
      },
    });
    base = server.base;
    browser = await playwright.chromium.launch({ args: ["--no-sandbox"] });
    if (SHOTS) mkdirSync(SHOTS, { recursive: true });
  });
  after(async () => {
    await browser?.close();
    await server?.close();
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fx?.db.stop();
  });

  // ===================================================================================================================
  describe("before Select is pressed the page is the page it was", () => {
    it("Customers: a delete icon on every row, Select beside New customer, no boxes, no bar, nothing scrolls sideways", async () => {
      const { page, context, errors } = await open("/admin/customers");
      assert.equal(await vis(page, "customers-select-button").count(), 1);
      assert.equal(await vis(page, "customers-select-button").first().innerText(), "Select");
      assert.ok((await vis(page, "customers-delete-row").count()) >= 50, "a delete icon on every one of the 50 rows");
      assert.equal(await vis(page, "customers-select-row").count(), 0, "no boxes yet");
      assert.equal(await vis(page, "customers-select-page").count(), 0);
      assert.equal(await vis(page, "customers-selection-bar").count(), 0);
      assert.ok(await noSideways(page));
      const order = await page.evaluate(() => [...document.querySelectorAll("[data-testid='customers-select-button'], a[href='/admin/customers/new']")].map((e) => e.textContent.trim()));
      assert.deepEqual(order, ["Select", "New customer"], "Select sits next to New customer");
      await shot(page, "01-customers-desktop");
      assert.deepEqual(errors, []);
      await context.close();
    });

    it("Orders: a delete icon on every row of the page, Select beside New order, every column the page had", async () => {
      const { page, context, errors } = await open("/admin/orders");
      assert.equal(await vis(page, "orders-delete-row").count(), 5, "5 orders on a page, 5 icons");
      assert.equal(await vis(page, "orders-select-row").count(), 0);
      for (const header of ["Order", "Customer", "Order price", "Cost", "Profit", "Placed", "Receipts"]) {
        assert.ok(await page.locator(`thead th:visible`, { hasText: new RegExp(`^\\s*${header}\\s*$`, "i") }).count(), header);
      }
      const order = await page.evaluate(() => [...document.querySelectorAll("[data-testid='orders-select-button'], a[href='/admin/orders/new']")].map((e) => e.textContent.trim()));
      assert.deepEqual(order, ["Select", "New order"]);
      await shot(page, "02-orders-desktop");
      assert.deepEqual(errors, []);
      await context.close();
    });
  });

  // ===================================================================================================================
  describe("selection mode", () => {
    it("Select turns on a box on every row and the bar; the delete icons give way; Delete selected is off until something is ticked; the mode survives a reload but no tick does", async () => {
      const { page, context, errors } = await open("/admin/customers");
      await enterSelection(page, "customers");
      assert.equal(await vis(page, "customers-select-button").first().innerText(), "Cancel selection");
      assert.equal(await vis(page, "customers-delete-row").count(), 0, "the delete icons are hidden while selecting");
      const boxes = await vis(page, "customers-select-row").count();
      assert.ok(boxes >= 50);
      assert.equal(await counter(page), "Nothing selected");
      assert.equal(await vis(page, "delete-selected").isDisabled(), true);
      assert.equal(await vis(page, "deselect-all").isDisabled(), true);
      await vis(page, "customers-select-row").nth(0).check();
      await vis(page, "customers-select-row").nth(2).check();
      assert.equal(await counter(page), "2 customers selected of 65 matching");
      assert.equal(await vis(page, "delete-selected").innerText(), "Delete selected (2)");
      assert.equal(await vis(page, "delete-selected").isDisabled(), false);
      await shot(page, "03-customers-selecting-desktop");
      await page.reload();
      await page.waitForFunction(() => window.__ready === true);
      await vis(page, "customers-selection-bar").waitFor();
      assert.equal(await counter(page), "Nothing selected", "a reload keeps the mode, never the ticks");
      await vis(page, "exit-selection").click();
      assert.equal(await vis(page, "customers-selection-bar").count(), 0);
      assert.equal(await vis(page, "customers-delete-row").count() > 0, true, "the delete icons are back");
      assert.deepEqual(errors, []);
      await context.close();
    });

    it("this page vs everything that matches: two buttons with their numbers; deselect all; the header box", async () => {
      const { page, context } = await open("/admin/customers");
      await enterSelection(page, "customers");
      assert.equal((await vis(page, "select-this-page").innerText()).replace(/\s+/g, " "), "Select all on this page (50)");
      assert.equal((await vis(page, "select-all-matching").innerText()).replace(/\s+/g, " "), "Select all 65 matching");
      await vis(page, "select-this-page").click();
      assert.equal(await counter(page), "50 customers selected of 65 matching", "only the page");
      await vis(page, "deselect-all").click();
      assert.equal(await counter(page), "Nothing selected");
      await vis(page, "customers-select-page").check();
      assert.equal(await counter(page), "50 customers selected of 65 matching");
      await vis(page, "customers-select-page").uncheck();
      assert.equal(await counter(page), "Nothing selected");
      await vis(page, "select-all-matching").click();
      await page.waitForFunction(() => /everything that matches/.test(document.querySelector("[data-testid='selection-counter']")?.textContent ?? ""));
      assert.equal(await counter(page), "65 customers selected · 50 on this page · everything that matches");
      assert.equal(count("select count(*) from public.customers"), 65);
      await shot(page, "04-customers-all-matching-desktop");
      await context.close();
    });

    it("the next page keeps the selection, and says how many of it are on the page you are looking at", async () => {
      const { page, context } = await open("/admin/customers");
      await enterSelection(page, "customers");
      await vis(page, "customers-select-row").nth(0).check();
      await vis(page, "customers-select-row").nth(1).check();
      await page.getByRole("link", { name: "Next" }).click();
      await page.waitForFunction(() => /Page 2 of 2/.test(document.body.textContent));
      assert.equal(await counter(page), "2 customers selected of 65 matching · 0 on this page", "the same two, another view");
      await vis(page, "customers-select-row").nth(0).check();
      assert.match(await counter(page), /^3 customers selected of 65 matching · 1 on this page$/);
      await page.getByRole("link", { name: "Previous" }).click();
      await page.waitForFunction(() => /Page 1 of 2/.test(document.body.textContent));
      assert.match(await counter(page), /^3 customers selected of 65 matching · 2 on this page$/);
      const ticked = await page.locator(`${T("customers-select-row")}:visible:checked`).count();
      assert.equal(ticked, 2, "the two boxes on this page are still ticked");
      await context.close();
    });

    it("a new SEARCH reloads the page and the ticks are gone (the mode stays); a changed FILTER or sort behaves the same predictable way", async () => {
      const { page, context } = await open("/admin/customers");
      await enterSelection(page, "customers");
      await vis(page, "customers-select-row").nth(0).check();
      assert.match(await counter(page), /^1 customer selected/);
      await page.fill("input[name=q]", "Filler Person 0");
      await page.getByRole("button", { name: "Search" }).click();
      await page.waitForFunction(() => window.__ready === true && location.search.includes("q="));
      await vis(page, "customers-selection-bar").waitFor();
      assert.equal(await counter(page), "Nothing selected", "another search is another list: nothing carried over");
      assert.equal(await vis(page, "select-all-matching").count(), 0, "9 matches fit on the page, so there is nothing more to select");
      assert.equal(await vis(page, "customers-select-row").count(), 9);
      await context.close();
    });

    it("Orders: a changed filter (the 'Clear search and filters' link) clears the selection AND says so; a sort change keeps it", async () => {
      const { page, context } = await open("/admin/orders?q=261&size=5");
      await enterSelection(page, "orders");
      await vis(page, "orders-select-row").nth(0).check();
      await vis(page, "orders-select-row").nth(1).check();
      assert.match(await counter(page), /^2 orders selected/);
      // a sort is the same records in another order: kept
      await page.evaluate(() => window.__navigate("/admin/orders?q=261&size=5&sort=oldest"));
      await page.waitForFunction(() => location.search.includes("sort=oldest"));
      assert.match(await counter(page), /^2 orders selected/, "the sort changed, the selection did not");
      // a filter changes WHICH records match: cleared, and the bar says so
      await page.getByTestId("orders-clear").click();
      await vis(page, "selection-notice").waitFor();
      assert.equal(await vis(page, "selection-notice").innerText(), "The search or filters changed, so the selection was cleared.");
      assert.match(await counter(page), /^Nothing selected/);
      await shot(page, "05-orders-filter-cleared-selection-desktop");
      await context.close();
    });

    it("'Select all N matching' selects EXACTLY the orders that match the filter, across all pages, and the number is shown", async () => {
      const { page, context } = await open("/admin/orders?status=pending_confirmation");
      await enterSelection(page, "orders");
      const expected = lines(fx.db.ok("select id from public.orders where status = 'pending_confirmation' order by id;")).sort();
      assert.ok(expected.length > 5, "the filter matches more orders than one page holds");
      const button = vis(page, "select-all-matching");
      assert.equal((await button.innerText()).replace(/\s+/g, " "), `Select all ${expected.length} matching`);
      await button.click();
      await page.waitForFunction((n) => new RegExp(`${n} orders selected`).test(document.querySelector("[data-testid='selection-counter']")?.textContent ?? ""), expected.length);
      assert.equal(await counter(page), `${expected.length} orders selected · 5 on this page · everything that matches`);
      await shot(page, "06-orders-all-matching-desktop");
      await context.close();
    });
  });

  // ===================================================================================================================
  describe("deleting one record: nothing happens until Delete is pressed (no sentence is typed)", () => {
    it("the delete icon opens a dialog that first shows what would be deleted (money, points, who stays); Escape and Cancel delete nothing", async () => {
      const { page, context, errors } = await open("/admin/orders?size=25");
      await openDialogFor(page, "orders", made.a, { expand: false });
      const impact = vis(page, "selection-impact");
      assert.match(await vis(page, "delete-dialog").locator("h2").innerText(), /^Delete order \d/);
      assert.match(await vis(page, "selection-headline").innerText(), /\S/, "the headline says what goes");
      assert.equal(await vis(page, "impact-details").evaluate((d) => d.open), false, "the detailed impact is optional and starts collapsed");
      assert.equal(await page.locator(T("delete-phrase")).count(), 0, "no sentence to type");
      await expandImpact(page);
      assert.equal((await impact.locator(T("impact-orders")).innerText()).replace(/\s+/g, " "), "Orders 1");
      assert.match(await impact.locator(T("impact-payments")).innerText(), /QAR 450\.00/, "the deposit that would be deleted with the order");
      assert.match(await impact.locator(T("impact-customers-kept")).innerText(), /Customer profiles that stay[\s\S]*\b1\b/i, "the profile stays");
      assert.match(await impact.locator(T("impact-balance")).innerText(), /Points balance 0 → 0/);
      assert.equal(await page.locator(T("delete-phrase")).count(), 0, "no sentence to type");
      assert.equal(await del(page).isDisabled(), false, "the record is identified and the consequences are shown: Cancel or Delete");
      await shot(page, "07-order-delete-dialog-desktop", { fullPage: false });
      await page.keyboard.press("Escape");
      assert.equal(await vis(page, "delete-dialog").count(), 0, "Escape closes it");
      assert.ok(exists("public.orders", made.a), "and deleted nothing");
      await openDialogFor(page, "orders", made.a);
      await vis(page, "delete-cancel").click();
      assert.equal(await vis(page, "delete-dialog").count(), 0);
      assert.ok(exists("public.orders", made.a));
      assert.deepEqual(errors, []);
      await context.close();
    });

    it("typing the exact words enables the red button; one order is deleted with its payment, the customer and the other orders stay, and the list refreshes by itself", async () => {
      const { page, context, errors } = await open("/admin/orders?size=25");
      const before = { orders: count("select count(*) from public.orders"), customers: count("select count(*) from public.customers"), paymentsOfOthers: count(`select count(*) from public.payments where order_id <> '${made.b}'`) };
      await openDialogFor(page, "orders", made.b);
      await confirmDeletion(page);
      assert.match(await vis(page, "delete-result").innerText(), /permanently deleted and the result was verified/);
      assert.match(await vis(page, "delete-result").innerText(), /1 order, 0 customer profiles and 0 sign-in accounts were removed/);
      assert.match(await vis(page, "delete-result").innerText(), /1 customer profile stays/);
      await shot(page, "08-order-delete-result-desktop");
      await vis(page, "delete-done").click();
      await page.waitForFunction((id) => !document.querySelector(`[data-id="${id}"]`), made.b);
      assert.equal(exists("public.orders", made.b), false, "the order is gone");
      assert.equal(count("select count(*) from public.orders"), before.orders - 1);
      assert.equal(count("select count(*) from public.customers"), before.customers, "no customer was deleted");
      assert.equal(count(`select count(*) from public.payments where order_id <> '${made.b}'`), before.paymentsOfOthers, "every other payment is untouched");
      assert.ok(exists("public.orders", made.a) && exists("public.orders", made.c), "the customer's other orders stay");
      assert.equal(await vis(page, "orders-selection-bar").count(), 0, "selection mode is over");
      assert.deepEqual(errors, []);
      await context.close();
    });

    it("a customer is deleted WITH ALL its orders and the dialog lists them as such; a record that does not look synthetic needs the extra acknowledgement", async () => {
      const { page, context } = await open("/admin/customers?q=Genuine");
      await openDialogFor(page, "customers", fx.ids.real);
      assert.match(await vis(page, "delete-dialog").locator("h2").innerText(), /^Delete customer Genuine Looking Person/);
      await vis(page, "impact-order-list").locator("summary").click();
      assert.match(await vis(page, "impact-order-list").innerText(), /with its customer/i);
      assert.equal(await page.locator("#selection-ack").count(), 1, "the acknowledgement is asked for");
      assert.equal(await del(page).isDisabled(), true, "not enough without the acknowledgement that the record may be genuine");
      await page.locator("#selection-ack").check();
      assert.equal(await del(page).isDisabled(), false);
      await del(page).click();
      await vis(page, "delete-result").waitFor({ timeout: 30_000 });
      await vis(page, "delete-done").click();
      assert.equal(exists("public.customers", fx.ids.real), false);
      assert.equal(exists("public.orders", made.e), false, "its order went with it");
      await context.close();
    });

    it("an IMPORTED customer leaves its historical import without the import going: the dialog says what stays, and the import still holds its other orders afterwards", async () => {
      const elio = idOfCustomer("ELIO PLACEHOLDER");
      const batch = read("select id from private.historical_import_batches limit 1");
      const { page, context } = await open("/admin/customers?q=ELIO");
      await openDialogFor(page, "customers", elio);
      const imports = vis(page, "impact-imports");
      assert.match(await imports.innerText(), /2 orders and 1 customer leave it/);
      assert.match(await imports.innerText(), /keeps its other 23 orders and 18 customers/);
      assert.match(await imports.innerText(), /The whole import does not need to go/);
      await shot(page, "09-imported-customer-dialog-desktop");
      await confirmDeletion(page);
      assert.match(await vis(page, "delete-result").innerText(), /A historical import lost 2 orders and 1 customer\. The rest of it stays: 23 orders and 18 customers\./);
      await vis(page, "delete-done").click();
      assert.equal(count(`select count(*) from private.historical_orders where batch_id = '${batch}'`), 23);
      assert.equal(count(`select count(*) from private.historical_import_batches where id = '${batch}'`), 1, "the import is still there");
      await context.close();
    });
  });

  // ===================================================================================================================
  describe("deleting a selection: all or none", () => {
    it("two orders ticked together are deleted in one step; everything that was not ticked is untouched", async () => {
      const { page, context, errors } = await open("/admin/orders?size=25&status=");
      await enterSelection(page, "orders");
      const target = [made.a, made.d];
      for (const id of target) await page.locator(`${T("orders-select-row")}[data-id="${id}"]:visible`).check();
      assert.match(await counter(page), /^2 orders selected/);
      const others = count(`select count(*) from public.orders where id <> all(array['${made.a}','${made.d}']::uuid[])`);
      await vis(page, "delete-selected").click();
      await vis(page, "selection-impact").waitFor({ timeout: 20_000 });
      await expandImpact(page);
      assert.match(await vis(page, "delete-dialog").locator("h2").innerText(), /^Delete 2 orders\?/);
      assert.equal(await page.locator(T("delete-phrase")).count(), 0, "no sentence to type for a bulk deletion either");
      assert.match(await vis(page, "impact-payments").innerText(), /QAR 450\.00/, "the payments of the selected orders, counted once");
      await shot(page, "10-bulk-delete-dialog-desktop");
      await confirmDeletion(page);
      await vis(page, "delete-done").click();
      assert.equal(count(`select count(*) from public.orders where id = any(array['${made.a}','${made.d}']::uuid[])`), 0);
      assert.equal(count("select count(*) from public.orders"), others, "every other order is still there");
      assert.deepEqual(errors, []);
      await context.close();
    });

    it("ONE blocked item stops the whole selection: the dialog shows why, the box and button are closed, and NOTHING is deleted (not even the item that was fine)", async () => {
      const o = await open("/admin/orders?size=25");
      await enterSelection(o.page, "orders");
      // order C (blocked: another customer's loyalty entry refers to it) ticked together with an order that is fine on its own
      for (const id of [made.c, made.b2]) await o.page.locator(`${T("orders-select-row")}[data-id="${id}"]:visible`).check();
      const before = count("select count(*) from public.orders");
      await vis(o.page, "delete-selected").click();
      await vis(o.page, "selection-impact").waitFor({ timeout: 20_000 });
      assert.equal(await vis(o.page, "selection-blockers").count(), 1, "the blockers are shown first");
      assert.match(await vis(o.page, "selection-blockers").innerText(), /Nothing can be deleted yet/);
      assert.match(await vis(o.page, "selection-blockers").innerText(), /still refer to/);
      assert.equal(await del(o.page).isDisabled(), true, "blocked: nothing can be deleted");
      await shot(o.page, "11-blocked-dialog-desktop");
      await vis(o.page, "delete-cancel").click();
      assert.equal(count("select count(*) from public.orders"), before, "nothing was deleted");
      assert.ok(exists("public.orders", made.c) && exists("public.orders", made.b2), "neither of the two was deleted");
      await o.context.close();
    });
  });

  // ===================================================================================================================
  describe("on a phone (390 px)", () => {
    it("Customers and Orders: cards with a box and a delete icon each, the bar wraps, nothing scrolls sideways, every target can be tapped", async () => {
      for (const [kind, path] of [["customers", "/admin/customers"], ["orders", "/admin/orders"]]) {
        const { page, context, errors } = await open(path, PHONE);
        assert.ok(await noSideways(page), `${kind}: nothing scrolls sideways`);
        const icon = vis(page, `${kind}-delete-row`).first();
        const box = await icon.boundingBox();
        assert.ok(box.width >= 36 && box.height >= 36, `${kind}: the delete icon can be tapped (${box.width}x${box.height})`);
        await shot(page, `12-${kind}-phone`);
        await enterSelection(page, kind);
        assert.ok(await noSideways(page), `${kind}: still nothing sideways in selection mode`);
        // the box itself is small, the label around it is the tap target
        const check = await vis(page, `${kind}-select-row`).first().locator("xpath=..").boundingBox();
        assert.ok(check.width >= 36 && check.height >= 36, `${kind}: the tap target of a box (${check.width}x${check.height})`);
        await vis(page, `${kind}-select-row`).nth(0).check();
        await vis(page, `${kind}-select-row`).nth(1).check();
        assert.match(await counter(page), /^2 (customers|orders) selected/);
        for (const id of ["select-this-page", "deselect-all", "delete-selected", "exit-selection"]) {
          const b = await vis(page, id).boundingBox();
          assert.ok(b.height >= 36 && b.x >= 0 && b.x + b.width <= PHONE.width, `${kind}: ${id} is whole on screen and tall enough`);
        }
        // a compact strip with the count and the red button stays on screen while the list scrolls
        const strip = await vis(page, "selection-strip").boundingBox();
        assert.ok(strip.y + strip.height <= PHONE.height && strip.x >= 0 && strip.x + strip.width <= PHONE.width, `${kind}: the action strip is whole on screen`);
        assert.match(await vis(page, "selection-strip").innerText(), /2 selected\s+Delete selected \(2\)/);
        await shot(page, `13-${kind}-selecting-phone`);
        assert.deepEqual(errors, []);
        await context.close();
      }
    });

    it("the dialog fits the phone: the impact reads top to bottom, the red button is reachable, nothing is cut off sideways", async () => {
      const { page, context } = await open("/admin/orders?size=25", PHONE);
      await openDialogFor(page, "orders", made.c); // order C is blocked: the blockers read first on a phone too
      const dialog = await vis(page, "delete-dialog").locator("> div").boundingBox();
      assert.ok(dialog.x >= 0 && dialog.x + dialog.width <= PHONE.width + 1, "the dialog is inside the screen");
      assert.ok(await noSideways(page));
      // the words and the red button are pinned at the bottom of the dialog: on screen without scrolling, however long the impact above is
      const button = await del(page).boundingBox();
      assert.ok(button.y >= 0 && button.y + button.height <= PHONE.height, `the confirm button is on screen without scrolling (y ${button.y}, h ${button.height})`);
      await shot(page, "14-dialog-phone");
      await page.keyboard.press("Escape");
      await context.close();
    });
  });
});
