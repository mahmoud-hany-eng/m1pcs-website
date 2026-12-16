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
  async function signIn(page, user, { remember = false } = {}) {
    await page.goto(`${site.base}/auth/sign-in`);
    await page.fill("#signin-email", user.email);
    await page.fill("#signin-password", user.password);
    if (remember) await page.check("#signin-remember");
    await page.locator("form button[type=submit]").first().click();
    await page.waitForURL(/\/auth\/verify/, { timeout: 30_000 });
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
      assert.doesNotMatch(await text(page), /Scan this code/, "the QR code needs the password again first");
      await page.fill("#sec-password", user.password);
      await page.getByRole("button", { name: "Confirm password" }).click();
      await page.locator('[data-testid="setup-authenticator"]').waitFor({ timeout: 30_000 });
      await page.locator('[data-testid="setup-authenticator"]').click();
      await page.locator('[data-testid="manual-key"]').waitFor({ timeout: 30_000 });
      const secret = (await page.locator('[data-testid="manual-key"]').innerText()).trim();
      assert.ok(await page.locator('img[alt="QR code for your authenticator app"]').count());
      await page.fill("#setup-code", totp(secret));
      await page.getByRole("button", { name: "Verify", exact: true }).click();
      await page.waitForURL(/\/account$/, { timeout: 30_000 });
      const factor = (await db.query("select authorized_at is not null as authorized from private.customer_factors where user_id = $1", [user.userId])).rows;
      assert.deepEqual(factor, [{ authorized: true }]);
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
        await second.page.fill("#authenticator-code", totp(secret));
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
});
