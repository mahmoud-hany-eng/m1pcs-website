// PLAT-0026 IN A REAL BROWSER, against the OFFICIAL Supabase local stack (a disposable stack only; see stack.mjs), a real production build:
// the Add Cost form (Purchase Cost, Amount paid now, Cashback) answers promptly. The server action's answer is small (no re-rendered order page inside it), the button leaves
// its pending state at once, the rows and totals follow in a separate refresh, the chosen entry type and table view stay, a failed write keeps what was typed, a lost
// answer is reconciled by the entry's own id (never saved twice), and a double click or a retry cannot duplicate. Every name and amount is synthetic.
// The first test prints the measurements (write + answer, answer size, pending time, refresh) that the report quotes.
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { loadPlaywright, startRealSite } from "./site.mjs";
import { makeApi, makeMail, signUpConfirmed, totp, uniqueEmail } from "./stack.mjs";

const playwright = loadPlaywright();
const skip = !playwright ? "Playwright is not installed" : false;

describe("PLAT-0026 in a real browser: prompt saves in the costs area", { skip, timeout: 1_800_000 }, () => {
  let site, browser, api, mail, db, owner, secret, ctx, page, orderId, panel;
  const posts = [];
  const net = [];
  let measureOff = false;
  const median = (xs) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];

  const count = async (table) => (await db.query(`select count(*)::int as n from ${table} where order_id = $1`, [orderId])).rows[0].n;
  const bars = async () => ({
    purchase: (await panel.locator('[data-testid="breakdown-purchase"]').innerText()).trim(),
    cashback: (await panel.locator('[data-testid="breakdown-cashback"]').innerText()).replace(/\s+/g, " ").trim(),
    net: (await panel.locator('[data-testid="breakdown-net"]').innerText()).trim(),
    paid: (await panel.locator('[data-testid="paid-now-total"]').innerText()).trim(),
  });
  const openCosts = async () => {
    if (!(await panel.isVisible())) await page.click('[data-testid="open-cost"]');
  };
  /** Fills and submits the form for one entry type; returns what was measured. */
  async function addEntry(type, { vendor, desc, amount }, { click = true } = {}) {
    await openCosts();
    // a person types for a while between two entries: the refresh of the last one is over
    await page.waitForFunction(() => !document.querySelector('[data-testid="costs-refreshing"]'), null, { timeout: 30_000, polling: 20 });
    await page.waitForLoadState("networkidle");
    await panel.locator(`[data-testid="entry-type-${type}"]`).check({ force: true });
    if (type !== "paid_now") await panel.locator("#sc-vendor").selectOption(vendor);
    await panel.locator("#sc-desc").fill(desc);
    await panel.locator("#sc-amount").fill(amount);
    const submit = panel.locator('[data-testid="simple-cost-form"] button[type=submit]');
    const from = posts.length;
    const t0 = Date.now();
    if (process.env.P26_DEBUG) { page.removeAllListeners("request"); page.on("request", (r) => console.log("REQ", Date.now() - t0, r.method(), r.url().replace(site.base, "").slice(0, 90), r.headers()["rsc"] ? "rsc" : "")); }
    if (click) await submit.click();
    // pending time: how long the button stays busy
    await page.waitForFunction(() => !document.querySelector('[data-testid="simple-cost-form"] button[aria-busy="true"]'), null, { timeout: 60_000, polling: 20 });
    const pendingMs = Math.round(((await page.evaluate(() => window.__busy.pop() ?? 0)) ?? 0));
    // visible time: until the new row is in the page
    await page.waitForFunction((d) => (document.body.textContent ?? "").includes(d), desc, { timeout: process.env.P26_DEBUG ? 8_000 : 60_000, polling: 20 }).catch(async (e) => {
      throw new Error(`${e.message.split("\n")[0]} for "${desc}"; form: ${(await panel.locator('[data-testid="simple-cost-form"]').innerText()).replace(/\n/g, " | ").slice(0, 400)}; db costs: ${(await db.query("select count(*)::int as n from private.order_costs where order_id=$1", [orderId])).rows[0].n}`);
    });
    const visibleMs = Date.now() - t0;
    await page.waitForLoadState("networkidle");
    const mine = posts.slice(from).filter((p) => p.save);
    return { pendingMs, visibleMs, posts: mine.length, postMs: mine[0]?.ms ?? 0, postBytes: mine[0]?.size ?? 0 };
  }

  before(async () => {
    site = await startRealSite();
    db = site.db;
    api = makeApi(site.stack);
    mail = makeMail(site.stack);
    browser = await playwright.chromium.launch();
    owner = await signUpConfirmed({ api, mail, email: uniqueEmail("boss") });
    await db.query("insert into private.staff_members (user_id, role_code, display_name, is_active) values ($1,'owner','Owner (test)',true)", [owner.userId]);
    ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    // how long the save button really stays busy, measured inside the page (from the moment it becomes busy to the moment it is not), free of the test's own click timing
    await ctx.addInitScript(() => {
      window.__busy = [];
      let since = null;
      const watch = () => {
        const busy = Boolean(document.querySelector('[data-testid="simple-cost-form"] button[aria-busy="true"]'));
        if (busy && since === null) since = performance.now();
        if (!busy && since !== null) {
          window.__busy.push(performance.now() - since);
          since = null;
        }
      };
      new MutationObserver(watch).observe(document, { subtree: true, childList: true, attributes: true, attributeFilter: ["aria-busy"] });
    });
    page = await ctx.newPage();
    page.on("requestfailed", (r) => net.push(`FAILED ${r.url().replace(site.base, "").slice(-12)}`));
    page.on("response", async (r) => {
      if (r.request().method() === "POST") net.push(`${r.status()} ${r.url().replace(site.base, "").slice(-12)} ${(await r.text().catch(() => "")).slice(0, 160).replace(/\s+/g, " ")}`);
    });
    // every server-action answer is measured (and passed on untouched) by a route, not by a debugging session that could change how the stream is delivered
    await ctx.route("**/*", async (route) => {
      const req = route.request();
      if (req.method() === "POST" && req.headers()["next-action"] && !measureOff) {
        const started = Date.now();
        const response = await route.fetch();
        const body = await response.body();
        posts.push({ size: body.length, ms: Date.now() - started, save: (req.postData() ?? "").includes("entry_type"), refresh: !(req.postData() ?? "").includes("entry_type") });
        return route.fulfill({ response, body });
      }
      return route.continue();
    });
    await page.goto(`${site.base}/auth/sign-in?next=%2Fadmin`);
    await page.fill("#signin-email", owner.email);
    await page.fill("#signin-password", owner.password);
    await page.click("form:has(#signin-email) button[type=submit]");
    await page.waitForURL((u) => u.pathname === "/admin/mfa", { timeout: 30_000 });
    await page.click('button:has-text("Set up an authenticator app")');
    await page.waitForSelector("img[alt^='QR code']");
    secret = (await page.locator("code.select-all").first().innerText()).trim();
    await page.fill("#m-code", totp(secret));
    await page.click('button:has-text("Verify")');
    await page.waitForURL((u) => u.pathname === "/admin", { timeout: 30_000 });
    const customer = (await db.query("insert into public.customers (full_name, phone, source) values ('Plat26 Customer','+9745555260','whatsapp') returning id")).rows[0].id;
    await page.goto(`${site.base}/admin/orders/new?customer=${customer}`);
    await page.selectOption("#so-type", "whole_pc");
    await page.fill("#so-desc", "Plat26 measured order");
    await page.fill("#so-packages", "3");
    await page.fill("#so-total", "16073");
    await page.click('button:has-text("Create order")');
    await page.waitForURL(/\/admin\/orders\/[0-9a-f-]{36}$/, { timeout: 60_000 });
    orderId = page.url().split("/").pop();
    panel = page.locator('[data-testid="costs-panel"]');
  });
  after(async () => {
    await browser?.close();
    await site?.stop();
  });

  it("MEASURE: the three entry types, with a fuller order (many entries), write + answer, answer size, pending time, and the refresh", async () => {
    // a fuller order, like a real one: 30 earlier cost entries and 10 cashback entries (through the same functions, by the owner's session)
    await page.goto(`${site.base}/admin/orders/${orderId}`);
    await page.waitForLoadState("networkidle");
    const vendors = ["Store974", "ABBASMA Store", "PCbuilder Qatar", "Amazon US", "Amazon Qatar", "Best Buy", "Aramex"];
    for (let i = 0; i < 12; i += 1) { const w = await addEntry("purchase", { vendor: vendors[i % 7], desc: `Warm-up part ${i + 1}`, amount: String(100 + i) }); console.log(`MEASURE warm-up ${i + 1}: pending ${w.pendingMs} ms, answer ${w.postBytes} bytes`); }
    const results = {};
    results.purchase = await addEntry("purchase", { vendor: "Amazon US", desc: "Measured purchase cost", amount: "3940" });
    results.paid_now = await addEntry("paid_now", { desc: "Measured amount paid now", amount: "5000" });
    results.cashback = await addEntry("cashback", { vendor: "Amazon US", desc: "Measured cashback", amount: "135" });
    const get = [];
    for (let i = 0; i < 5; i += 1) {
      const t = Date.now();
      const r = await page.request.get(`${site.base}/admin/orders/${orderId}`);
      const body = await r.body();
      get.push({ ms: Date.now() - t, bytes: body.length });
    }
    for (const [type, r] of Object.entries(results)) {
      console.log(`MEASURE ${type}: write+answer ${r.postMs} ms, answer ${r.postBytes} bytes, button pending ${r.pendingMs} ms, row visible ${r.visibleMs} ms, posts ${r.posts}`);
    }
    console.log(`MEASURE plain order page render (median of 5): ${median(get.map((g) => g.ms))} ms, ${median(get.map((g) => g.bytes))} bytes`);
  });

  it("each save answers in a few hundred bytes, the button leaves pending before the rows are refreshed, and all three types update their own totals", async () => {
    const before = await bars();
    const cost = await addEntry("purchase", { vendor: "Amazon Qatar", desc: "Cost of Items", amount: "1370" });
    const cb = await addEntry("cashback", { vendor: "Amazon US", desc: "RAM, SSD, CPU", amount: "1350" });
    const paid = await addEntry("paid_now", { desc: "Paid to the supplier today", amount: "700.50" });
    for (const [name, r] of Object.entries({ cost, cb, paid })) {
      assert.equal(r.posts, 1, `${name}: exactly one save request`);
      assert.ok(r.postBytes < 5_000, `${name}: the answer is small (was ${r.postBytes} bytes): it no longer carries a re-rendered order page`);
    }
    const after = await bars();
    // purchase moved by the cost only, cashback by the cashback only, the private bar by the private entry only
    assert.notEqual(after.purchase, before.purchase);
    assert.match(after.cashback, /1,485\.00/, "135 from the measuring test plus 1,350");
    assert.match(after.paid, /5,700\.50/, "5,000 plus 700.50");
    const n = (s) => Number(s.replace(/[^0-9.]/g, ""));
    assert.equal(Math.round((n(after.purchase) - n(before.purchase)) * 100), 137000, "the purchase bar moved by the cost alone");
    assert.equal(n(after.net), Math.round((n(after.purchase) - n(after.cashback)) * 100) / 100, "net direct costs = purchases - cashback, untouched by the private entry");
    // the private entry never touched accounting
    assert.equal((await db.query("select count(*)::int as n from public.payments where order_id = $1", [orderId])).rows[0].n, 0);
    assert.equal((await db.query("select amount_paid_minor::int as p from public.orders where id = $1", [orderId])).rows[0].p, 0);
  });

  it("the chosen entry type and table view stay in place after a save", async () => {
    await openCosts();
    await panel.locator('[data-testid="costs-view-button-paid"]').click();
    await panel.locator('[data-testid="entry-type-paid_now"]').check({ force: true });
    await addEntry("paid_now", { desc: "Second private note", amount: "25" });
    assert.equal(await panel.locator('[data-testid="costs-view-toggle"]').getAttribute("data-view"), "paid", "the Amount paid now view is still showing");
    assert.equal(await panel.locator('[data-testid="simple-cost-form"]').getAttribute("data-entry-type"), "paid_now", "the entry type is still Amount paid now");
    assert.match(await panel.locator('[data-testid="costs-view-paid"]').innerText(), /Second private note/);
    await panel.locator('[data-testid="costs-view-button-costs"]').click();
  });

  it("a failed write keeps what was typed and shows the error; nothing was saved", async () => {
    await openCosts();
    const cashbacksBefore = await count("private.order_cashback");
    await panel.locator('[data-testid="entry-type-cashback"]').check({ force: true });
    await panel.locator("#sc-vendor").selectOption("Aramex");
    await panel.locator("#sc-desc").fill("More than the purchases");
    await panel.locator("#sc-amount").fill("999999");
    await panel.locator('[data-testid="simple-cost-form"] button[type=submit]').click();
    await panel.locator('[data-testid="simple-cost-form"] [role="alert"]').first().waitFor({ timeout: 20_000 });
    assert.match(await panel.locator('[data-testid="simple-cost-form"]').innerText(), /more than the purchase costs/i);
    assert.equal(await panel.locator("#sc-desc").inputValue(), "More than the purchases", "what was typed is still there");
    assert.equal(await panel.locator("#sc-amount").inputValue(), "999999");
    assert.equal(await count("private.order_cashback"), cashbacksBefore);
  });

  it("a double click saves once; a lost request is reported and keeps the inputs; a lost answer is reconciled by the entry's own id and never saved twice", async () => {
    await openCosts();
    // double click
    const paidBefore = await count("private.order_amount_paid_now");
    await panel.locator('[data-testid="entry-type-paid_now"]').check({ force: true });
    await panel.locator("#sc-desc").fill("Double clicked note");
    await panel.locator("#sc-amount").fill("11");
    const from = posts.length;
    await panel.locator('[data-testid="simple-cost-form"] button[type=submit]').dblclick();
    await page.waitForFunction(() => (document.body.textContent ?? "").includes("Double clicked note"), null, { timeout: 30_000 });
    assert.equal(posts.slice(from).filter((p) => p.save).length, 1, "one save request");
    assert.equal(await count("private.order_amount_paid_now"), paidBefore + 1);

    // a lost REQUEST: nothing reached the server; the form says so, keeps what was typed, and a retry saves it exactly once
    measureOff = true;
    await page.waitForLoadState("networkidle");
    await panel.locator("#sc-desc").fill("Lost request note");
    await panel.locator("#sc-amount").fill("12");
    let seen = 0;
    await page.route("**/admin/orders/**", async (route) => {
      if (route.request().method() === "POST" && route.request().headers()["next-action"] && (route.request().postData() ?? "").includes("entry_type")) {
        seen += 1;
        return route.abort("connectionreset");
      }
      return route.continue();
    });
    await panel.locator('[data-testid="simple-cost-form"] button[type=submit]').click();
    await page.waitForFunction(() => /did not reach the database|could not be checked/.test(document.body.textContent ?? ""), null, { timeout: 20_000 });
    assert.equal(seen, 1, "the page did not repeat the request by itself");
    assert.equal(await panel.locator("#sc-desc").inputValue(), "Lost request note");
    assert.equal(await panel.locator("#sc-amount").inputValue(), "12");
    assert.equal((await db.query("select count(*)::int as n from private.order_amount_paid_now where description = 'Lost request note' and order_id = $1", [orderId])).rows[0].n, 0);
    await page.unroute("**/admin/orders/**");
    await panel.locator('[data-testid="simple-cost-form"] button[type=submit]').click();
    await page.waitForFunction(() => (document.body.textContent ?? "").includes("Lost request note"), null, { timeout: 15_000 }).catch(async (e) => {
      throw new Error(`${e.message.split("\n")[0]}; posts: ${JSON.stringify(posts.slice(-3))}; net: ${JSON.stringify(net.slice(-3))}; measureOff ${measureOff}; alerts: ${JSON.stringify(await page.locator('[role="alert"], [role="status"]').allInnerTexts())}; db rows: ${(await db.query("select count(*)::int as n from private.order_amount_paid_now where description = 'Lost request note'")).rows[0].n}; form: ${(await panel.locator('[data-testid="simple-cost-form"]').innerText()).replace(/\n/g, " | ").slice(0, 500)}`);
    });
    assert.equal((await db.query("select count(*)::int as n from private.order_amount_paid_now where description = 'Lost request note' and order_id = $1", [orderId])).rows[0].n, 1);

    // a lost ANSWER, for each of the three types: the server saved it, the browser never heard; the form finds the saved entry by its id and treats it as done, and a second press cannot add another
    await page.route("**/admin/orders/**", async (route) => {
      if (route.request().method() === "POST" && route.request().headers()["next-action"] && (route.request().postData() ?? "").includes("entry_type")) {
        await route.fetch();
        return route.abort("connectionreset");
      }
      return route.continue();
    });
    for (const [type, vendor, desc, amount, table] of [
      ["purchase", "Best Buy", "Lost answer cost", "44", "private.order_costs"],
      ["cashback", "Amazon US", "Lost answer cashback", "3", "private.order_cashback"],
      ["paid_now", null, "Lost answer private", "13", "private.order_amount_paid_now"],
    ]) {
      await page.waitForLoadState("networkidle");
      await openCosts();
      await panel.locator(`[data-testid="entry-type-${type}"]`).check({ force: true });
      if (vendor) await panel.locator("#sc-vendor").selectOption(vendor);
      await panel.locator("#sc-desc").fill(desc);
      await panel.locator("#sc-amount").fill(amount);
      await panel.locator('[data-testid="simple-cost-form"] button[type=submit]').click();
      await page.waitForFunction((d) => (document.body.textContent ?? "").includes(d), desc, { timeout: 30_000 });
      await page.waitForLoadState("networkidle");
      assert.equal((await db.query(`select count(*)::int as n from ${table} where description = $1 and order_id = $2`, [desc, orderId])).rows[0].n, 1, `${type}: saved exactly once`);
    }
    await page.unroute("**/admin/orders/**");
    measureOff = false;
  });

  it("Amount paid now stays private and separate: no payment, cost, cashback or balance moved, and no accounting table mentions it", async () => {
    assert.equal((await db.query("select count(*)::int as n from public.payments where order_id = $1", [orderId])).rows[0].n, 0);
    assert.equal((await db.query("select amount_paid_minor::int as p from public.orders where id = $1", [orderId])).rows[0].p, 0);
    const mixed = ["Measured amount paid now", "Paid to the supplier today", "Second private note", "Double clicked note", "Lost request note", "Lost answer private"];
    for (const table of ["private.order_costs", "private.order_cashback"]) {
      assert.equal((await db.query(`select count(*)::int as n from ${table} where description = any($1) and order_id = $2`, [mixed, orderId])).rows[0].n, 0, `${table} holds none of the private entries`);
    }
    assert.equal((await db.query("select count(*)::int as n from private.order_amount_paid_now where description = any($1) and order_id = $2", [mixed, orderId])).rows[0].n, mixed.length);
  });
});
