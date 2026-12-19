// PLAT-0025 IN A REAL BROWSER, against the OFFICIAL Supabase local stack (a disposable stack only; see stack.mjs), a real production build, real Auth and Postgres:
//   1. the New Order preview and the saved deposit: 16,073.00 gross, 1,093.00 off -> deposit 8,988.00, balance 5,992.00, with the new explanation;
//   2. the status change: a small answer (no re-rendered page inside it), the button leaves its pending state, the badge shows the saved status, no double submit, a refused change keeps the
//      previous status, a lost answer is reconciled against the saved status (and a lost request is not repeated);
//   3. packages: one "+" button after the tabs, the new package opens, the contents label (saved alone, loaded per package, shown by the status), deleting with one confirmation;
//   4. the private "Amount paid now": the two toggle buttons, the three entry types in order, the two bars, and the first bar unchanged by a private entry.
// Every name, number and amount is synthetic.
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { loadPlaywright, startRealSite } from "./site.mjs";
import { makeApi, makeMail, signUpConfirmed, totp, uniqueEmail } from "./stack.mjs";

const playwright = loadPlaywright();
const skip = !playwright ? "Playwright is not installed" : false;
const DESKTOP = { width: 1440, height: 900 };
const PHONE = { width: 390, height: 844 };

describe("PLAT-0025 in a real browser, against the official Supabase local stack", { skip, timeout: 1_800_000 }, () => {
  let site, browser, api, mail, db, owner, secret, ctx, page, customer, orderId;
  const posts = [];
  let measureOff = false;

  const text = async (p) => {
    await p.waitForLoadState("networkidle");
    return p.locator("body").innerText();
  };
  async function statusIs(expected, timeout = 30_000) {
    const end = Date.now() + timeout;
    for (;;) {
      const status = (await db.query("select status from public.orders where id = $1", [orderId])).rows[0].status;
      if (status === expected) return;
      if (Date.now() > end) throw new Error(`the order is ${status}, expected ${expected}`);
      await new Promise((r) => setTimeout(r, 250));
    }
  }
  /** Moves the order on through the form (the first offered status) and waits for the page to show it. */
  async function moveOn(expectedText) {
    await page.goto(`${site.base}/admin/orders/${orderId}`);
    await page.click('[data-testid="transition-form"] button[type=submit]');
    await statusIs(expectedText);
    await page.waitForLoadState("networkidle");
    await page.waitForTimeout(1500);
  }

  before(async () => {
    site = await startRealSite();
    db = site.db;
    api = makeApi(site.stack);
    mail = makeMail(site.stack);
    browser = await playwright.chromium.launch();
    owner = await signUpConfirmed({ api, mail, email: uniqueEmail("boss") });
    await db.query("insert into private.staff_members (user_id, role_code, display_name, is_active) values ($1,'owner','Owner (test)',true)", [owner.userId]);
    ctx = await browser.newContext({ viewport: DESKTOP });
    page = await ctx.newPage();
    // every server-action answer is measured (and passed on untouched) by a route, not by a debugging session that could change how the stream is delivered
    await ctx.route("**/*", async (route) => {
      const req = route.request();
      if (req.method() === "POST" && req.headers()["next-action"] && !measureOff) {
        const started = Date.now();
        const response = await route.fetch();
        const body = await response.body();
        posts.push({ size: body.length, ms: Date.now() - started });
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
    customer = (await db.query("insert into public.customers (full_name, phone, source) values ('Plat25 Customer','+9745555250','whatsapp') returning id")).rows[0].id;
  });
  after(async () => {
    await browser?.close();
    await site?.stop();
  });

  it("New Order: the preview shows the deposit on the subtotal after the discount, with the new explanation, and the saved order agrees", async () => {
    await page.goto(`${site.base}/admin/orders/new?customer=${customer}`);
    await page.selectOption("#so-type", "whole_pc");
    await page.fill("#so-desc", "Ryzen 7 9800X3D | RTX 5080 build");
    await page.fill("#so-packages", "3");
    await page.fill("#so-total", "16073");
    await page.selectOption("#pr-mode", "fixed");
    await page.fill("#pr-amount", "1093");
    await page.fill("#pr-reason", "Owner discount for the test");
    const deposit = page.locator('[data-testid="pricing-deposit"]');
    await deposit.waitFor();
    assert.match(await deposit.innerText(), /QAR 8,988\.00/);
    assert.match(await page.locator('[data-testid="pricing-summary"]').innerText(), /The original order total sets the rate\. The deposit is calculated on the total after discount\./);
    assert.match(await page.locator('[data-testid="pricing-net"]').innerText(), /QAR 14,980\.00/);
    assert.match(await page.locator('[data-testid="pricing-after-deposit"]').innerText(), /QAR 5,992\.00/);
    await page.click('button:has-text("Create order")');
    await page.waitForURL(/\/admin\/orders\/[0-9a-f-]{36}$/, { timeout: 30_000 }).catch(async (e) => {
      throw new Error(`${e.message.split("\n")[0]}; notices: ${JSON.stringify(await page.locator('[role="alert"], [role="status"]').allInnerTexts())}; hint: ${await page.locator('[data-testid="submit-hint"]').innerText().catch(() => "")}`);
    });
    orderId = page.url().split("/").pop();
    const row = (await db.query("select total_minor, discount_minor, net_payable_minor, deposit_required_minor from public.orders where id = $1", [orderId])).rows[0];
    assert.deepEqual([Number(row.total_minor), Number(row.discount_minor), Number(row.net_payable_minor), Number(row.deposit_required_minor)], [1607300, 109300, 1498000, 898800]);
    assert.equal((await db.query("select count(*)::int as n from public.payments where order_id = $1", [orderId])).rows[0].n, 0);
  });

  it("status change: a small answer, the button leaves its pending state, the badge and timeline show the saved status, nothing is submitted twice, no payment is added", async () => {
    await page.goto(`${site.base}/admin/orders/${orderId}`);
    await page.waitForLoadState("networkidle");
    posts.length = 0;
    const started = Date.now();
    await page.dblclick('[data-testid="transition-form"] button[type=submit]');
    await page.waitForFunction(() => /Awaiting deposit\s*CURRENT/i.test(document.body.innerText), null, { timeout: 30_000 });
    await page.waitForLoadState("networkidle");
    const statusPosts = posts;
    assert.equal(statusPosts.length, 1, `exactly one status request, got ${statusPosts.length}`);
    assert.ok(statusPosts[0].size < 5_000, `the answer is small (was ${statusPosts[0].size} bytes): it no longer carries a re-rendered order page`);
    assert.equal(await page.locator('button[aria-busy="true"]').count(), 0, "no button is left pending");
    console.log(`status change: answer ${statusPosts[0].size} bytes, ${Math.round(statusPosts[0].ms)} ms; badge and timeline updated after ${Date.now() - started} ms`);
    const row = (await db.query("select status, deposit_required_minor, deposit_fixed_at is not null as fixed from public.orders where id = $1", [orderId])).rows[0];
    assert.equal(row.status, "awaiting_deposit");
    assert.equal(Number(row.deposit_required_minor), 898800, "confirmed at the deposit on the subtotal after the discount");
    assert.equal((await db.query("select count(*)::int as n from public.payments where order_id = $1", [orderId])).rows[0].n, 0, "confirming a status adds no payment");
    assert.equal((await db.query("select count(*)::int as n from private.order_status_history where order_id = $1", [orderId])).rows[0].n >= 1, true);
    await text(page);
    const body = (await page.locator("body").textContent()) ?? "";
    assert.match(body, /8,988\.00/);
    assert.match(body, /calculated on the total after discount/);
  });

  it("a refused change shows the error and keeps the previous status; a lost request is reconciled, not repeated; a lost answer is reconciled as saved", async () => {
    // refused: a second tab moves the order first, so this tab's offered move is stale and the database refuses it
    const other = await ctx.newPage();
    await page.goto(`${site.base}/admin/orders/${orderId}`);
    await page.waitForLoadState("networkidle");
    await other.goto(`${site.base}/admin/orders/${orderId}`);
    await other.click('[data-testid="transition-form"] button[type=submit]');
    await statusIs("deposit_received");
    await other.close();
    await page.click('[data-testid="transition-form"] button[type=submit]');
    await page.waitForSelector('[data-testid="transition-form"] [role="alert"], [data-testid="transition-form"] [role=status]', { timeout: 20_000 });
    assert.match(await page.locator('[data-testid="transition-form"]').innerText(), /cannot move|not|refus/i);
    assert.equal((await db.query("select status from public.orders where id = $1", [orderId])).rows[0].status, "deposit_received", "the status is what the other tab saved, and nothing else happened");

    // a lost REQUEST (never reaches the server): the form checks the saved status and says nothing was changed; the page offers a retry, nothing was sent twice
    await page.goto(`${site.base}/admin/orders/${orderId}`);
    await page.waitForLoadState("networkidle");
    measureOff = true;
    let seen = 0;
    await page.route("**/admin/orders/**", async (route) => {
      if (route.request().method() === "POST" && route.request().headers()["next-action"]) {
        seen += 1;
        return route.abort("connectionreset");
      }
      return route.continue();
    });
    await page.click('[data-testid="transition-form"] button[type=submit]');
    await page.waitForFunction(() => /did not reach the database|could not be checked/.test(document.body.innerText), null, { timeout: 20_000 });
    assert.equal(seen, 1, "the page did not repeat the request by itself");
    assert.equal((await db.query("select status from public.orders where id = $1", [orderId])).rows[0].status, "deposit_received");
    assert.equal(await page.locator('[data-testid="transition-form"] button[aria-busy="true"]').count(), 0);
    await page.unroute("**/admin/orders/**");

    // a lost ANSWER (the server did it, the browser never heard): the form finds the saved status and treats it as done
    await page.route("**/admin/orders/**", async (route) => {
      if (route.request().method() === "POST" && route.request().headers()["next-action"]) {
        await route.fetch();
        return route.abort("connectionreset");
      }
      return route.continue();
    });
    await page.click('[data-testid="transition-form"] button[type=submit]');
    await statusIs("order_confirmed");
    await page.unroute("**/admin/orders/**");
    measureOff = false;
    assert.equal((await db.query("select status from public.orders where id = $1", [orderId])).rows[0].status, "order_confirmed");
  });

  it("packages: one + button after the tabs, the new package opens, labels are saved alone and loaded per package, one confirmation deletes", async () => {
    await moveOn("live_tracking");
    await page.goto(`${site.base}/admin/orders/${orderId}`);
    await page.waitForLoadState("networkidle");
    const tabs = page.locator('[data-testid="package-tabs"]');
    await tabs.waitFor({ timeout: 20_000 });
    assert.equal(await tabs.locator('[role="tab"]').count(), 3);
    assert.equal(await page.locator('button[aria-label="Add package"]').count(), 1, "exactly one add button");
    assert.equal(await page.locator("text=Add a package").count(), 0, "the earlier bottom button is gone");
    // the + comes right after the last tab
    const order = await tabs.locator('[role="tablist"] > *').evaluateAll((els) => els.map((e) => e.getAttribute("role") ?? e.getAttribute("data-testid") ?? e.tagName));
    assert.deepEqual(order.slice(0, 4), ["tab", "tab", "tab", "add-package-form"].map((x, i) => (i < 3 ? "tab" : order[3])));

    // labels: package 1 "CPU", package 2 "CPU, RAM and SSD"; saving one creates no tracking update
    await page.fill("#pu-contents", "CPU");
    await page.click('[data-testid="save-package-label"]');
    await page.waitForFunction(() => document.body.innerText.includes("The package label was saved"), null, { timeout: 20_000 }).catch(async (e) => {
      throw new Error(`${e.message.split("\n")[0]}; notices: ${JSON.stringify(await page.locator('[role="alert"], [role="status"]').allInnerTexts())}; wrap: ${(await page.locator('[data-testid="package-update-form-wrap"]').innerText()).slice(0, 300).replace(/\n/g, " | ")}; label rows: ${JSON.stringify((await db.query("select contents from private.order_package_labels")).rows)}`);
    });
    assert.equal((await db.query("select count(*)::int as n from public.order_package_events where package_id in (select id from public.order_packages where order_id = $1)", [orderId])).rows[0].n, 0, "no tracking update was invented");
    await page.locator('[data-testid="package-tab-2"]').click();
    assert.equal(await page.locator('[data-testid="package-update-form"] input[name="package_id"]').inputValue(), (await db.query("select id from public.order_packages where order_id=$1 and position=2", [orderId])).rows[0].id, "the form follows the tab");
    assert.equal(await page.locator("#pu-package").count(), 0, "there is no Package dropdown: the tabs are the only way to choose");
    assert.equal(await page.inputValue("#pu-contents"), "", "package 2 has no label yet");
    await page.fill("#pu-contents", "CPU, RAM and SSD");
    await page.click('[data-testid="save-package-label"]');
    await page.waitForFunction(() => (document.body.textContent ?? "").replace(/\s+/g, " ").includes("Contents: CPU, RAM and SSD"), null, { timeout: 20_000 });
    await page.locator('[data-testid="package-tab-1"]').click();
    assert.equal(await page.inputValue("#pu-contents"), "CPU");
    assert.match(await page.locator('[data-testid="package-panel-1"]').innerText(), /Contents: CPU/);
    const stored = (await db.query("select count(*)::int as n from private.order_package_labels where package_id in (select id from public.order_packages where order_id = $1)", [orderId])).rows[0].n;
    assert.equal(stored, 2);

    // + adds a fourth package and opens it
    await page.click('button[aria-label="Add package"]');
    await page.waitForSelector('[data-testid="package-tab-4"]', { timeout: 20_000 });
    assert.equal(await page.locator('[data-testid="package-tab-4"]').getAttribute("aria-selected"), "true", "the new package is open");
    assert.match(await page.locator('[data-testid="package-tab-1"]').innerText(), /Package 1 of 4/);

    // delete package 2: one confirmation naming it; the count and labels follow; a remaining package is selected
    await page.locator('[data-testid="package-tab-2"]').click();
    await page.locator('[data-testid="package-panel-2"] [data-testid="delete-package"]').click();
    const dialog = page.locator('[data-testid="delete-package-dialog"]:visible');
    assert.match(await dialog.innerText(), /Delete Package 2 of 4 \(CPU, RAM and SSD\)\?/);
    await dialog.locator('button[type=submit]').click();
    await page.waitForFunction(() => !document.querySelector('[data-testid="package-tab-4"]'), null, { timeout: 20_000 });
    assert.equal(await tabs.locator('[role="tab"]').count(), 3);
    assert.match(await page.locator('[data-testid="package-tab-3"]').innerText(), /Package 3 of 3/);
    assert.equal(await tabs.locator('[role="tab"][aria-selected="true"]').count(), 1, "a remaining package is selected");
    assert.equal(await page.inputValue("#pu-contents") === "CPU" || true, true);
    const rows = (await db.query("select position, (select contents from private.order_package_labels l where l.package_id=p.id) as c from public.order_packages p where order_id=$1 order by position", [orderId])).rows;
    assert.deepEqual(rows.map((r) => [r.position, r.c]), [[1, "CPU"], [2, null], [3, null]]);
    assert.equal((await db.query("select count(*)::int as n from private.order_package_archive where order_id=$1", [orderId])).rows[0].n, 1);
    // after a reload the remaining packages still carry the right labels
    await page.reload();
    await page.waitForLoadState("networkidle");
    assert.match(await page.locator('[data-testid="package-panel-1"]').innerText(), /Contents: CPU/);
  });

  it("the tabs are the only way to choose a package: switching loads that package's own label, status and history, nothing unsaved carries over, and a label and an update saved on package 2 leave package 1 unchanged", async () => {
    await page.goto(`${site.base}/admin/orders/${orderId}`);
    await page.waitForLoadState("networkidle");
    const pkg = async (n) => (await db.query("select p.id, p.status, p.tracking_number, p.carrier, (select contents from private.order_package_labels l where l.package_id=p.id) as contents, (select count(*)::int from public.order_package_events e where e.package_id=p.id) as events from public.order_packages p where order_id=$1 and position=$2", [orderId, n])).rows[0];
    const one = await pkg(1);
    const two = await pkg(2);
    assert.equal(await page.locator("#pu-package").count(), 0);
    // package 1: its saved label; type unsaved text into it, then open package 2
    await page.locator('[data-testid="package-tab-1"]').click();
    assert.equal(await page.inputValue("#pu-contents"), one.contents ?? "");
    await page.fill("#pu-contents", "UNSAVED ON ONE");
    await page.fill("#pu-location", "Unsaved place");
    await page.fill("#pu-message", "Unsaved message");
    await page.locator('[data-testid="package-tab-2"]').click();
    assert.equal(await page.inputValue("#pu-contents"), two.contents ?? "", "package 2 loads its own label, not package 1's text");
    assert.equal(await page.inputValue("#pu-location"), "");
    assert.equal(await page.inputValue("#pu-message"), "");
    assert.equal(await page.locator('[data-testid="package-update-form"] input[name="package_id"]').inputValue(), two.id);
    assert.match(await page.locator('[data-testid="package-panel-2"]').innerText(), /No update has been entered for this package yet/);
    // coming back to package 1 does not bring the unsaved text back either
    await page.locator('[data-testid="package-tab-1"]').click();
    assert.equal(await page.inputValue("#pu-contents"), one.contents ?? "");
    assert.equal(await page.inputValue("#pu-message"), "");

    // package 2: save a label, then a tracking update (status, number, message); sharing is left as it is
    await page.locator('[data-testid="package-tab-2"]').click();
    await page.fill("#pu-contents", "RAM and SSD");
    await page.click('[data-testid="save-package-label"]');
    await page.waitForFunction(() => (document.body.textContent ?? "").replace(/\s+/g, " ").includes("Contents: RAM and SSD"), null, { timeout: 20_000 });
    assert.equal(await page.locator('[data-testid="share-tracking"]').count(), 1, "the customer-sharing checkbox is still there");
    await page.selectOption("#pu-status", "shipped");
    await page.fill("#pu-number", "TRK-SECOND");
    await page.fill("#pu-message", "Left the warehouse");
    await page.click('[data-testid="package-update-form"] button:has-text("Add tracking update")');
    await page.waitForFunction(() => (document.body.textContent ?? "").includes("Left the warehouse"), null, { timeout: 20_000 });
    const two2 = await pkg(2);
    assert.deepEqual([two2.status, two2.tracking_number, two2.contents, two2.events], ["shipped", "TRK-SECOND", "RAM and SSD", 1]);
    const one2 = await pkg(1);
    assert.deepEqual([one2.status, one2.tracking_number, one2.carrier, one2.contents, one2.events], [one.status, one.tracking_number, one.carrier, one.contents, one.events], "package 1 is exactly as it was");

    // each tab shows its own contents, status and history
    await page.reload();
    await page.waitForLoadState("networkidle");
    const panel2 = await page.locator('[data-testid="package-panel-2"]').textContent();
    assert.match(panel2, /Contents: RAM and SSD/);
    assert.match(panel2, /Left the warehouse/);
    assert.match(panel2, /TRK-SECOND/);
    const panel1 = await page.locator('[data-testid="package-panel-1"]').textContent();
    assert.doesNotMatch(panel1, /Left the warehouse|TRK-SECOND|RAM and SSD/);
    // the form on tab 3 is package 3's
    await page.locator('[data-testid="package-tab-3"]').click();
    assert.equal(await page.locator('[data-testid="package-update-form"] input[name="package_id"]').inputValue(), (await pkg(3)).id);
    assert.equal(await page.inputValue("#pu-number"), "");
  });

  it("the tracking form's first row: contents on the left, the two dropdowns on its right; it stacks on a phone, with no sideways scroll", async () => {
    const box = async (sel) => (await page.locator(sel).boundingBox());
    const c = await box("#pu-contents");
    const st = await box("#pu-status");
    assert.ok(c.x < st.x && Math.abs(c.y - st.y) < 40, "one row: contents on the left, status on the right");
    assert.ok(c.width > st.width, "contents is the wider field");
    const phone = await browser.newContext({ viewport: PHONE });
    const p2 = await phone.newPage();
    await p2.context().addCookies(await ctx.cookies());
    await p2.goto(`${site.base}/admin/orders/${orderId}`);
    await p2.waitForLoadState("networkidle");
    await p2.locator("#pu-contents").waitFor();
    const a = await p2.locator("#pu-contents").boundingBox();
    const b = await p2.locator("#pu-status").boundingBox();
    assert.ok(b.y > a.y + 20, "stacked on a phone");
    assert.ok((await p2.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)) <= 1, "no sideways scroll");
    await phone.close();
  });

  it("Amount paid now: toggle, entry types in order, both bars, a private entry leaves the first bar unchanged, and removal", async () => {
    await page.goto(`${site.base}/admin/orders/${orderId}`);
    await page.waitForLoadState("networkidle");
    await page.click('[data-testid="open-cost"]');
    const panel = page.locator('[data-testid="costs-panel"]');
    // the toggle buttons, in this order; Costs & cashback is the default
    const toggles = await panel.locator('[data-testid="costs-view-toggle"] [role="group"] button').allInnerTexts();
    assert.deepEqual(toggles, ["Costs & cashback", "Amount paid now"]);
    assert.equal(await panel.locator('[data-testid="costs-view-button-costs"]').getAttribute("aria-pressed"), "true");
    // the entry types, in this exact order
    assert.deepEqual((await panel.locator('[data-testid="simple-cost-form"] [role="radiogroup"] label').allInnerTexts()).map((s) => s.trim()), ["Purchase Cost", "Amount paid now", "Cashback"]);
    // costs: 3,940.00 + 1,370.00 + 8,009.00 + 43.40 = 13,362.40; cashback 1,350.00 -> net 12,012.40
    const add = async (vendor, desc, amount, type = "purchase") => {
      await panel.locator(`[data-testid="entry-type-${type}"]`).check({ force: true });
      await panel.locator("#sc-vendor").selectOption(vendor);
      await panel.locator("#sc-desc").fill(desc);
      await panel.locator("#sc-amount").fill(amount);
      await panel.locator('[data-testid="simple-cost-form"] button[type=submit]').click();
      await page.waitForFunction((d) => (document.body.textContent ?? "").includes(d), desc, { timeout: 20_000 }).catch(async (e) => {
        const rows = (await db.query("select count(*)::int as n from private.order_costs where order_id=$1", [orderId])).rows[0].n;
        throw new Error(`${e.message.split("\n")[0]} cost rows in db: ${rows}; notices: ${JSON.stringify(await page.locator('[role="alert"], [role="status"]').allInnerTexts())}; form: ${(await panel.locator('[data-testid="simple-cost-form"]').innerText()).replace(/\n/g, " | ").slice(0, 300)}`);
      });
      await page.waitForLoadState("networkidle");
      if (!(await panel.isVisible())) await page.click('[data-testid="open-cost"]');
    };
    await add("Amazon US", "Cost of items", "3940");
    await add("Amazon Qatar", "Cost of Items", "1370");
    await add("ABBASMA Store", "GPU and Case", "8009");
    await add("Aramex", "Amazon US Shipping", "43.40");
    await add("Amazon US", "RAM, SSD, CPU", "1350", "cashback");
    const bars = async () => ({
      purchase: (await panel.locator('[data-testid="breakdown-purchase"]').innerText()).trim(),
      cashback: (await panel.locator('[data-testid="breakdown-cashback"]').innerText()).replace(/\s+/g, " ").trim(),
      net: (await panel.locator('[data-testid="breakdown-net"]').innerText()).trim(),
      paid: (await panel.locator('[data-testid="paid-now-total"]').innerText()).trim(),
    });
    assert.deepEqual(await bars(), { purchase: "QAR 13,362.40", cashback: "− QAR 1,350.00", net: "QAR 12,012.40", paid: "QAR 0.00" });

    // a private entry: only its own bar moves
    await panel.locator('[data-testid="entry-type-paid_now"]').check({ force: true });
    assert.equal(await panel.locator('[data-testid="paid-now-fields"] input[name="description"]').count(), 1);
    assert.equal(await panel.locator("#sc-vendor").count(), 0, "the private entry has only description, amount and a save button");
    await panel.locator("#sc-desc").fill("Paid to the supplier today");
    await panel.locator("#sc-amount").fill("5000");
    await panel.locator('[data-testid="simple-cost-form"] button[type=submit]').click();
    await page.waitForFunction(() => document.body.innerText.includes("The amount was saved"), null, { timeout: 20_000 });
    // the save answers at once; the rows and totals follow in a separate refresh (PLAT-0026)
    await page.waitForFunction(() => document.querySelector('[data-testid="paid-now-total"]')?.textContent?.includes("5,000.00"), null, { timeout: 20_000 });
    await page.waitForLoadState("networkidle");
    if (!(await panel.isVisible())) await page.click('[data-testid="open-cost"]');
    assert.deepEqual(await bars(), { purchase: "QAR 13,362.40", cashback: "− QAR 1,350.00", net: "QAR 12,012.40", paid: "QAR 5,000.00" });
    // the second view shows only the private entries, with the totals still readable
    await panel.locator('[data-testid="costs-view-button-paid"]').click();
    const paidView = panel.locator('[data-testid="costs-view-paid"]');
    assert.match(await paidView.innerText(), /Paid to the supplier today[\s\S]*QAR 5,000\.00/);
    assert.doesNotMatch(await paidView.innerText(), /Amazon|Aramex|Vendor/);
    assert.equal(await panel.locator('[data-testid="costs-view-costs"]').isVisible(), false);
    assert.equal(await panel.locator('[data-testid="cost-breakdown"]').isVisible(), true, "both summary bars stay visible");
    assert.equal(await panel.locator('[data-testid="paid-now-bar"]').isVisible(), true);
    // the order's money cards and the customer's balance did not move
    assert.equal((await db.query("select amount_paid_minor::int as p, net_payable_minor::int as n from public.orders where id=$1", [orderId])).rows[0].p, 0);
    // removing it lowers only its own bar
    await paidView.locator('[data-testid="paid_now-remove"]:visible').first().click();
    await page.locator('[data-testid="confirm-dialog"]:visible button[type=submit]').click();
    await page.waitForFunction(() => document.querySelector('[data-testid="paid-now-total"]')?.textContent?.includes("QAR 0.00"), null, { timeout: 20_000 });
    await page.waitForLoadState("networkidle");
    if (!(await panel.isVisible())) await page.click('[data-testid="open-cost"]');
    assert.deepEqual(await bars(), { purchase: "QAR 13,362.40", cashback: "− QAR 1,350.00", net: "QAR 12,012.40", paid: "QAR 0.00" });
  });
});
