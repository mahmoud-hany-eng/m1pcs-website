// PLAT-0031 IN A REAL BROWSER against the OFFICIAL Supabase local stack (a disposable stack only): a paid and an unpaid service, what the customer sees (no tracking), and a test
// account from creation to removal, seen on the ORDINARY customer screens (desktop and phone) with the emailed sign-in code switched on, as on DEV. Every name and amount is synthetic.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { after, before, describe, it } from "node:test";
import { loadPlaywright, startRealSite } from "./site.mjs";
import { makeApi, makeMail, PASSWORD, signUpConfirmed, totp, uniqueEmail } from "./stack.mjs";

const playwright = loadPlaywright();
const skip = !playwright ? "Playwright is not installed" : false;

describe("PLAT-0031 in a real browser: services and test customers", { skip, timeout: 1_800_000 }, () => {
  const sent = [];
  let capture, site, browser, api, mail, db, owner, customer, page, mine, order;
  const one = async (sql, p = []) => (await db.query(sql, p)).rows[0];
  const text = async (p, sel = "main") => (await p.locator(sel).first().innerText()).replace(/\s+/g, " ");
  const waitText = (p, needle) => p.waitForFunction((n) => document.body.textContent.includes(n), needle, { timeout: 30_000 });
  const signIn = async (p, email, password, next) => {
    await p.goto(`${site.base}/auth/sign-in?next=${encodeURIComponent(next)}`);
    await p.fill("#signin-email", email);
    await p.fill("#signin-password", password);
    await p.click("form:has(#signin-email) button[type=submit]");
  };
  const customerSignIn = async (p, email, password) => {
    await signIn(p, email, password, "/account");
    await p.waitForURL((u) => u.pathname === "/auth/verify", { timeout: 30_000 });
    await p.click('[data-testid="choose-email"]');
    await p.waitForSelector('input[name="code"]', { timeout: 30_000 });
    const message = sent.filter((m) => [].concat(m.to).includes(email)).at(-1);
    await p.fill('input[name="code"]', /\b(\d{6})\b/.exec(message.text)[1]);
    await p.locator('form:has(input[name="code"]) button[type=submit]').click();
    await p.waitForURL((u) => u.pathname === "/account", { timeout: 30_000 });
    await p.waitForSelector('[data-testid="my-customer-number"]', { timeout: 30_000 });
  };
  const newService = async (description, price, pay) => {
    await page.goto(`${site.base}/admin/orders/new?customer=${mine}`);
    await page.waitForLoadState("networkidle");
    await page.click('[data-testid="order-kind-service"]');
    await page.fill("#sv-desc", description);
    await page.fill("#sv-price", price);
    if (pay) {
      await page.check("#sv-received");
      await page.selectOption("#sv-method", "cash");
    }
    await page.click('[data-testid="service-order-form"] button[type=submit]');
    await page.waitForURL((u) => /\/admin\/orders\/[0-9a-f-]{36}$/.test(u.pathname), { timeout: 30_000 });
    await page.waitForSelector('[data-testid="order-summary"]', { timeout: 30_000 });
    return page.url().split("/").pop();
  };

  before(async () => {
    capture = createServer((req, res) => { let b = ""; req.on("data", (c) => (b += c)); req.on("end", () => { sent.push(JSON.parse(b)); res.writeHead(200, { "content-type": "application/json" }).end('{"id":"x"}'); }); });
    await new Promise((r) => capture.listen(0, "127.0.0.1", r));
    site = await startRealSite({ env: { CUSTOMER_SECOND_STEP: "on", RESEND_API_KEY: "test-key-not-real", AUTH_EMAIL_FROM: "Test <security@example.test>", RESEND_API_URL: `http://127.0.0.1:${capture.address().port}` } });
    await site.db.query("update private.auth_settings set value = 'true'::jsonb where key = 'customer.second_step_enforced'");
    db = site.db;
    api = makeApi(site.stack);
    mail = makeMail(site.stack);
    browser = await playwright.chromium.launch();
    owner = await signUpConfirmed({ api, mail, email: uniqueEmail("boss") });
    await db.query("insert into private.staff_members (user_id, role_code, display_name, is_active) values ($1,'owner','Owner (test)',true)", [owner.userId]);
    page = await (await browser.newContext({ viewport: { width: 1440, height: 900 } })).newPage();
    await signIn(page, owner.email, owner.password, "/admin");
    await page.waitForURL((u) => u.pathname === "/admin/mfa", { timeout: 30_000 });
    await page.click('button:has-text("Set up an authenticator app")');
    await page.waitForSelector("img[alt^='QR code']");
    await page.fill("#m-code", totp((await page.locator("code.select-all").first().innerText()).trim()));
    await page.click('button:has-text("Verify")');
    await page.waitForURL((u) => u.pathname === "/admin", { timeout: 30_000 });
    customer = await signUpConfirmed({ api, mail, email: uniqueEmail("cust") });
    mine = (await one("insert into public.customers (id, customer_code, full_name, source) select gen_random_uuid(), 'C-E2E-1', 'Synthetic Service Customer', 'website' returning id")).id;
    await db.query("insert into public.customer_accounts (user_id, customer_id, linked_via) values ($1, $2, 'claim_code')", [customer.userId, mine]);
  });
  after(async () => {
    await browser?.close();
    capture?.close();
    await site?.stop();
  });

  it("a paid service is completed in one step and shows no tracking", async () => {
    order = await newService("Synthetic PC assembly", "300", true);
    const body = await text(page);
    assert.match(body, /Completed/);
    assert.match(body, /This service is completed/);
    assert.doesNotMatch(body, /Package tracking|Order progress|Live tracking|Delivery|Fulfilment type/i);
    const row = await one("select status, order_type, amount_paid_minor::int as paid, (select count(*)::int from public.payments where order_id = o.id) as payments from public.orders o where id = $1", [order]);
    assert.deepEqual(row, { status: "delivered", order_type: "service", paid: 30000, payments: 1 });
  });

  it("an unpaid service is completed from the order page only after the confirmation", async () => {
    const id = await newService("Synthetic Windows activation", "100", false);
    await page.waitForSelector('[data-testid="complete-service-form"]');
    await page.selectOption("#cs-method", "card");
    await page.click('[data-testid="complete-service-form"] button[type=submit]');
    await waitText(page, "Tick the box to confirm");
    await page.check("#cs-received");
    await page.selectOption("#cs-method", "card");
    await page.click('[data-testid="complete-service-form"] button[type=submit]');
    await page.waitForSelector('[data-testid="service-state"]', { timeout: 30_000 }).catch(async (e) => {
      throw new Error(`${e.message.split("\n")[0]} | page: ${(await text(page)).slice(0, 900)}`);
    });
    assert.equal((await one("select count(*)::int as n from public.payments where order_id = $1", [id])).n, 1);
    await page.goto(`${site.base}/admin/orders`);
    await waitText(page, "Service");
  });

  it("the customer sees the service, its payment and completion, and no shipping", async () => {
    const p = await (await browser.newContext({ viewport: { width: 390, height: 844 } })).newPage();
    await customerSignIn(p, customer.email, customer.password);
    const ref = (await one("select order_ref from public.orders where id = $1", [order])).order_ref;
    await p.goto(`${site.base}/account/orders/${ref}`);
    await p.waitForSelector('[data-testid="service-note"]');
    const body = await text(p);
    assert.match(body, /Completed/);
    assert.match(body, /Synthetic PC assembly/);
    assert.doesNotMatch(body, /tracking|package|deliver|deposit is not/i);
    await p.context().close();
  });

  it("a test login uses the ordinary customer screens, desktop and phone, with its own sample data and nothing real touched", async () => {
    const real = async () => JSON.stringify((await db.query(`select (select jsonb_agg(jsonb_build_array(scope, last_value) order by scope) from private.reference_counters) as counters,
      (select count(*) from public.customers) c, (select count(*) from public.customer_accounts) a, (select count(*) from public.orders) o, (select count(*) from public.payments) p,
      (select count(*) from public.loyalty_ledger) l, (select count(*) from private.order_receipts) r`)).rows[0]);
    const before_ = await real();
    const email = uniqueEmail("tester");
    await page.goto(`${site.base}/admin/test-customers`);
    await page.fill("#ta-email", email);
    await page.fill("#ta-password", PASSWORD);
    await page.check("#ta-verify");
    await page.click('[data-testid="test-account-form"] button[type=submit]');
    await page.waitForSelector('[data-testid="test-account"]', { timeout: 30_000 });
    await page.click('[data-testid="load-sample-form"] button[type=submit]');
    await page.waitForSelector('[data-testid="sample-loaded"]', { timeout: 30_000 });
    assert.match(await text(page), /TEST-0001/);
    const yy = new Date().getFullYear() % 100;
    const number = `C${yy}90001`;
    const clean = async (p, where) => {
      const body = await text(p, "body");
      assert.doesNotMatch(body, /TEST-0001|TEST-S-|test account|test service/i, where);
      return body;
    };
    for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
      const context = await browser.newContext({ viewport });
      const p = await context.newPage();
      await customerSignIn(p, email, PASSWORD);
      const home = await clean(p, "dashboard");
      assert.equal(await p.locator('[data-testid="my-customer-number"]').innerText(), number);
      assert.match(home, new RegExp(`${yy}1901`));
      assert.match(home, /450/);
      await p.goto(`${site.base}/account/orders`);
      await p.locator(`text=${yy}1902`).locator("visible=true").first().waitFor();
      await clean(p, "orders");
      await p.goto(`${site.base}/account/orders/${yy}1901`);
      await p.waitForSelector('[data-testid="attachments-list"]');
      const tracked = await clean(p, "tracked order");
      assert.match(tracked, /Order tracking/);
      assert.match(tracked, /1234567890/);
      const pdf = await context.request.get(`${site.base}${await p.locator('[data-testid="attachment"] a').first().getAttribute("href")}`);
      assert.equal(pdf.status(), 200);
      assert.match((await pdf.body()).toString("latin1"), /^%PDF[\s\S]*No payment was made/);
      await p.goto(`${site.base}/account/orders/${yy}1902`);
      await p.waitForSelector('[data-testid="service-note"]');
      const service = await clean(p, "service");
      assert.match(service, /Completed/);
      assert.match(service, /Paid in full|QAR 300/);
      assert.doesNotMatch(service, /Order tracking|Package 1|1234567890/);
      for (const [path, needle] of [["loyalty", /450/], ["payments", /2,975/], ["profile", new RegExp(number)], ["claim", /claim code/i]]) {
        await p.goto(`${site.base}/account/${path}`);
        await p.waitForSelector("main h1");
        assert.match(await clean(p, path), needle, path);
      }
      assert.ok((await p.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)) <= 0, "no sideways scroll");
      if (process.env.M1_SHOTS) {
        await p.goto(`${site.base}/account`);
        await p.waitForSelector('[data-testid="my-customer-number"]');
        await p.screenshot({ path: `${process.env.M1_SHOTS}/test-login-${viewport.width}.png`, fullPage: false });
      }
      await context.close();
    }
    // profile edits stay with the test login; a real (synthetic) record's claim code is not accepted and the record stays unlinked
    const context = await browser.newContext();
    const p = await context.newPage();
    await customerSignIn(p, email, PASSWORD);
    await p.goto(`${site.base}/account/profile`);
    await p.fill('input[name="full_name"]', "Jordan Example");
    await p.locator('form:has(input[name="full_name"]) button[type=submit]').click();
    await waitText(p, "Your details have been saved");
    assert.equal((await db.query("select profile ->> 'full_name' as n from private.test_accounts")).rows[0].n, "Jordan Example");
    await p.goto(`${site.base}/account/claim`);
    await p.locator('input[name="code"]').fill("ABCDE-ABCDE-ABCDE-ABCDE");
    await p.locator('form:has(input[name="code"]) button[type=submit]').click();
    await p.waitForSelector('[role="alert"]', { timeout: 20_000 });
    await context.close();
    assert.equal(await real(), before_, "no counter, customer, order, payment, receipt or points row changed");
    await page.goto(`${site.base}/admin/test-customers`);
    await page.locator('[data-testid="test-account-delete"] input[name="sure"]').check();
    await page.click('[data-testid="test-account-delete"] button[type=submit]');
    await waitText(page, "There are no test accounts");
  });
});
