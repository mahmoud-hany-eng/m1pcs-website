// PLAT-0021-B: THE CUSTOMER VERIFICATION JOURNEYS IN A REAL BROWSER, against the OFFICIAL Supabase local stack (a disposable stack only; see stack.mjs).
// A real production build, the real Auth service, REST layer and Postgres, and a local capture server in place of the mail provider (the site's RESEND_API_URL is for tests only), so the number of
// emails the site really sends is counted exactly. Every address and name is synthetic.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { after, before, describe, it } from "node:test";
import { loadPlaywright, startRealSite } from "./site.mjs";
import { makeApi, makeMail, PASSWORD, readStack, signUpConfirmed, totp, uniqueEmail } from "./stack.mjs";

const playwright = loadPlaywright();
const stack = readStack();
const skip = !stack ? "the official Supabase local stack is not running" : !playwright ? "Playwright is not installed" : false;

describe("the customer verification journeys, in a real browser, against the official Supabase local stack", { skip, timeout: 900_000 }, () => {
  let site, browser, api, mail, db, capture;
  const sent = []; // what the site really handed to the mail provider
  let provider = { status: 200, body: { id: "msg_test_1" } };

  const codeFromMail = (m) => (m.text.match(/\b(\d{6})\b/) ?? [])[1];
  const newPage = async (viewport = { width: 1280, height: 900 }) => {
    const context = await browser.newContext({ viewport });
    return { context, page: await context.newPage() };
  };
  const text = async (page) => {
    await page.waitForLoadState("networkidle");
    await page.locator('[aria-busy="true"]').waitFor({ state: "detached", timeout: 20_000 }).catch(() => {});
    return page.locator("body").innerText();
  };
  async function signIn(page, user, { remember = false, expect = /\/auth\/verify/ } = {}) {
    await page.goto(`${site.base}/auth/sign-in`);
    await page.fill("#signin-email", user.email);
    await page.fill("#signin-password", user.password);
    if (remember) await page.check("#signin-remember");
    await page.locator("form button[type=submit]").first().click();
    await page.waitForURL(expect, { timeout: 30_000 });
  }
  const newCustomer = (label) => signUpConfirmed({ api, mail, email: uniqueEmail(label) });
  const sentTo = (email) => sent.filter((m) => m.to.includes(email));

  before(async () => {
    api = makeApi(stack);
    mail = makeMail(stack);
    capture = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        if (provider.status < 300) sent.push(JSON.parse(body));
        res.writeHead(provider.status, { "content-type": "application/json" }).end(JSON.stringify(provider.body));
      });
    });
    await new Promise((r) => capture.listen(0, "127.0.0.1", r));
    site = await startRealSite({
      env: {
        CUSTOMER_SECOND_STEP: "on",
        RESEND_API_KEY: "test-key-not-real",
        AUTH_EMAIL_FROM: "M1 Gaming PCs <security@example.test>",
        RESEND_API_URL: `http://127.0.0.1:${capture.address().port}`,
      },
    });
    db = site.db;
    await db.query("update private.auth_settings set value = 'true'::jsonb where key = 'customer.second_step_enforced'");
    browser = await playwright.chromium.launch({ args: ["--no-sandbox"] });
  });
  after(async () => {
    await browser?.close();
    await site?.stop();
    capture?.close();
  });

  it("after the password a customer ALWAYS sees the two methods and NO email is sent; selecting email sends exactly one, to the account's address, and the code works (7 days)", async () => {
    const user = await newCustomer("choose");
    const { context, page } = await newPage();
    try {
      await signIn(page, user);
      assert.match(page.url(), /\/auth\/verify$/);
      const body = await text(page);
      assert.match(body, /Verify your sign-in/);
      assert.match(body, /Choose how you would like to verify your identity\./);
      assert.match(body, /Verify using an email OTP/);
      assert.match(body, /Set up your authenticator app/);
      assert.doesNotMatch(body, /Email me a code/);
      assert.equal(sentTo(user.email).length, 0, "nothing is sent when the password is accepted");
      // reloading the page does not send anything either
      await page.reload();
      assert.equal(sentTo(user.email).length, 0);
      await page.locator('[data-testid="choose-email"]').click();
      await page.waitForURL(/\/auth\/verify\/email/, { timeout: 30_000 });
      assert.equal(sentTo(user.email).length, 1, "exactly one code");
      const mailBody = await text(page);
      assert.match(mailBody, /Verify your email/);
      assert.match(mailBody, /Enter the six-digit code we sent to/);
      assert.ok(!mailBody.includes(user.email), "the address is masked on the page");
      assert.match(mailBody, /Resend code \(\d+s\)/);
      assert.equal(await page.locator("#email-code").getAttribute("autocomplete"), "one-time-code");
      // wrong code first, then the right one (typed with Enter to submit)
      await page.fill("#email-code", "000000");
      await page.keyboard.press("Enter");
      assert.match(await text(page), /That code is not right/);
      await page.fill("#email-code", codeFromMail(sentTo(user.email)[0]));
      await page.keyboard.press("Enter");
      await page.waitForURL(/\/account/, { timeout: 30_000 });
      const row = (await db.query("select method, remember, expires_at - verified_at as span from private.customer_sessions where user_id = $1", [user.userId])).rows[0];
      assert.equal(row.method, "email_otp");
      assert.equal(row.remember, false);
      assert.equal(row.span.days, 7);
    } finally {
      await context.close();
    }
  });

  it("going back to the methods keeps the live code (choosing email again sends nothing more), Remember me survives the method choice (30 days), and a pasted code works", async () => {
    const user = await newCustomer("back");
    const { context, page } = await newPage({ width: 390, height: 844 });
    try {
      await signIn(page, user, { remember: true });
      await page.locator('[data-testid="choose-email"]').click();
      await page.waitForURL(/\/auth\/verify\/email/, { timeout: 30_000 });
      assert.equal(sentTo(user.email).length, 1);
      await page.locator('[data-testid="back-to-methods"]').click();
      await page.waitForURL(/\/auth\/verify$/);
      assert.match(await text(page), /Verify using an email OTP/, "the choice is shown again, never skipped");
      await page.locator('[data-testid="choose-email"]').click();
      await page.waitForURL(/\/auth\/verify\/email/, { timeout: 30_000 });
      assert.equal(sentTo(user.email).length, 1, "the live code is kept; no second email");
      assert.equal(await page.locator('[data-testid="send-code-form"] button').isDisabled(), true, "resend waits for the 60-second countdown");
      // paste all six digits with spaces
      const code = codeFromMail(sentTo(user.email)[0]);
      await page.locator("#email-code").focus();
      await page.evaluate((c) => {
        const input = document.querySelector("#email-code");
        const data = new DataTransfer();
        data.setData("text", `${c.slice(0, 3)} ${c.slice(3)}`);
        input.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
      }, code);
      assert.equal(await page.inputValue("#email-code"), code);
      await page.keyboard.press("Enter");
      await page.waitForURL(/\/account/, { timeout: 30_000 });
      const row = (await db.query("select remember, expires_at - verified_at as span from private.customer_sessions where user_id = $1", [user.userId])).rows[0];
      assert.equal(row.remember, true);
      assert.equal(row.span.days, 30);
    } finally {
      await context.close();
    }
  });

  it("first-time authenticator setup from the sign-in: email code first, then password confirmation, QR code and key, the code, and the dashboard; the next sign-in offers the authenticator and sends NO email", async () => {
    const user = await newCustomer("setup");
    const { context, page } = await newPage();
    try {
      await signIn(page, user);
      await page.locator('[data-testid="choose-setup"]').click();
      await page.waitForURL(/\/auth\/verify\/email\?then=setup/, { timeout: 30_000 });
      assert.equal(sentTo(user.email).length, 1);
      // before the email is verified the setup page is closed to a password-only session
      await page.goto(`${site.base}/auth/verify/setup`);
      assert.match(page.url(), /\/auth\/verify$/, "a password-only session cannot reach the setup page");
      await page.locator('[data-testid="choose-setup"]').click();
      await page.waitForURL(/\/auth\/verify\/email\?then=setup/, { timeout: 30_000 });
      assert.equal(sentTo(user.email).length, 1, "no second email");
      await page.fill("#email-code", codeFromMail(sentTo(user.email)[0]));
      await page.keyboard.press("Enter");
      await page.waitForURL(/\/auth\/verify\/setup/, { timeout: 30_000 });
      // PLAT-0022: no second password entry and no extra button: the QR code and the key appear by themselves
      await page.locator('[data-testid="manual-key"]').waitFor({ timeout: 30_000 });
      assert.equal(await page.locator("#sec-password").count(), 0, "no password field");
      assert.equal(await page.getByRole("button", { name: "Confirm password" }).count(), 0, "no confirm button");
      assert.equal(await page.locator('[data-testid="setup-authenticator"]').count(), 0, "no button to reveal the QR code");
      assert.match(await text(page), /Skip for now/);
      const secret = (await page.locator('[data-testid="manual-key"]').innerText()).trim();
      assert.ok(await page.locator('img[alt="QR code for your authenticator app"]').count());
      // a reload makes ONE new pending authenticator (the old one is discarded), never a second enrolment
      await page.reload();
      await page.locator('[data-testid="manual-key"]').waitFor({ timeout: 30_000 });
      const secret2 = (await page.locator('[data-testid="manual-key"]').innerText()).trim();
      assert.notEqual(secret2, secret);
      const pending = (await db.query("select count(*) from auth.mfa_factors where user_id = $1 and status = 'unverified'", [user.userId])).rows[0].count;
      assert.equal(Number(pending), 1, "one pending authenticator after a reload");
      await page.fill("#setup-code", totp(secret2));
      await page.getByRole("button", { name: "Verify", exact: true }).click();
      await page.waitForURL(/\/account$/, { timeout: 30_000 });
      const factor = (await db.query("select authorized_at is not null as authorized from private.customer_factors where user_id = $1", [user.userId])).rows;
      assert.equal(factor.filter((r) => r.authorized).length, 1, "exactly one authorized authenticator (the discarded pending one never became authorized)");
      // a new sign-in: the authenticator is offered, no email goes out, and the code opens the account (next time step: a code is accepted once)
      const before = sent.length;
      const second = await newPage();
      try {
        await signIn(second.page, user);
        const body = await text(second.page);
        assert.match(body, /Verify using an email OTP/);
        assert.match(body, /Verify using your authenticator app/);
        assert.doesNotMatch(body, /Set up your authenticator app/);
        await second.page.locator('[data-testid="choose-authenticator"]').click();
        await second.page.waitForURL(/\/auth\/verify\/authenticator/, { timeout: 30_000 });
        assert.match(await text(second.page), /Verify using your authenticator/);
        assert.equal(sent.length, before, "choosing the authenticator sends no email");
        await new Promise((r) => setTimeout(r, 31_000));
        await second.page.fill("#authenticator-code", totp(secret2));
        await second.page.keyboard.press("Enter");
        await second.page.waitForURL(/\/account/, { timeout: 30_000 });
        assert.equal(sent.length, before, "still no email");
      } finally {
        await second.context.close();
      }
    } finally {
      await context.close();
    }
  });

  it("delivery failures say so and grant nothing: the provider's refusal leaves the customer on the method page with a plain message, no 'we sent' claim, and the code is cancelled", async () => {
    const user = await newCustomer("fail");
    const { context, page } = await newPage();
    try {
      provider = { status: 401, body: { name: "invalid_api_key", message: "nope" } };
      await signIn(page, user);
      await page.locator('[data-testid="choose-email"]').click();
      await page.getByText(/could not send the email just now/).waitFor({ timeout: 30_000 });
      assert.match(page.url(), /\/auth\/verify$/);
      assert.doesNotMatch(await text(page), /we sent|We sent/);
      assert.equal(sentTo(user.email).length, 0);
      const undelivered = Number((await db.query("select count(*) from private.auth_attempts where user_id = $1 and kind = 'code_undelivered'", [user.userId])).rows[0].count);
      assert.equal(undelivered, 1);
      assert.equal(Number((await db.query("select count(*) from private.login_challenges where user_id = $1 and superseded_at is null and consumed_at is null", [user.userId])).rows[0].count), 0, "the undelivered code is cancelled");
      const log = site.log();
      assert.match(log, /\[mailer\] send failed \(rejected\) status=401 provider_error=invalid_api_key/);
      assert.ok(!log.includes(user.email) && !log.includes("test-key-not-real"), "the log holds neither the address nor the key");
      // the provider recovers: the next try sends one code
      provider = { status: 200, body: { id: "msg_test_2" } };
      await page.locator('[data-testid="choose-email"]').click();
      await page.waitForURL(/\/auth\/verify\/email/, { timeout: 30_000 });
      assert.equal(sentTo(user.email).length, 1);
      assert.match(site.log(), /\[mailer\] provider accepted status=200 provider_error=none id=msg_test_2/);
    } finally {
      provider = { status: 200, body: { id: "msg_test_1" } };
      await context.close();
    }
  });

  // ---------------------------------------------------------------------------------------------------------------------------------
  // PLAT-0022: sign-up confirmation and onboarding
  // ---------------------------------------------------------------------------------------------------------------------------------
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
  const confirmationLink = async (email, after = 0) => {
    const message = await mail.waitFor(email, { after });
    assert.ok(message, `no confirmation email for ${email}`);
    const link = message.links.find((l) => l.includes("token_hash="));
    assert.ok(link, "no link");
    return link;
  };

  it("sign-up: the check-your-email page asks for nothing, shows the masked address and a countdown; the link opened in the SAME browser goes straight to the authenticator setup; 'Skip for now' enters the dashboard once, and the next sign-in is the normal one", async () => {
    const email = uniqueEmail("signupno");
    const { context, page } = await newPage();
    try {
      await browserSignUp(page, email);
      const body = await text(page);
      assert.match(body, /Check your email/);
      assert.match(body, /Open the confirmation link we sent to your email to finish creating your account\./);
      assert.match(body, /Haven't received your confirmation link\?/);
      assert.equal(await page.locator('input[type="email"], #resend-email').count(), 0, "no email field");
      assert.ok(!body.includes(email), "the address is masked");
      assert.match(await page.locator('[data-testid="signup-address"]').innerText(), /\*\*\*/);
      assert.equal(await page.locator('[data-testid="resend-link"]').isDisabled(), true);
      assert.match(await page.locator('[data-testid="resend-countdown"]').innerText(), /You can request another confirmation email in (00|01):\d\d\./);
      assert.ok(!page.url().includes("@"), "no address in the web address");
      await page.goto(await confirmationLink(email));
      // PLAT-0023: straight to the authenticator setup, with "Skip for now" (no separate choice page)
      await page.waitForURL(/\/auth\/verify\/setup/, { timeout: 30_000 });
      const setup = await text(page);
      assert.match(setup, /Set up your authenticator/);
      assert.match(setup, /Skip for now/);
      await page.locator('[data-testid="skip-setup"]').click();
      await page.waitForURL(/\/account/, { timeout: 30_000 });
      const user = (await db.query("select id from auth.users where email = $1", [email])).rows[0];
      const row = (await db.query("select method, (expires_at - verified_at) as span from private.customer_sessions where user_id = $1", [user.id])).rows[0];
      assert.equal(row.method, "signup");
      assert.equal(row.span.days, 7);
      // the welcome page is shown once: going back sends the person on
      await page.goto(`${site.base}/auth/welcome`);
      assert.doesNotMatch(page.url(), /\/auth\/welcome/);
      // an ordinary later sign-in (another browser) is the method page
      const later = await newPage();
      try {
        await signIn(later.page, { email, password: PASSWORD });
        assert.match(await text(later.page), /Choose how you would like to verify your identity\./);
      } finally {
        await later.context.close();
      }
    } finally {
      await context.close();
    }
  });

  it("sign-up, 'Yes, set it up': the QR code appears at once with no email code and no password, the code finishes enrolment and enters the dashboard; the confirmation link in ANOTHER browser needs the normal sign-in", async () => {
    const email = uniqueEmail("signupyes");
    const { context, page } = await newPage();
    try {
      await browserSignUp(page, email);
      const link = await confirmationLink(email);
      // another browser (no signup cookie): the link signs nobody into the customer area; there is no onboarding and no customer session
      const other = await newPage();
      try {
        await other.page.goto(link);
        await other.page.waitForTimeout(3000);
        assert.doesNotMatch(other.page.url(), /\/auth\/welcome/);
        const user = (await db.query("select id from auth.users where email = $1", [email])).rows[0];
        assert.equal(Number((await db.query("select count(*) from private.customer_sessions where user_id = $1", [user.id])).rows[0].count), 0, "no customer session from another browser");
      } finally {
        await other.context.close();
      }
      // the link is single use: the browser that signed up can no longer continue the sign-up with it
      await page.goto(link);
      await page.waitForTimeout(3000);
      assert.doesNotMatch(page.url(), /\/auth\/welcome/);
      assert.equal(sentTo(email).length, 0, "no sign-in email was sent");
    } finally {
      await context.close();
    }
    // a fresh sign-up for the "yes" path (the first one's link was spent above)
    const email2 = uniqueEmail("signupyes2");
    const second = await newPage();
    try {
      await browserSignUp(second.page, email2);
      await second.page.goto(await confirmationLink(email2));
      await second.page.waitForURL(/\/auth\/verify\/setup/, { timeout: 30_000 });
      await second.page.locator('[data-testid="manual-key"]').waitFor({ timeout: 30_000 });
      assert.equal(await second.page.locator("#sec-password").count(), 0);
      assert.equal(sentTo(email2).length, 0, "no email code is sent for the signup path");
      const secret = (await second.page.locator('[data-testid="manual-key"]').innerText()).trim();
      await second.page.fill("#setup-code", totp(secret));
      await second.page.getByRole("button", { name: "Verify", exact: true }).click();
      await second.page.waitForURL(/\/account/, { timeout: 30_000 });
      const user = (await db.query("select id from auth.users where email = $1", [email2])).rows[0];
      assert.deepEqual((await db.query("select authorized_at is not null as a from private.customer_factors where user_id = $1", [user.id])).rows, [{ a: true }]);
      assert.equal((await db.query("select onboarding_done_at is not null as d from private.signup_continuations where user_id = $1", [user.id])).rows[0].d, true);
    } finally {
      await second.context.close();
    }
  });

  it("the resend button waits out the pause with a live mm:ss countdown, then sends the link again to the original address and starts the pause again", async () => {
    const email = uniqueEmail("signupresend");
    const { context, page } = await newPage();
    try {
      const started = Date.now() - 1000;
      await browserSignUp(page, email);
      await confirmationLink(email, started);
      await page.locator('[data-testid="resend-link"]').waitFor();
      assert.equal(await page.locator('[data-testid="resend-link"]').isDisabled(), true);
      await page.waitForFunction(() => !document.querySelector('[data-testid="resend-link"]').disabled, null, { timeout: 90_000 });
      assert.equal(await page.locator('[data-testid="resend-countdown"]').count(), 0, "the countdown is gone when the pause is over");
      const before = Date.now();
      await page.locator('[data-testid="resend-link"]').click();
      await page.getByText("we have sent the link again").waitFor({ timeout: 30_000 });
      assert.ok(await mail.waitFor(email, { after: before }), "a second email arrived at the original address");
      assert.match(await page.locator('[data-testid="resend-countdown"]').innerText(), /in (00|01):\d\d\./);
      assert.equal(await page.locator('[data-testid="resend-link"]').isDisabled(), true);
    } finally {
      await context.close();
    }
  });

  // ---------------------------------------------------------------------------------------------------------------------------------
  // PLAT-0022: the staff trusted browser, in a real browser
  // ---------------------------------------------------------------------------------------------------------------------------------
  it("staff: authenticator once with 'Trust this browser', then a password-only sign-in on that browser opens /admin after a sign-out; a new browser needs the authenticator; 'Forget this device' ends it", async () => {
    const owner = await signUpConfirmed({ api, mail, email: uniqueEmail("trustowner") });
    await db.query("insert into private.staff_members (user_id, role_code, display_name, is_active) values ($1,'owner','Owner (test)',true)", [owner.userId]);
    const enrol = await api.call("/auth/v1/factors", { method: "POST", token: owner.session.access_token, body: { factor_type: "totp", friendly_name: "t", issuer: "M1 test" } });
    const ch = await api.call(`/auth/v1/factors/${enrol.json.id}/challenge`, { method: "POST", token: owner.session.access_token, body: {} });
    const done = await api.call(`/auth/v1/factors/${enrol.json.id}/verify`, { method: "POST", token: owner.session.access_token, body: { challenge_id: ch.json.id, code: totp(enrol.json.totp.secret) } });
    assert.equal(done.status, 200, done.text);
    await api.call("/auth/v1/logout", { method: "POST", token: done.json.access_token });
    await new Promise((r) => setTimeout(r, 31_000)); // the next time step: the code is accepted once
    const secret = enrol.json.totp.secret;
    const trusted = await newPage();
    const signOut = async (page) => {
      await page.getByRole("button", { name: "Sign out" }).first().click();
      await page.waitForURL(/\/auth\/sign-in/, { timeout: 30_000 });
    };
    try {
      await signIn(trusted.page, { email: owner.email, password: PASSWORD }, { expect: /\/admin\/mfa/ });
      assert.match(await text(trusted.page), /Trust this browser for 24 hours/);
      await trusted.page.fill("#m-code", totp(secret));
      await trusted.page.check("#m-trust");
      await trusted.page.getByRole("button", { name: "Verify" }).click();
      await trusted.page.waitForURL(/\/admin$/, { timeout: 30_000 });
      assert.equal(Number((await db.query("select count(*) from private.staff_trusted_browsers where user_id = $1 and revoked_at is null", [owner.userId])).rows[0].count), 1);
      assert.equal((await trusted.context.cookies()).filter((c) => c.name === "m1_staff_trust" && c.httpOnly).length, 1, "an HttpOnly trust cookie");
      const before = (await db.query("select expires_at from private.staff_trusted_browsers where user_id = $1", [owner.userId])).rows[0].expires_at.toISOString();
      // sign out (all access ends), then sign in with the password only
      await signOut(trusted.page);
      await trusted.page.goto(`${site.base}/admin`);
      await trusted.page.waitForURL(/\/auth\/sign-in/, { timeout: 30_000 });
      await trusted.page.fill("#signin-email", owner.email);
      await trusted.page.fill("#signin-password", PASSWORD);
      await trusted.page.locator("form button[type=submit]").first().click();
      await trusted.page.waitForURL(/\/admin$/, { timeout: 30_000 });
      assert.doesNotMatch(trusted.page.url(), /mfa/);
      await trusted.page.goto(`${site.base}/admin/security`);
      assert.match(await text(trusted.page), /This browser is trusted until/);
      assert.equal((await db.query("select expires_at from private.staff_trusted_browsers where user_id = $1", [owner.userId])).rows[0].expires_at.toISOString(), before, "the deadline did not move");
      // a different browser: the authenticator is required
      const fresh = await newPage();
      try {
        await signIn(fresh.page, { email: owner.email, password: PASSWORD }, { expect: /\/admin\/mfa/ });
      } finally {
        await fresh.context.close();
      }
      // forget this device: the next password sign-in needs the authenticator again
      await trusted.page.locator('[data-testid="forget-device"]').click();
      for (let i = 0; i < 40 && (await trusted.context.cookies()).some((c) => c.name === "m1_staff_trust"); i += 1) await new Promise((r) => setTimeout(r, 250));
      assert.equal((await trusted.context.cookies()).filter((c) => c.name === "m1_staff_trust").length, 0, "the cookie is gone");
      await trusted.page.goto(`${site.base}/admin`);
      await trusted.page.waitForURL(/\/(admin\/mfa|auth\/sign-in)/, { timeout: 30_000 });
    } finally {
      await trusted.context.close();
    }
  });

  // ---------------------------------------------------------------------------------------------------------------------------------
  // PLAT-0022-B: duplicate e-mail, unconfirmed accounts, confirmation without a continuation, stable navigation
  // ---------------------------------------------------------------------------------------------------------------------------------
  /** Counts the page's top-level navigations while it settles; a redirect loop shows as dozens, a settled page as a handful. */
  async function settle(page, ms = 4000) {
    let count = 0;
    const onNav = (frame) => {
      if (frame === page.mainFrame()) count += 1;
    };
    page.on("framenavigated", onNav);
    await page.waitForTimeout(ms);
    const first = page.url();
    await page.waitForTimeout(1500);
    page.off("framenavigated", onNav);
    return { count, stable: page.url() === first, url: page.url() };
  }
  const authUser = async (email) => (await db.query("select id, encrypted_password, updated_at, email_confirmed_at from auth.users where lower(email) = lower($1)", [email])).rows;

  it("a CONFIRMED address (in any capitals) stays on Create account with a red inline message and a sign-in link: no email, no second account, no change to the account, no continuation, no countdown; changing the address clears it", async () => {
    const existing = await newCustomer("dupe");
    const before = (await authUser(existing.email))[0];
    const started = Date.now();
    const { context, page } = await newPage();
    try {
      await db.query("delete from private.signup_attempts");
      await page.goto(`${site.base}/auth/sign-up`);
      await page.fill("#signup-name", "Test Person");
      await page.fill("#signup-phone", "55550123");
      await page.fill("#signup-email", existing.email.toUpperCase());
      await page.fill("#signup-password", "Another-long-passphrase-9");
      await page.click("form:has(#signup-email) button[type=submit]");
      await page.locator('[data-testid="duplicate-email"]').waitFor({ timeout: 30_000 });
      assert.match(page.url(), /\/auth\/sign-up$/, "stays on the form");
      const message = await page.locator('[data-testid="duplicate-email"]').innerText();
      assert.equal(message, "This email is already registered. Please sign in or use a different email address.");
      assert.equal(await page.locator('[data-testid="duplicate-email"] a').getAttribute("href"), "/auth/sign-in", "sign in is a link");
      assert.equal(await page.inputValue("#signup-email"), existing.email.toUpperCase(), "the address stays");
      assert.equal(await page.locator("#signup-email").getAttribute("aria-invalid"), "true");
      assert.match(await page.locator("#signup-email").getAttribute("aria-describedby"), /signup-email-error/);
      await page.waitForTimeout(600); // the border colour fades in (a 0.25 s transition)
      assert.match(await page.locator("#signup-email").evaluate((el) => getComputedStyle(el).borderColor), /^rgba?\(239, 68, 68/, "a red border");
      assert.match(await page.locator("#signup-email-error").evaluate((el) => getComputedStyle(el).color), /^rgb\(239, 68, 68\)/, "red text");
      assert.equal(await page.evaluate(() => document.activeElement?.id), "signup-email", "focus goes to the address");
      assert.equal(await mail.waitFor(existing.email, { after: started, timeoutMs: 5000 }), null, "no confirmation email");
      assert.equal((await context.cookies()).filter((c) => c.name === "m1_signup").length, 0, "no sign-up is remembered");
      const after = await authUser(existing.email);
      assert.equal(after.length, 1, "no second account");
      assert.equal(after[0].encrypted_password, before.encrypted_password, "the credentials are untouched");
      assert.equal(new Date(after[0].updated_at).getTime(), new Date(before.updated_at).getTime(), "the account is untouched");
      assert.equal(Number((await db.query("select count(*) from private.signup_continuations where user_id = $1", [before.id])).rows[0].count), 0);
      await page.fill("#signup-name", "Test Person");
      await page.fill("#signup-phone", "55550123");
      await page.fill("#signup-email", `x${existing.email}`);
      assert.equal(await page.locator('[data-testid="duplicate-email"]').count(), 0, "changing the address clears the warning");
      assert.equal(await page.locator("#signup-email").getAttribute("aria-invalid"), "false");
    } finally {
      await context.close();
    }
  });

  it("an address that NEVER confirmed gets the link again (its password is not replaced); the link, with no signup continuation (an older account), ends on a stable sign-in page with the confirmation message; the ORIGINAL password then signs in normally", async () => {
    const email = uniqueEmail("pending");
    const firstPassword = PASSWORD;
    const signup = await api.call(`/auth/v1/signup?redirect_to=${encodeURIComponent(`${site.base}/auth/confirm?next=%2Faccount`)}`, { method: "POST", body: { email, password: firstPassword } });
    assert.equal(signup.status, 200, signup.text);
    await db.query("update auth.users set created_at = now() - interval '1 day' where lower(email) = lower($1)", [email]);
    const before = (await authUser(email))[0];
    assert.equal(before.email_confirmed_at, null);
    const { context, page } = await newPage();
    try {
      await db.query("delete from private.signup_attempts");
      await page.goto(`${site.base}/auth/sign-up`);
      await page.fill("#signup-name", "Test Person");
      await page.fill("#signup-phone", "55550123");
      await page.fill("#signup-email", email.toUpperCase());
      await page.fill("#signup-password", "A-different-long-passphrase-7");
      await page.click("form:has(#signup-email) button[type=submit]");
      await page.waitForURL("**/auth/check-email", { timeout: 30_000 });
      assert.equal(await page.locator('[data-testid="duplicate-email"]').count(), 0);
      const after = (await authUser(email))[0];
      assert.equal(after.encrypted_password, before.encrypted_password, "a repeated sign-up does not replace the password");
      assert.equal(Number((await db.query("select count(*) from private.signup_continuations where user_id = $1", [before.id])).rows[0].count), 0, "no continuation for an older account");
      // the auth service paused the resend (the first email was only seconds old), so the link is the one already sent; the countdown on the page tells the person when a new one may be asked for
      assert.match(await text(page), /You can request another confirmation email in/);
      const link = await confirmationLink(email);
      await page.goto(link);
      await page.waitForURL(/\/auth\/sign-in/, { timeout: 30_000 });
      const result = await settle(page);
      assert.ok(result.stable, `the page stays put (${result.url})`);
      assert.ok(result.count <= 3, `no redirect loop (${result.count} navigations)`);
      assert.match(result.url, /\/auth\/sign-in\?reason=confirmed/);
      assert.match(await text(page), /Your email has been confirmed\. Sign in to continue\./);
      assert.deepEqual((await context.cookies()).filter((c) => /^sb-.*auth-token(\.\d+)?$/.test(c.name)).map((c) => c.name.replace(/^sb-[^-]+-/, "")), [], "no session cookie (a PKCE code verifier from the form is not a session)");
      // a normal sign-in with the ORIGINAL password, then the existing method page and an email code
      await page.fill("#signin-email", email);
      await page.fill("#signin-password", firstPassword);
      await page.locator("form button[type=submit]").first().click();
      await page.waitForURL(/\/auth\/verify$/, { timeout: 30_000 });
      await page.locator('[data-testid="choose-email"]').click();
      await page.waitForURL(/\/auth\/verify\/email/, { timeout: 30_000 });
      await page.fill("#email-code", codeFromMail(sentTo(email)[0]));
      await page.keyboard.press("Enter");
      await page.waitForURL(/\/account/, { timeout: 30_000 });
      assert.ok((await settle(page, 2000)).stable);
    } finally {
      await context.close();
    }
  });

  it("a link-only session that is in the browser (the owner's recording) can never loop: the account page, the router and the sign-in page all settle on the sign-in form", async () => {
    // newCustomer() returns the session the confirmation link itself created: confirmed by e-mail, no password step
    const user = await newCustomer("linkonly");
    const ref = new URL(stack.url).hostname.split(".")[0];
    const cookieValue = `base64-${Buffer.from(JSON.stringify(user.session), "utf8").toString("base64url")}`;
    for (const path of ["/account", "/auth/continue", "/auth/sign-in?reason=password_required", "/auth/verify"]) {
      const { context, page } = await newPage();
      try {
        await context.addCookies([{ name: `sb-${ref}-auth-token`, value: cookieValue, url: site.base }]);
        const requests = [];
        page.on("request", (r) => requests.push(new URL(r.url()).pathname));
        await page.goto(`${site.base}${path}`);
        const result = await settle(page, 4000);
        assert.ok(result.stable && result.count <= 4, `${path}: ${JSON.stringify(result)}`);
        assert.match(result.url, /\/auth\/sign-in/, path);
        assert.equal(await page.locator("#signin-password").count(), 1, `${path}: the sign-in form is shown`);
        assert.ok(requests.filter((u) => u === "/account" || u === "/auth/continue").length <= 3, `${path}: the repeated requests stop`);
        // and the form signs in properly from that very browser, with the password and the second step
        await page.fill("#signin-email", user.email);
        await page.fill("#signin-password", user.password);
        await page.locator("form button[type=submit]").first().click();
        await page.waitForURL(/\/auth\/verify$/, { timeout: 30_000 });
        assert.ok((await settle(page, 1500)).stable);
      } finally {
        await context.close();
      }
    }
  });

  it("a confirmation link opened in ANOTHER browser asks for that browser's code (with the ordinary sign-in always offered), gives no session, and the same link used again ends on a stable page that says what to do", async () => {
    const email = uniqueEmail("otherbrowser");
    const started = Date.now() - 1000;
    const first = await newPage();
    let link;
    try {
      await browserSignUp(first.page, email);
      link = await confirmationLink(email, started);
    } finally {
      await first.context.close();
    }
    const other = await newPage();
    try {
      await other.page.goto(link);
      const result = await settle(other.page, 4000);
      assert.ok(result.stable && result.count <= 3, JSON.stringify(result));
      // PLAT-0023: the sign-up was started in a browser that kept a continuation, so the link asks for that browser's code; the way to the ordinary sign-in is always there
      assert.match(result.url, /\/auth\/approve/);
      assert.match(await text(other.page), /Your email is confirmed/);
      await other.page.locator('[data-testid="approve-escape"]').click();
      await other.page.waitForURL(/\/auth\/sign-in\?reason=confirmed/, { timeout: 30_000 });
      assert.match(await text(other.page), /Your email has been confirmed\. Sign in to continue\./);
      const user = (await db.query("select id from auth.users where email = $1", [email])).rows[0];
      assert.equal(Number((await db.query("select count(*) from private.customer_sessions where user_id = $1", [user.id])).rows[0].count), 0, "no shortcut: no customer session");
      const reused = await newPage();
      try {
        await reused.page.goto(link);
        const again = await settle(reused.page, 3000);
        assert.ok(again.stable && again.count <= 3, JSON.stringify(again));
        assert.match(await text(reused.page), /That link did not work/);
        assert.match(await text(reused.page), /sign in/i);
      } finally {
        await reused.context.close();
      }
    } finally {
      await other.context.close();
    }
  });
});
