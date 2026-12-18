// PLAT-0023 IN A REAL BROWSER, against the OFFICIAL Supabase local stack (a disposable stack only; see stack.mjs): a real production build, the real Auth service and Postgres, real authenticator codes, real sessions.
//   * the deletion dialog answers promptly (measured), a lost or stalled answer is reconciled against the database and is NEVER repeated by the page;
//   * a customer with a website login: two labelled choices (record only / record and login), the login is gone from the authentication service and the email can register again, protected logins are kept;
//   * website logins that no customer uses: owner-only management with a re-check at execution time;
//   * a trusted-browser owner is asked to verify the authenticator before deleting and the dialog comes back with a fresh preview (nothing is deleted by coming back);
//   * first-time signup: straight to the authenticator setup (same browser), and the two-device handoff (phone confirms, computer continues by itself), with its refusals.
// Every address, name and number is synthetic.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { after, before, describe, it } from "node:test";
import { loadPlaywright, startRealSite } from "./site.mjs";
import { makeApi, makeMail, PASSWORD, readStack, signUpConfirmed, totp, uniqueEmail } from "./stack.mjs";

const playwright = loadPlaywright();
const stack = readStack();
const skip = !stack ? "the official Supabase local stack is not running" : !playwright ? "Playwright is not installed" : false;
const DESKTOP = { width: 1440, height: 900 };
const PHONE = { width: 390, height: 844 };

describe("PLAT-0023 in a real browser, against the official Supabase local stack", { skip, timeout: 1_800_000 }, () => {
  let site, browser, api, mail, db, capture;
  const sent = [];
  let counter = 0;

  const text = async (page) => {
    await page.waitForLoadState("networkidle");
    await page.locator('[aria-busy="true"]').waitFor({ state: "detached", timeout: 20_000 }).catch(() => {});
    return page.locator("body").innerText();
  };
  const newPage = async (viewport = DESKTOP) => {
    const context = await browser.newContext({ viewport });
    return { context, page: await context.newPage() };
  };
  /** A fresh code is needed for each verification: one is accepted once per 30-second step. */
  async function freshCode(secret, avoid = null) {
    for (let i = 0; i < 70; i += 1) {
      const code = totp(secret);
      if (code !== avoid) return code;
      await new Promise((r) => setTimeout(r, 1000));
    }
    throw new Error("no fresh code");
  }
  async function newOwner(label) {
    const user = await signUpConfirmed({ api, mail, email: uniqueEmail(label) });
    await db.query("insert into private.staff_members (user_id, role_code, display_name, is_active) values ($1,'owner',$2,true)", [user.userId, `${label} (test)`]);
    return { ...user, secret: null, lastCode: null };
  }
  /** Signs the owner in, sets up (first time) or enters a real authenticator code, optionally trusting the browser; ends on the dashboard. */
  async function staffSession(owner, { trust = false, viewport = DESKTOP } = {}) {
    const { context, page } = await newPage(viewport);
    await page.goto(`${site.base}/auth/sign-in?next=${encodeURIComponent("/admin")}`);
    await page.fill("#signin-email", owner.email);
    await page.fill("#signin-password", owner.password);
    await page.click("form:has(#signin-email) button[type=submit]");
    await page.waitForURL((u) => u.pathname === "/admin/mfa", { timeout: 30_000 });
    if (!owner.secret) {
      await page.click('button:has-text("Set up an authenticator app")');
      await page.waitForSelector("img[alt^='QR code']", { timeout: 20_000 });
      owner.secret = (await page.locator("code.select-all").first().innerText()).trim();
    }
    if (trust) await page.check("#m-trust");
    const code = await freshCode(owner.secret, owner.lastCode);
    owner.lastCode = code;
    await page.fill("#m-code", code);
    await page.click('button:has-text("Verify")');
    await page.waitForURL((u) => u.pathname === "/admin", { timeout: 30_000 });
    return { context, page };
  }
  /** A synthetic customer (looks like test data), optionally with a linked, real website login. */
  async function makeCustomer({ withLogin = false, label = "del" } = {}) {
    const name = `Plat23 ${label} ${Date.now().toString(36)}${counter++}`;
    const phone = `+9745555${String(1000 + (counter % 9000))}`;
    const email = uniqueEmail(`c${label}`);
    const row = (await db.query("insert into public.customers (full_name, phone, email, source) values ($1,$2,$3,'whatsapp') returning id, customer_code", [name, phone, email])).rows[0];
    let user = null;
    if (withLogin) {
      user = await signUpConfirmed({ api, mail, email: uniqueEmail(`login${label}`) });
      await db.query("insert into public.customer_accounts (user_id, customer_id, linked_via) values ($1,$2,'admin')", [user.userId, row.id]);
    }
    return { id: row.id, code: row.customer_code, name, user };
  }
  const exists = async (table, id) => Number((await db.query(`select count(*) from ${table} where id = $1`, [id])).rows[0].count) === 1;
  const userExists = async (id) => Number((await db.query("select count(*) from auth.users where id = $1", [id])).rows[0].count) === 1;
  async function openDelete(page, customer) {
    // closing the previous dialog may have started a reload of the page (a stale list is loaded again): a navigation that races with it is retried once
    const url = `${site.base}/admin/customers?q=${encodeURIComponent(customer.name)}`;
    await page.goto(url).catch(async (error) => {
      if (!/ERR_ABORTED/.test(error.message)) throw error;
      await page.waitForTimeout(800);
      await page.goto(url);
    });
    await text(page);
    await page.locator(`[data-testid="customers-delete-row"][data-id="${customer.id}"]:visible`).first().click();
  }
  const dialogText = (page) => page.locator('[data-testid="delete-dialog"]').innerText();
  const deletes = (page) => {
    const log = [];
    page.on("request", (r) => {
      if (r.method() === "POST" && r.headers()["next-action"]) log.push({ path: new URL(r.url()).pathname, at: Date.now() });
    });
    return log;
  };

  before(async () => {
    api = makeApi(stack);
    mail = makeMail(stack);
    capture = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        sent.push(JSON.parse(body));
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ id: "msg_test" }));
      });
    });
    await new Promise((r) => capture.listen(0, "127.0.0.1", r));
    site = await startRealSite({ env: { CUSTOMER_SECOND_STEP: "on", RESEND_API_KEY: "test-key-not-real", AUTH_EMAIL_FROM: "M1 Gaming PCs <security@example.test>", RESEND_API_URL: `http://127.0.0.1:${capture.address().port}` } });
    db = site.db;
    await db.query("update private.auth_settings set value = 'true'::jsonb where key = 'customer.second_step_enforced'");
    browser = await playwright.chromium.launch({ args: ["--no-sandbox"] });
  });
  after(async () => {
    await browser?.close();
    await site?.stop();
    capture?.close();
  });

  // ------------------------------------------------------------------------------------------------------------------------------
  // 1. The deletion answers promptly, and an answer that does not arrive is reconciled, never repeated
  // ------------------------------------------------------------------------------------------------------------------------------
  it("a customer with no website login: the outcome is shown at once (measured), the list updates, the dialog says no login is touched", async () => {
    const owner = await newOwner("del1");
    const { context, page } = await staffSession(owner);
    try {
      const customer = await makeCustomer();
      const posts = deletes(page);
      await openDelete(page, customer);
      await page.locator('[data-testid="delete-form"]').waitFor({ timeout: 30_000 });
      assert.match(await page.locator('[data-testid="no-linked-account"]').innerText(), /No website login is linked .* removes no website login/s);
      assert.equal(await page.locator('[data-testid="delete-choose-account"]').count(), 0, "no choice is offered when there is no login");
      const before = posts.length;
      const clicked = Date.now();
      await page.locator('[data-testid="delete-form"] button[type=submit]').click();
      await page.locator('[data-testid="delete-result"]').waitFor({ timeout: 20_000 });
      const took = Date.now() - clicked;
      console.log(`      measured: delete outcome on screen ${took} ms after the click`);
      assert.ok(took < 8000, `the outcome took ${took} ms`);
      assert.equal(posts.length - before, 1, "exactly one deletion request");
      assert.equal(await exists("public.customers", customer.id), false);
      assert.match(await dialogText(page), /No website login|permanently deleted/);
      // the list is brought up to date when the dialog is closed at the latest (and in the background before that): the deleted customer is not listed any more
      await page.locator('[data-testid="delete-done"]').click();
      await page.waitForFunction((id) => !document.querySelector(`[data-testid="customers-delete-row"][data-id="${id}"]`), customer.id, { timeout: 20_000 });
      await text(page);
      assert.match(await page.locator("body").innerText(), /No customers match|0 customers/);
    } finally {
      await context.close();
    }
  });

  it("an answer that never arrives: after the deletion DID happen the dialog confirms it from the database; when it did NOT happen it says so and offers to start over; the page never sends a deletion twice", async () => {
    const owner = await newOwner("del2");
    const { context, page } = await staffSession(owner);
    try {
      // (a) the server finishes, the answer is held back forever
      const a = await makeCustomer({ label: "lostA" });
      const posts = deletes(page);
      await openDelete(page, a);
      await page.locator('[data-testid="delete-form"]').waitFor({ timeout: 30_000 });
      let held = 0;
      await page.route("**/admin/customers*", async (route) => {
        const request = route.request();
        if (request.method() === "POST" && request.headers()["next-action"] && /customer_id/.test(request.postData() ?? "")) {
          held += 1;
          await route.fetch(); // the server really deletes
          return; // ...and the answer is never delivered
        }
        await route.continue();
      });
      const n0 = posts.length;
      await page.locator('[data-testid="delete-form"] button[type=submit]').click();
      await page.locator('[data-testid="delete-result"]').waitFor({ timeout: 60_000 });
      assert.match(await dialogText(page), /confirmed against the database/);
      assert.equal(held, 1);
      assert.equal(posts.length - n0, 1, "one deletion request, never repeated automatically");
      assert.equal(await exists("public.customers", a.id), false);
      await page.unroute("**/admin/customers*");
      await page.locator('[data-testid="delete-done"]').click().catch(() => undefined);
      // (b) the request never reaches the server
      const b = await makeCustomer({ label: "lostB" });
      await openDelete(page, b);
      await page.locator('[data-testid="delete-form"]').waitFor({ timeout: 30_000 });
      await page.route("**/admin/customers*", async (route) => {
        const request = route.request();
        if (request.method() === "POST" && request.headers()["next-action"] && /customer_id/.test(request.postData() ?? "")) return; // never forwarded
        await route.continue();
      });
      const n1 = posts.length;
      await page.locator('[data-testid="delete-form"] button[type=submit]').click();
      await page.locator('[data-testid="delete-uncertain"]').waitFor({ timeout: 30_000 });
      await page.waitForFunction(() => /nothing has been deleted yet/i.test(document.querySelector('[data-testid="delete-uncertain-detail"]')?.textContent ?? ""), null, { timeout: 30_000 });
      assert.equal(await exists("public.customers", b.id), true, "the customer is still there");
      assert.equal(posts.length - n1, 1, "still exactly one deletion request");
      await page.waitForTimeout(8000);
      assert.equal(posts.length - n1, 1, "and no automatic second request later");
      await page.locator('[data-testid="delete-start-over"]').click();
      assert.equal(await exists("public.customers", b.id), true);
    } finally {
      await context.close();
    }
  });

  // ------------------------------------------------------------------------------------------------------------------------------
  // 2. Customer record vs website login
  // ------------------------------------------------------------------------------------------------------------------------------
  it("record only: the customer goes and the website login stays (can still sign in); neither choice is pre-selected", async () => {
    const owner = await newOwner("del3");
    const { context, page } = await staffSession(owner);
    try {
      const c = await makeCustomer({ withLogin: true, label: "keep" });
      await openDelete(page, c);
      await page.locator('[data-testid="delete-choose-account"]').waitFor({ timeout: 30_000 });
      const body = await dialogText(page);
      assert.match(body, /Delete customer record only\. Keep the website login\./);
      assert.match(body, /Delete customer and website account\. Remove both so the email can register again once account deletion is confirmed\./);
      assert.equal(await page.locator('[data-testid="choice-record-only"]').isChecked(), false);
      assert.equal(await page.locator('[data-testid="choice-with-account"]').isChecked(), false);
      assert.equal(await page.locator('[data-testid="choice-continue"]').isDisabled(), true, "an affirmative choice is needed");
      assert.equal(await page.locator('[data-testid="delete-form"]').count(), 0, "no way to delete before choosing");
      await page.locator('[data-testid="choice-record-only"]').check();
      await page.locator('[data-testid="choice-continue"]').click();
      await page.locator('[data-testid="delete-form"]').waitFor({ timeout: 30_000 });
      assert.match(await page.locator('[data-testid="chosen-mode"]').innerText(), /delete the customer record only and keep the website login/i);
      await page.locator('[data-testid="delete-form"] button[type=submit]').click();
      await page.locator('[data-testid="delete-result"]').waitFor({ timeout: 30_000 });
      assert.match(await dialogText(page), /website login was kept: it still exists and can still sign in/);
      assert.equal(await exists("public.customers", c.id), false);
      assert.equal(await userExists(c.user.userId), true, "the login stays");
      assert.equal(Number((await db.query("select count(*) from public.customer_accounts where user_id = $1", [c.user.userId])).rows[0].count), 0, "its link is gone");
      const token = await api.call("/auth/v1/token?grant_type=password", { method: "POST", body: { email: c.user.email, password: PASSWORD } });
      assert.equal(token.status, 200, "the kept login can still sign in");
      const audit = (await db.query("select details from private.audit_log where action = 'records.delete.account_outcome' order by at desc limit 1")).rows[0].details;
      assert.equal(audit.mode, "record_only");
      assert.equal(audit.accounts_deleted, 0);
      // it is now an unlinked login: the owner can find it on the new page
      await page.goto(`${site.base}/admin/accounts?q=${encodeURIComponent(c.user.email)}`);
      assert.equal(await page.locator(`[data-testid="unlinked-row"][data-id="${c.user.userId}"]`).count(), 1);
    } finally {
      await context.close();
    }
  });

  it("customer and website account: the login is removed from the authentication service (read back) and the same email can register again; a login used elsewhere or by staff is kept", async () => {
    const owner = await newOwner("del4");
    const { context, page } = await staffSession(owner);
    try {
      const c = await makeCustomer({ withLogin: true, label: "both" });
      await openDelete(page, c);
      await page.locator('[data-testid="delete-choose-account"]').waitFor({ timeout: 30_000 });
      await page.locator('[data-testid="choice-with-account"]').check();
      await page.locator('[data-testid="choice-continue"]').click();
      await page.locator('[data-testid="delete-form"]').waitFor({ timeout: 30_000 });
      await page.locator('[data-testid="delete-form"] button[type=submit]').click();
      await page.locator('[data-testid="delete-result"]').waitFor({ timeout: 30_000 });
      const body = await dialogText(page);
      assert.match(body, /1 website login was deleted, and the authentication service was read back to confirm it is gone\. That email address can register again\./);
      assert.equal(await exists("public.customers", c.id), false);
      assert.equal(await userExists(c.user.userId), false);
      const again = await api.call("/auth/v1/signup", { method: "POST", body: { email: c.user.email, password: PASSWORD } });
      assert.equal(again.status, 200, again.text);
      assert.notEqual(again.json.user?.id ?? again.json.id, c.user.userId, "a genuinely new account");
      const audit = (await db.query("select details from private.audit_log where action = 'records.delete.account_outcome' order by at desc limit 1")).rows[0].details;
      assert.deepEqual([audit.mode, audit.accounts_deleted, audit.auth_removal_confirmed], ["with_account", 1, true]);
      await page.locator('[data-testid="delete-done"]').click();

      // a login that is ALSO linked to a customer that stays, and a staff account: kept, and said so; the email is never used to decide
      const stays = await makeCustomer({ label: "stays" });
      const shared = await makeCustomer({ withLogin: true, label: "shared" });
      await db.query("insert into public.customer_accounts (user_id, customer_id, linked_via) values ($1,$2,'admin')", [shared.user.userId, stays.id]);
      const staffLogin = await makeCustomer({ label: "staffacct" });
      const staffUser = await newOwner("staffacct");
      await db.query("insert into public.customer_accounts (user_id, customer_id, linked_via) values ($1,$2,'admin')", [staffUser.userId, staffLogin.id]);
      for (const target of [shared, staffLogin]) {
        await openDelete(page, target);
        await page.locator('[data-testid="delete-choose-account"]').waitFor({ timeout: 30_000 });
        assert.match(await page.locator('[data-testid="delete-accounts-list"]').innerText(), /also linked to|Staff account/);
        await page.locator('[data-testid="choice-with-account"]').check();
        await page.locator('[data-testid="choice-continue"]').click();
        await page.locator('[data-testid="delete-form"]').waitFor({ timeout: 30_000 });
        await page.locator('[data-testid="delete-form"] button[type=submit]').click();
        await page.locator('[data-testid="delete-result"]').waitFor({ timeout: 30_000 });
        assert.match(await dialogText(page), /kept because it is protected|kept because they are protected/);
        assert.match(await dialogText(page), /No website login was deleted/);
        await page.locator('[data-testid="delete-done"]').click();
      }
      assert.equal(await userExists(shared.user.userId), true, "a login linked to a customer that stays is kept");
      assert.equal(await userExists(staffUser.userId), true, "a staff account is kept");
      assert.equal(await exists("public.customers", stays.id), true);
    } finally {
      await context.close();
    }
  });

  // ------------------------------------------------------------------------------------------------------------------------------
  // 3. Website logins that no customer uses
  // ------------------------------------------------------------------------------------------------------------------------------
  it("unlinked logins: found, previewed, re-checked at execution time, deleted only with an explicit acknowledgement; staff and linked logins are never listed or deletable", async () => {
    const owner = await newOwner("acct");
    const { context, page } = await staffSession(owner);
    try {
      const orphan = await signUpConfirmed({ api, mail, email: uniqueEmail("orphan") });
      const linked = await makeCustomer({ withLogin: true, label: "linkedacct" });
      await page.goto(`${site.base}/admin/accounts`);
      const bodyText = await text(page);
      assert.match(bodyText, /acts on the website LOGIN, never on a customer record/);
      await page.fill('[data-testid="login-search"]', orphan.email);
      await page.keyboard.press("Enter");
      await page.waitForURL(/accounts\?q=/);
      assert.equal(await page.locator(`[data-testid="unlinked-row"][data-id="${orphan.userId}"]`).count(), 1);
      assert.ok(!(await page.locator("body").innerText()).includes(orphan.email), "only a masked address is shown");
      for (const hidden of [linked.user.userId, owner.userId]) {
        await page.goto(`${site.base}/admin/accounts?q=${encodeURIComponent(hidden === owner.userId ? owner.email : linked.user.email)}`);
        assert.equal(await page.locator(`[data-testid="unlinked-row"][data-id="${hidden}"]`).count(), 0);
      }
      // the eligibility is rechecked at execution time: it gets linked to a customer after the preview
      await page.goto(`${site.base}/admin/accounts?q=${encodeURIComponent(orphan.email)}`);
      await page.locator('[data-testid="unlinked-review"]').click();
      await page.locator('[data-testid="account-dialog"] [data-testid="delete-form"]').waitFor({ timeout: 30_000 });
      assert.match(await page.locator('[data-testid="account-dialog"]').innerText(), /acts on the website login, not on a customer record/);
      assert.equal(await page.locator('[data-testid="account-dialog"] button[type=submit]').isDisabled(), true, "needs the acknowledgement");
      const sneaky = await makeCustomer({ label: "sneaky" });
      await db.query("insert into public.customer_accounts (user_id, customer_id, linked_via) values ($1,$2,'admin')", [orphan.userId, sneaky.id]);
      await page.check('[data-testid="account-ack"]');
      await page.locator('[data-testid="account-dialog"] button[type=submit]').click();
      await page.waitForFunction(() => /can no longer be deleted here|has changed since the preview/i.test(document.querySelector('[data-testid="account-dialog"]')?.textContent ?? ""), null, { timeout: 30_000 });
      assert.equal(await userExists(orphan.userId), true, "nothing was deleted");
      await db.query("delete from public.customer_accounts where user_id = $1", [orphan.userId]);
      // now it is eligible again: a fresh preview, the acknowledgement, the deletion
      await page.goto(`${site.base}/admin/accounts?q=${encodeURIComponent(orphan.email)}`);
      await page.locator('[data-testid="unlinked-review"]').click();
      await page.locator('[data-testid="account-dialog"] [data-testid="delete-form"]').waitFor({ timeout: 30_000 });
      await page.check('[data-testid="account-ack"]');
      await page.locator('[data-testid="account-dialog"] button[type=submit]').click();
      await page.locator('[data-testid="account-dialog"] [data-testid="delete-result"]').waitFor({ timeout: 30_000 });
      assert.match(await page.locator('[data-testid="account-dialog"]').innerText(), /authentication tables were read back .* the login no longer exists/s);
      assert.equal(await userExists(orphan.userId), false);
      assert.equal((await db.query("select count(*)::int as n from private.audit_log where action = 'account.unlinked_deleted' and entity_id = $1", [orphan.userId])).rows[0].n, 1);
      assert.equal((await api.call("/auth/v1/signup", { method: "POST", body: { email: orphan.email, password: PASSWORD } })).status, 200, "the email can register again");
    } finally {
      await context.close();
    }
  });

  // ------------------------------------------------------------------------------------------------------------------------------
  // 4. The authenticator before deleting (a trusted-browser session), and the way back
  // ------------------------------------------------------------------------------------------------------------------------------
  it("a trusted-browser owner enters the dashboard, is asked to verify before deleting, comes back to the same dialog with a fresh preview, and nothing is deleted until confirmed again", async () => {
    const owner = await newOwner("verify");
    const { context, page } = await staffSession(owner, { trust: true });
    try {
      // the authenticator verification of this session becomes old: the dashboard still opens through the trusted browser, a deletion does not
      await db.query("update private.auth_settings set value = '1'::jsonb where key = 'staff.mfa_max_age_hours'");
      await db.query("update auth.mfa_amr_claims set updated_at = now() - interval '3 hours' where session_id in (select id from auth.sessions where user_id = $1)", [owner.userId]);
      const c = await makeCustomer({ label: "verifyme" });
      await openDelete(page, c);
      await page.locator('[data-testid="delete-verify"]').waitFor({ timeout: 30_000 });
      assert.match(await dialogText(page), /Verify your authenticator before deleting/);
      assert.equal(await page.locator('[data-testid="delete-form"]').count(), 0);
      assert.equal(await exists("public.customers", c.id), true);
      assert.doesNotMatch(await dialogText(page), /do not have permission/i, "a missing check is not a missing permission");
      await page.locator('[data-testid="verify-now"]').click();
      await page.waitForURL((u) => u.pathname === "/admin/mfa", { timeout: 30_000 });
      const code = await freshCode(owner.secret, owner.lastCode);
      owner.lastCode = code;
      await page.fill("#m-code", code);
      await page.click('button:has-text("Verify")');
      await page.waitForURL((u) => u.pathname === "/admin/customers", { timeout: 30_000 });
      // the intended dialog is open again, with a fresh preview, and the customer is still there
      await page.locator('[data-testid="delete-form"]').waitFor({ timeout: 30_000 });
      assert.match(await dialogText(page), new RegExp(c.name.split(" ")[0]));
      assert.equal(await exists("public.customers", c.id), true, "coming back deletes nothing");
      await page.waitForTimeout(2500);
      assert.equal(await exists("public.customers", c.id), true, "and nothing is resumed automatically");
      await page.locator('[data-testid="delete-form"] button[type=submit]').click();
      await page.locator('[data-testid="delete-result"]').waitFor({ timeout: 30_000 });
      assert.equal(await exists("public.customers", c.id), false);
    } finally {
      await db.query("update private.auth_settings set value = '0'::jsonb where key = 'staff.mfa_max_age_hours'");
      await context.close();
    }
  });

  // ------------------------------------------------------------------------------------------------------------------------------
  // 5. First-time signup: the same browser, and two devices
  // ------------------------------------------------------------------------------------------------------------------------------
  async function browserSignUp(page, email) {
    await db.query("delete from private.signup_attempts"); // every browser of this suite shares one network address; the limit itself is tested in the database suite
    await page.goto(`${site.base}/auth/sign-up`);
    await page.fill("#signup-name", "Test Person");
    await page.fill("#signup-phone", "55550123");
    await page.fill("#signup-email", email);
    await page.fill("#signup-password", PASSWORD);
    await page.click("form:has(#signup-email) button[type=submit]");
    await page.waitForURL("**/auth/check-email", { timeout: 30_000 });
  }
  const linkFor = async (email) => {
    const message = await mail.waitFor(email, { after: Date.now() - 60_000 });
    assert.ok(message, `no confirmation email for ${email}`);
    const link = message.links.find((l) => l.includes("token_hash="));
    assert.ok(link, "no link");
    return link;
  };
  const userOf = async (email) => (await db.query("select id from auth.users where email = $1", [email])).rows[0];
  const factorsOf = async (userId) => Number((await db.query("select count(*) from auth.mfa_factors where user_id = $1", [userId])).rows[0].count);
  const hasSession = async (context) => (await context.cookies()).some((c) => /^sb-.+-auth-token(\.\d+)?$/.test(c.name));

  it("same browser: Create account, Check your email, the link, then straight to 'Set up your authenticator app'; a reload makes no second factor; Verify goes to the profile step", async () => {
    const email = uniqueEmail("same");
    const { context, page } = await newPage(PHONE);
    try {
      await browserSignUp(page, email);
      await page.goto(await linkFor(email));
      await page.waitForURL(/\/auth\/verify\/setup/, { timeout: 30_000 });
      await page.locator('[data-testid="manual-key"]').waitFor({ timeout: 30_000 });
      const body = await text(page);
      assert.match(body, /Set up your authenticator/);
      assert.equal(await page.locator("img[alt^='QR code']").count(), 1);
      assert.equal(await page.locator("#setup-code").count(), 1);
      assert.equal(await page.getByRole("button", { name: "Verify", exact: true }).count(), 1);
      assert.equal(await page.locator('[data-testid="skip-setup"]').count(), 1);
      assert.equal(await page.locator("#sec-password").count(), 0, "no password asked");
      assert.equal(sent.filter((m) => m.to.includes(email)).length, 0, "no email code");
      const user = await userOf(email);
      await page.reload();
      await page.locator('[data-testid="manual-key"]').waitFor({ timeout: 30_000 });
      await page.reload();
      await page.locator('[data-testid="manual-key"]').waitFor({ timeout: 30_000 });
      assert.equal(await factorsOf(user.id), 1, "refreshing never leaves duplicate pending authenticators");
      const secret = (await page.locator('[data-testid="manual-key"]').innerText()).trim();
      await page.fill("#setup-code", await freshCode(secret));
      await page.getByRole("button", { name: "Verify", exact: true }).click();
      await page.waitForURL(/\/account/, { timeout: 30_000 });
      assert.match(await text(page), /Welcome back, Test/);
      assert.equal((await db.query("select onboarding_done_at is not null as d from private.signup_continuations where user_id = $1", [user.id])).rows[0].d, true);
    } finally {
      await context.close();
    }
  });

  it("same browser: 'Skip for now' keeps the customer signed in and goes straight to the profile step, with no password and no email code", async () => {
    const email = uniqueEmail("skip");
    const { context, page } = await newPage();
    try {
      await browserSignUp(page, email);
      await page.goto(await linkFor(email));
      await page.waitForURL(/\/auth\/verify\/setup/, { timeout: 30_000 });
      await page.locator('[data-testid="skip-setup"]').click();
      await page.waitForURL(/\/account/, { timeout: 30_000 });
      await page.getByText(/Welcome back, Test/).first().waitFor({ timeout: 30_000 }).catch(async (e) => {
        throw new Error(`${e.message.split("\n")[0]} | url ${page.url()} | ${(await page.locator("body").innerText().catch(() => "")).replace(/\s+/g, " ").slice(0, 900)} | log ${site.log().split("\n").slice(-6).join(" ; ").slice(0, 900)}`);
      });
      assert.equal(sent.filter((m) => m.to.includes(email)).length, 0);
      const user = await userOf(email);
      assert.equal((await db.query("select onboarding_done_at is not null as d from private.signup_continuations where user_id = $1", [user.id])).rows[0].d, true);
      await page.goto(`${site.base}/auth/welcome`);
      assert.doesNotMatch(page.url(), /\/auth\/welcome/, "the older choice page is not shown again");
    } finally {
      await context.close();
    }
  });

  it("two devices: the computer stays on 'Check your email' showing a code, the phone confirms and types the code, and the computer continues BY ITSELF to the authenticator setup and then the profile step; the phone gets no session", async () => {
    const email = uniqueEmail("two");
    const computer = await newPage();
    const phone = await newPage(PHONE);
    try {
      await browserSignUp(computer.page, email);
      const code = (await computer.page.locator('[data-testid="approval-code"]').innerText()).replace(/\s/g, "");
      assert.match(code, /^\d{6}$/);
      assert.ok(!/token|secret|code=|@/.test(computer.page.url()), "nothing secret in the address");
      const link = await linkFor(email);
      // the phone opens the link: the address is confirmed, a clear approval page appears, and no session is given to the phone
      await phone.page.goto(link);
      await phone.page.waitForURL(/\/auth\/approve/, { timeout: 30_000 });
      assert.match(await text(phone.page), /Your email is confirmed/);
      assert.match(await text(phone.page), /six-digit approval code that your computer is showing/);
      assert.equal(await hasSession(phone.context), false, "the phone holds no session");
      assert.equal((await db.query("select email_confirmed_at is not null as c from auth.users where email = $1", [email])).rows[0].c, true);
      // the computer sees the confirmation (still not approved) and does not move on
      await computer.page.locator('[data-testid="handoff-confirmed"]').waitFor({ timeout: 20_000 });
      assert.match(computer.page.url(), /\/auth\/check-email/);
      // a wrong code is refused
      await phone.page.fill("#approve-code", code === "000000" ? "111111" : "000000");
      await phone.page.click('[data-testid="approve-submit"]');
      await phone.page.getByText(/does not match the one on your computer/).waitFor({ timeout: 20_000 });
      assert.match(computer.page.url(), /\/auth\/check-email/, "a wrong code moves nothing");
      // the right one
      await phone.page.fill("#approve-code", code);
      await phone.page.click('[data-testid="approve-submit"]');
      await phone.page.locator('[data-testid="handoff-approved-phone"]').waitFor({ timeout: 20_000 }).catch(async (e) => {
        throw new Error(`${e.message.split("\n")[0]} | phone says: ${(await phone.page.locator("body").innerText()).replace(/\s+/g, " ").slice(0, 400)} | rows: ${JSON.stringify((await db.query("select handoff_state, approve_attempts, handoff_expires_at from private.signup_continuations where user_id = (select id from auth.users where email = $1)", [email])).rows)}`);
      });
      assert.match(await text(phone.page), /go back to your computer/i);
      // the computer advances with no refresh and no password
      await computer.page.waitForURL(/\/auth\/verify\/setup/, { timeout: 30_000 });
      await computer.page.locator('[data-testid="manual-key"]').waitFor({ timeout: 30_000 });
      assert.equal(await computer.page.locator("#sec-password").count(), 0);
      assert.equal(await hasSession(phone.context), false, "the phone never received the onboarding session");
      assert.match(await phone.page.goto(`${site.base}/account`).then(() => phone.page.url()), /\/auth\/sign-in/, "and cannot open the account");
      const user = await userOf(email);
      const row = (await db.query("select handoff_state, sealed, public_key, approve_hash from private.signup_continuations where user_id = $1", [user.id])).rows[0];
      assert.deepEqual([row.handoff_state, row.sealed, row.public_key, row.approve_hash], ["used", null, null, null], "single use, and nothing sealed is kept");
      assert.equal((await db.query("select method from private.customer_sessions where user_id = $1", [user.id])).rows[0].method, "signup");
      // the computer finishes the setup and lands on the profile step
      const secret = (await computer.page.locator('[data-testid="manual-key"]').innerText()).trim();
      await computer.page.fill("#setup-code", await freshCode(secret));
      await computer.page.getByRole("button", { name: "Verify", exact: true }).click();
      await computer.page.waitForURL(/\/account/, { timeout: 30_000 });
      assert.match(await text(computer.page), /Welcome back, Test/);
      // no token or address in the website's own log
      const log = site.log();
      assert.ok(!/eyJ[A-Za-z0-9_-]{20,}/.test(log), "no token in the server log");
      assert.ok(!log.includes(email), "no address in the server log");
      // the same link, used again, gives nobody anything
      const third = await newPage(PHONE);
      try {
        await third.page.goto(link);
        await third.page.waitForURL(/\/auth\/error/, { timeout: 30_000 });
        assert.equal(await hasSession(third.context), false);
      } finally {
        await third.context.close();
      }
    } finally {
      await computer.context.close();
      await phone.context.close();
    }
  });

  it("two devices, refusals: five wrong codes end the attempt, an expired approval is refused, a browser that only typed the address gets no code and no shortcut, and the computer falls back to the ordinary sign-in", async () => {
    // (a) five wrong codes
    const a = uniqueEmail("lock");
    const c1 = await newPage();
    const p1 = await newPage(PHONE);
    try {
      await browserSignUp(c1.page, a);
      const code = (await c1.page.locator('[data-testid="approval-code"]').innerText()).replace(/\s/g, "");
      await p1.page.goto(await linkFor(a));
      await p1.page.waitForURL(/\/auth\/approve/, { timeout: 30_000 });
      await text(p1.page);
      const wrong = code === "123456" ? "654321" : "123456";
      for (let i = 0; i < 5; i += 1) {
        await p1.page.fill("#approve-code", wrong);
        await p1.page.click('[data-testid="approve-submit"]');
        await p1.page.getByText(/does not match the one on your computer/).waitFor({ timeout: 20_000 });
        // the same sentence stays on screen between tries, so wait until the database has counted this one
        for (let k = 0; k < 100; k += 1) {
          const n = Number((await db.query("select approve_attempts as n from private.signup_continuations where user_id = (select id from auth.users where email = $1)", [a])).rows[0].n);
          if (n >= i + 1) break;
          await new Promise((r) => setTimeout(r, 100));
        }
      }
      await p1.page.fill("#approve-code", code); // even the right one now
      await p1.page.click('[data-testid="approve-submit"]');
      await p1.page.getByText(/this approval was ended|Too many wrong codes/).waitFor({ timeout: 20_000 });
      await p1.page.getByRole("link", { name: "Go to sign in" }).waitFor();
      await c1.page.waitForTimeout(7000);
      assert.match(c1.page.url(), /\/auth\/check-email/, "the computer did not continue");
      assert.equal(await hasSession(c1.context), false);
      // the customer is confirmed, so the stable ordinary sign-in works with the original password
      await c1.page.goto(`${site.base}/auth/sign-in`);
      await c1.page.fill("#signin-email", a);
      await c1.page.fill("#signin-password", PASSWORD);
      await c1.page.click("form:has(#signin-email) button[type=submit]");
      await c1.page.waitForURL(/\/auth\/verify/, { timeout: 30_000 });
    } finally {
      await c1.context.close();
      await p1.context.close();
    }
    // (b) the approval expires
    const b = uniqueEmail("expire");
    const c2 = await newPage();
    const p2 = await newPage(PHONE);
    try {
      await browserSignUp(c2.page, b);
      const code = (await c2.page.locator('[data-testid="approval-code"]').innerText()).replace(/\s/g, "");
      await p2.page.goto(await linkFor(b));
      await p2.page.waitForURL(/\/auth\/approve/, { timeout: 30_000 });
      await db.query("update private.signup_continuations set handoff_expires_at = now() - interval '1 minute' where user_id = (select id from auth.users where email = $1)", [b]);
      await p2.page.fill("#approve-code", code);
      await p2.page.click('[data-testid="approve-submit"]');
      await p2.page.getByText(/has expired/).waitFor({ timeout: 20_000 });
      await c2.page.locator('[data-testid="handoff-ended"]').waitFor({ timeout: 20_000 });
      assert.equal(await hasSession(c2.context), false);
    } finally {
      await c2.context.close();
      await p2.context.close();
    }
    // (c) a browser that only typed the address of an UNCONFIRMED account gets no code, no continuation and no shortcut; the real owner's computer is not affected
    const c = uniqueEmail("typed");
    const owner = await newPage();
    const typist = await newPage();
    try {
      await browserSignUp(owner.page, c);
      await db.query("delete from private.signup_attempts");
      await typist.page.goto(`${site.base}/auth/sign-up`);
      await typist.page.fill("#signup-name", "Test Person");
      await typist.page.fill("#signup-phone", "55550123");
      await typist.page.fill("#signup-email", c);
      await typist.page.fill("#signup-password", "Another-long-passphrase-9");
      await typist.page.click("form:has(#signup-email) button[type=submit]");
      await typist.page.waitForURL("**/auth/check-email", { timeout: 30_000 });
      assert.equal(await typist.page.locator('[data-testid="approval-code"]').count(), 0, "no approval code for a browser that did not start this signup");
      const user = await userOf(c);
      const before = (await db.query("select encode(public_key::bytea, 'escape') is not null as k from private.signup_continuations where user_id = $1", [user.id])).rows.length;
      assert.equal(before, 1);
      // the typist's confirmation of this address, on the typist's own browser, is not a continuation either
      await typist.page.goto(await linkFor(c));
      await typist.page.waitForURL(/\/auth\/approve|\/auth\/sign-in/, { timeout: 30_000 });
      assert.equal(await hasSession(typist.context), false, "never a session for the browser that merely typed the address");
      assert.doesNotMatch(await text(typist.page), /Set up your authenticator/);
    } finally {
      await owner.context.close();
      await typist.context.close();
    }
  });

  it("a password-recovery link never gets the shortcut: it goes to the new-password page and never to an approval or an authenticator setup", async () => {
    const user = await signUpConfirmed({ api, mail, email: uniqueEmail("recover") });
    const started = Date.now() - 1000;
    const response = await api.call(`/auth/v1/recover?redirect_to=${encodeURIComponent(`${site.base}/auth/confirm?next=%2Fauth%2Freset-password`)}`, { method: "POST", body: { email: user.email } });
    assert.equal(response.status, 200, response.text);
    const message = await mail.waitFor(user.email, { after: started, subject: "" });
    const link = message.links.find((l) => l.includes("token_hash=") && /type=recovery/.test(l));
    assert.ok(link, "a recovery link");
    const { context, page } = await newPage(PHONE);
    try {
      await page.goto(link);
      await page.waitForURL(/\/auth\/reset-password/, { timeout: 30_000 });
      assert.doesNotMatch(page.url(), /approve|verify\/setup/);
    } finally {
      await context.close();
    }
  });

  it("a repeated sign-up with a registered address (other name, other number) changes nothing about the existing customer, and two simultaneous profile creations make exactly one profile (PLAT-0024)", async () => {
    const email = uniqueEmail("keepdetails");
    const { context, page } = await newPage();
    try {
      await browserSignUp(page, email);
      await page.goto(await linkFor(email));
      await page.waitForURL(/\/auth\/verify\/setup/, { timeout: 30_000 });
      await page.locator('[data-testid="skip-setup"]').click();
      await page.waitForURL(/\/account/, { timeout: 30_000 });
      await page.getByText(/Welcome back, Test/).first().waitFor({ timeout: 30_000 });
      const user = await userOf(email);
      const before = (await db.query("select c.full_name, c.phone, c.email from public.customers c join public.customer_accounts a on a.customer_id = c.id where a.user_id = $1", [user.id])).rows;
      assert.deepEqual(before.map((r) => [r.full_name, r.phone]), [["Test Person", "+97455550123"]]);
      // somebody submits the same address again with other details
      const other = await newPage();
      try {
        await db.query("delete from private.signup_attempts");
        await other.page.goto(`${site.base}/auth/sign-up`);
        await other.page.fill("#signup-name", "Somebody Else");
        await other.page.fill("#signup-phone", "66660000");
        await other.page.fill("#signup-email", email);
        await other.page.fill("#signup-password", "Another-long-passphrase-9");
        await other.page.click("form:has(#signup-email) button[type=submit]");
        await other.page.locator('[data-testid="duplicate-email"]').waitFor({ timeout: 20_000 });
        assert.equal(await other.page.inputValue("#signup-name"), "Somebody Else", "the typed details stay in the form");
      } finally {
        await other.context.close();
      }
      const after = (await db.query("select c.full_name, c.phone from public.customers c join public.customer_accounts a on a.customer_id = c.id where a.user_id = $1", [user.id])).rows;
      assert.deepEqual(after, [{ full_name: "Test Person", phone: "+97455550123" }], "the existing customer's details are untouched");
      assert.equal((await db.query("select raw_user_meta_data ->> 'full_name' as n from auth.users where id = $1", [user.id])).rows[0].n, "Test Person");
    } finally {
      await context.close();
    }
    // two simultaneous calls for one account make one profile
    // (the direct call is made with a plain password session, which the second step refuses while it is enforced, so it is switched off for this part and back on afterwards)
    await db.query("update private.auth_settings set value = 'false'::jsonb where key = 'customer.second_step_enforced'");
    const racer = await signUpConfirmed({ api, mail, email: uniqueEmail("racer") });
    const call = () => api.call("/rest/v1/rpc/create_my_customer_profile", { method: "POST", token: racer.session.access_token, body: { p_full_name: "Racer", p_phone: "+97455550124", p_email: racer.email, p_preferred_language: "en" } });
    const answers = await Promise.all([call(), call(), call(), call()]);
    assert.equal(answers.filter((a) => a.status === 200).length, 1, JSON.stringify(answers.map((a) => a.status)));
    assert.equal(Number((await db.query("select count(*) from public.customer_accounts where user_id = $1", [racer.userId])).rows[0].count), 1);
    assert.equal(Number((await db.query("select count(*) from public.customers c join public.customer_accounts a on a.customer_id = c.id where a.user_id = $1", [racer.userId])).rows[0].count), 1);
    await db.query("update private.auth_settings set value = 'true'::jsonb where key = 'customer.second_step_enforced'");
  });
});
