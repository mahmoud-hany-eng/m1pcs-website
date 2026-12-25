// PLAT-0031 IN A REAL BROWSER against the OFFICIAL Supabase local stack (a disposable stack only): a paid and an unpaid service, what the customer sees (no tracking), and a test
// account from creation to removal. Every name and amount is synthetic.
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { loadPlaywright, startRealSite } from "./site.mjs";
import { makeApi, makeMail, PASSWORD, signUpConfirmed, totp, uniqueEmail } from "./stack.mjs";

const playwright = loadPlaywright();
const skip = !playwright ? "Playwright is not installed" : false;

describe("PLAT-0031 in a real browser: services and test customers", { skip, timeout: 1_800_000 }, () => {
  let site, browser, api, mail, db, owner, customer, page, mine, order;
  const one = async (sql, p = []) => (await db.query(sql, p)).rows[0];
  const text = async (p, sel = "main") => (await p.locator(sel).first().innerText()).replace(/\s+/g, " ");
  const waitText = (p, needle) => p.waitForFunction((n) => document.body.textContent.includes(n), needle, { timeout: 30_000 });
  const signIn = async (p, email, password, next) => {
    await p.goto(`${site.base}/auth/sign-in?next=${encodeURIComponent(next)}`);
    await p.fill("#signin-email", email);
    await p.fill("#signin-password", password);
    await p.click("form:has(#signin-email) button[type=submit]");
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
    site = await startRealSite({ env: { CUSTOMER_SECOND_STEP: "" } });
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
    await signIn(p, customer.email, customer.password, "/account");
    await p.waitForURL((u) => u.pathname === "/account", { timeout: 30_000 });
    const ref = (await one("select order_ref from public.orders where id = $1", [order])).order_ref;
    await p.goto(`${site.base}/account/orders/${ref}`);
    await p.waitForSelector('[data-testid="service-note"]');
    const body = await text(p);
    assert.match(body, /Completed/);
    assert.match(body, /Synthetic PC assembly/);
    assert.doesNotMatch(body, /tracking|package|deliver|deposit is not/i);
    await p.context().close();
  });

  it("a test account is created, signs in, sees its test service, uses no customer number and is removed", async () => {
    const counter = async () => JSON.stringify((await db.query("select scope, last_value from private.reference_counters where kind = 'C' order by scope")).rows);
    const before_ = await counter();
    const email = uniqueEmail("tester");
    await page.goto(`${site.base}/admin/test-customers`);
    await page.fill("#ta-email", email);
    await page.fill("#ta-password", PASSWORD);
    await page.check("#ta-verify");
    await page.click('[data-testid="test-account-form"] button[type=submit]');
    await page.waitForSelector('[data-testid="test-account"]', { timeout: 30_000 }).catch(async (e) => {
      throw new Error(`${e.message.split("\n")[0]} | page: ${(await text(page)).slice(0, 900)}`);
    });
    assert.match(await text(page), /TEST-0001/);
    assert.doesNotMatch(await page.content(), new RegExp(PASSWORD), "the password is not shown again");
    await page.click('[data-testid="test-account"] summary');
    const form = page.locator('[data-testid="test-service-form"]');
    await form.locator('input[name="description"]').fill("Synthetic test assembly");
    await form.locator('input[name="price"]').fill("50");
    await form.locator('input[name="received"]').check();
    await form.locator("button[type=submit]").click();
    await waitText(page, "TEST-S-0001");
    const p = await (await browser.newContext({ viewport: { width: 390, height: 844 } })).newPage();
    await signIn(p, email, PASSWORD, "/account");
    await p.waitForSelector('[data-testid="test-account-code"]', { timeout: 30_000 });
    const body = await text(p);
    assert.match(body, /Synthetic test assembly/);
    assert.match(body, /Paid · Completed/);
    assert.equal(await counter(), before_, "no customer number was used");
    await p.context().close();
    await page.goto(`${site.base}/admin/test-customers`);
    await page.locator('[data-testid="test-account-delete"] input[name="sure"]').check();
    await page.click('[data-testid="test-account-delete"] button[type=submit]');
    await waitText(page, "There are no test accounts");
    assert.equal((await one("select count(*)::int as n from auth.users where lower(email) = lower($1)", [email])).n, 0);
  });
});
