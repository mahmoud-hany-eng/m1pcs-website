// PLAT-0021: the pure rules of the customer second step: the verification email, the code format, the masked address, the cookie lifetime limit, and the mail sender that fails closed. No database, no real email.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { describe, it } from "node:test";
import { register } from "node:module";
register("./support/alias-loader.mjs", import.meta.url);
const { loginCodeEmail, securityNoticeEmail } = await import("../../src/lib/accounts/server/email-templates.ts");
const second = await import("../../src/lib/accounts/shared/second-step.ts");
const cookies = await import("../../src/lib/accounts/shared/cookies.ts");
const outcome = await import("../../src/lib/accounts/shared/security-outcome.ts");

describe("the verification email (PLAT-0021)", () => {
  const mail = loginCodeEmail("482913");
  it("has the required subject, the logo, a dark card, a white heading, light-grey text and a prominent gold code", () => {
    assert.equal(mail.subject, "Your M1 Gaming PCs verification code");
    assert.ok(mail.html.includes('src="https://monepcs.qa/logo.png" alt="M1 Gaming PCs"'), "the logo from the public site, with a text alternative");
    assert.ok(mail.html.includes("linear-gradient(#16161d,#16161d)") && mail.html.includes("linear-gradient(#0b0b0f,#0b0b0f)"), "gradient surfaces stay dark in apps that recolour plain backgrounds");
    assert.ok(/<h1[^>]*color:#ffffff[^>]*>Verify your sign-in<\/h1>/.test(mail.html));
    assert.ok(mail.html.includes("color:#e5e7eb"), "readable light-grey text");
    assert.ok(/color:#f3c542[^>]*>482913<\/span>/.test(mail.html), "the code in gold");
    assert.ok(/font-size:34px/.test(mail.html), "prominent");
  });
  it("carries the ten-minute notice, the do-not-share warning, the ignore instruction, the website link and the footer", () => {
    assert.match(mail.html, /expires in 10 minutes/);
    assert.match(mail.html, /Never share this code/);
    assert.match(mail.html, /did not try to sign in, ignore this email/);
    assert.match(mail.html, /href="https:\/\/monepcs\.qa"/);
    assert.match(mail.html, /This is an automated message/);
    assert.ok(!/vercel\.app|localhost/.test(mail.html), "nothing points at a deployment");
    assert.match(mail.text, /482913/);
  });
  it("reuses the confirmation email's colour compatibility: explicit backgrounds on every cell and the colour-scheme hints", () => {
    assert.ok(mail.html.includes('name="color-scheme" content="light only"') && mail.html.includes("bgcolor=\"#16161d\""));
    const cells = mail.html.match(/<td /g)?.length ?? 0;
    const backgrounds = mail.html.match(/<td [^>]*bgcolor=/g)?.length ?? 0;
    assert.equal(backgrounds, cells, "every cell names its background");
  });
  it("never puts the code in a link, the subject or the preview text, and refuses anything but six digits", () => {
    assert.ok(!mail.subject.includes("482913"));
    assert.ok(!/href="[^"]*482913/.test(mail.html));
    assert.ok(!/display:none[^>]*>[^<]*482913/.test(mail.html));
    for (const bad of ["12345", "1234567", "12345a", "", "<script>"]) assert.throws(() => loginCodeEmail(bad), RangeError);
  });
  it("the three notices carry no code, no link except the site, and say what to do if it was not the customer", () => {
    for (const kind of ["authenticator_enabled", "authenticator_removed", "authenticator_replaced"]) {
      const n = securityNoticeEmail(kind);
      assert.ok(n.subject.includes("authenticator app"), kind);
      assert.match(n.html, /change your password now/);
      assert.ok(!/\b[0-9]{6}\b/.test(n.html), "no digits that look like a code");
      assert.deepEqual([...n.html.matchAll(/href="([^"]+)"/g)].map((m) => m[1]), ["https://monepcs.qa"]);
    }
  });
});

describe("the code, the address and the cookie lifetime (PLAT-0021)", () => {
  it("accepts exactly six digits (pasted with spaces or dashes too) and nothing else", () => {
    assert.equal(second.normalizeCode("123456"), "123456");
    assert.equal(second.normalizeCode(" 123 456 "), "123456");
    assert.equal(second.normalizeCode("123-456"), "123456");
    for (const bad of ["12345", "1234567", "12345a", "", null, undefined, 123456, "１２３４５６", "a".repeat(100)]) assert.equal(second.normalizeCode(bad), null, String(bad));
  });
  it("masks the address", () => {
    assert.equal(second.maskEmail("customer@example.com"), "cu******@example.com");
    assert.match(second.maskEmail("ab@example.com"), /^a\*{3}@example\.com$/);
    assert.equal(second.maskEmail(null), "your email address");
    assert.ok(!second.maskEmail("longcustomername@example.com").includes("customername"));
  });
  it("the cookies never outlive the authorized session: the deadline caps them, an hour while the second step is pending, 30 days at most, and a forged value cannot lengthen them", () => {
    const now = Date.UTC(2026, 11, 15) ;
    const sec = (d) => String(Math.floor(now / 1000) + d);
    assert.equal(second.sessionCookieCapSeconds(sec(7 * 86400), true, now), 7 * 86400, "a 7-day session");
    assert.equal(second.sessionCookieCapSeconds(sec(30 * 86400), true, now), 30 * 86400, "a remembered session");
    assert.equal(second.sessionCookieCapSeconds(sec(86400), true, now), 86400, "the last day");
    assert.equal(second.sessionCookieCapSeconds(sec(365 * 86400), true, now), 30 * 86400, "a forged long deadline is still capped at 30 days");
    assert.equal(second.sessionCookieCapSeconds(sec(-5), true, now), 1, "past: the cookie dies at once");
    assert.equal(second.sessionCookieCapSeconds(undefined, true, now), 3600, "pending: an hour");
    assert.equal(second.sessionCookieCapSeconds("garbage", true, now), 3600);
    assert.equal(second.sessionCookieCapSeconds(undefined, false, now), 30 * 86400, "switched off: as before");
  });
  it("hardened cookies stay HttpOnly, Secure, SameSite=Lax, host-only, and are limited to the cap; deleting still deletes", () => {
    const o = cookies.hardenCookieOptions({ maxAge: 400 * 86400, domain: "example.test", httpOnly: false }, true, 7 * 86400);
    assert.deepEqual([o.httpOnly, o.secure, o.sameSite, o.path, o.maxAge, o.domain], [true, true, "lax", "/", 7 * 86400, undefined]);
    assert.equal(cookies.hardenCookieOptions({ maxAge: 0 }, true, 100).maxAge, 0);
    assert.equal(cookies.hardenCookieOptions({}, true).maxAge, 30 * 86400);
  });
  it("the application switch is on only for the exact value", () => {
    assert.equal(second.isSecondStepEnforced({ CUSTOMER_SECOND_STEP: "on" }), true);
    for (const v of [undefined, "", "true", "1", "ON", "off"]) assert.equal(second.isSecondStepEnforced({ CUSTOMER_SECOND_STEP: v }), false, String(v));
  });
});

describe("the mail sender fails closed (PLAT-0021)", () => {
  // The mailer imports "server-only", which only the framework resolves; the test loader stubs it (see support/alias-loader.mjs).
  it("with no key, an unreachable service or a refusal it throws, and with a working service it sends exactly one message to the account's address", async () => {
    const { sendSecurityEmail, EmailDeliveryError, readMailConfig } = await import("../../src/lib/accounts/server/mailer.ts");
    const msg = loginCodeEmail("123456");
    await assert.rejects(sendSecurityEmail("a@example.test", msg, {}), EmailDeliveryError);
    assert.equal(readMailConfig({ RESEND_API_KEY: "k" }), null, "a sender address is needed too");
    const received = [];
    let status = 200;
    const server = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        received.push({ url: req.url, auth: req.headers.authorization, body: JSON.parse(body) });
        res.writeHead(status).end("{}");
      });
    });
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    const env = { RESEND_API_KEY: "test-key", AUTH_EMAIL_FROM: "M1 <noreply@example.test>", RESEND_API_URL: `http://127.0.0.1:${server.address().port}` };
    try {
      await sendSecurityEmail("customer@example.test", msg, env);
      assert.equal(received.length, 1);
      assert.deepEqual([received[0].url, received[0].auth, received[0].body.to, received[0].body.subject], ["/emails", "Bearer test-key", ["customer@example.test"], "Your M1 Gaming PCs verification code"]);
      status = 500;
      await assert.rejects(sendSecurityEmail("customer@example.test", msg, env), EmailDeliveryError);
      await assert.rejects(sendSecurityEmail("not-an-address", msg, env), EmailDeliveryError);
      assert.equal(received.length, 2, "an invalid address is refused before anything is sent");
    } finally {
      server.close();
    }
    await assert.rejects(sendSecurityEmail("customer@example.test", msg, { ...env, RESEND_API_URL: "http://127.0.0.1:1" }), EmailDeliveryError, "unreachable");
  });
});

describe("the mail sender tells an operator WHY it failed, and nothing else (PLAT-0021-B)", () => {
  it("categories: missing settings, provider rejection, rate limit, provider outage, network, and acceptance; the log never holds the address, the key, the code or the message", async () => {
    const { sendSecurityEmail, EmailDeliveryError, classifyMailStatus, missingMailSettings } = await import("../../src/lib/accounts/server/mailer.ts");
    const msg = loginCodeEmail("654321");
    const lines = [];
    const realError = console.error;
    const realInfo = console.info;
    console.error = (...a) => lines.push(a.join(" "));
    console.info = (...a) => lines.push(a.join(" "));
    let reply = { status: 200, body: { id: "msg_123abc" } };
    const server = createServer((req, res) => {
      req.resume();
      req.on("end", () => res.writeHead(reply.status, { "content-type": "application/json" }).end(JSON.stringify(reply.body)));
    });
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    const env = { RESEND_API_KEY: "re_SECRETKEYVALUE12345", AUTH_EMAIL_FROM: "M1 <noreply@example.test>", RESEND_API_URL: `http://127.0.0.1:${server.address().port}` };
    const categoryOf = async (e) => {
      try {
        await sendSecurityEmail("private.person@example.test", msg, e);
        return "accepted";
      } catch (error) {
        assert.ok(error instanceof EmailDeliveryError);
        return error.category;
      }
    };
    try {
      assert.deepEqual(missingMailSettings({ RESEND_API_KEY: "x" }), ["AUTH_EMAIL_FROM"]);
      assert.equal(await categoryOf({}), "missing_config");
      assert.equal(await categoryOf({ ...env, AUTH_EMAIL_FROM: "" }), "missing_config");
      assert.equal(await categoryOf(env), "accepted");
      reply = { status: 401, body: { name: "invalid_api_key", message: "API key is invalid re_SECRETKEYVALUE12345" } };
      assert.equal(await categoryOf(env), "rejected");
      reply = { status: 403, body: { name: "restricted_api_key", message: "x" } };
      assert.equal(await categoryOf(env), "rejected");
      reply = { status: 429, body: { name: "rate_limit_exceeded" } };
      assert.equal(await categoryOf(env), "rate_limited");
      reply = { status: 503, body: {} };
      assert.equal(await categoryOf(env), "provider_unavailable");
      assert.equal(await categoryOf({ ...env, RESEND_API_URL: "http://127.0.0.1:1" }), "network");
      assert.deepEqual([classifyMailStatus(422), classifyMailStatus(429), classifyMailStatus(500)], ["rejected", "rate_limited", "provider_unavailable"]);
    } finally {
      server.close();
      console.error = realError;
      console.info = realInfo;
    }
    const log = lines.join("\n");
    assert.match(log, /provider accepted status=200 provider_error=none id=msg_123abc/);
    assert.match(log, /send failed \(rejected\) status=401 provider_error=invalid_api_key/);
    assert.match(log, /send failed \(rejected\) status=403 provider_error=restricted_api_key/);
    assert.match(log, /send failed \(rate_limited\) status=429/);
    assert.match(log, /send failed \(provider_unavailable\) status=503/);
    assert.match(log, /send failed \(network\) status=none/);
    assert.match(log, /send failed \(missing_config\) missing=RESEND_API_KEY,AUTH_EMAIL_FROM/);
    assert.ok(!/private\.person|example\.test|SECRETKEY|re_|654321|Bearer|verification code/i.test(log.replace(/missing=RESEND_API_KEY,AUTH_EMAIL_FROM/g, "")), log);
  });
});

describe("what the Security page says after a change (PLAT-0021)", () => {
  const ok = async () => ({ error: null });
  const bad = async () => ({ error: { message: "secret detail the customer must never see" } });
  const sent = async () => undefined;
  const refused = async () => {
    throw new Error("smtp credential or address detail");
  };
  const run = (steps) => outcome.runAftermath({ signOutOthers: ok, revokeAuthorization: ok, sendNotice: sent, ...steps });

  it("everything done: it says so", async () => {
    const a = await run({});
    assert.deepEqual(a, { othersSignedOut: true, notified: true });
    const m = outcome.aftermathMessage("Your authenticator app is set up.", a);
    assert.equal(m.complete, true);
    assert.match(m.message, /other devices were signed out, and we sent a notice/);
  });
  it("a notice that was not accepted is never reported as sent, while the change and the sign-outs are", async () => {
    const a = await run({ sendNotice: refused });
    assert.deepEqual(a, { othersSignedOut: true, notified: false });
    const m = outcome.aftermathMessage("Your authenticator app was removed.", a);
    assert.equal(m.complete, false);
    assert.match(m.message, /^Your authenticator app was removed\. Your other devices were signed out\. We could not send the notice email\.$/);
    assert.ok(!/sent a notice/.test(m.message));
  });
  it("a failed sign-out of the other devices, at the auth service or in the database, is never reported as done, and the advice is to change the password", async () => {
    for (const steps of [{ signOutOthers: bad }, { revokeAuthorization: bad }, { signOutOthers: async () => { throw new Error("network"); } }, { revokeAuthorization: async () => { throw new Error("network"); } }]) {
      const a = await run(steps);
      assert.equal(a.othersSignedOut, false);
      const m = outcome.aftermathMessage("Your authenticator app is set up.", a);
      assert.equal(m.complete, false);
      assert.match(m.message, /could not confirm that your other devices were signed out/);
      assert.match(m.message, /change your password/);
      assert.match(m.message, /We sent a notice to your email address\./, "the notice was still sent and is reported");
      assert.ok(!/signed out, and we sent/.test(m.message));
    }
  });
  it("every step runs even when another failed (a failed notice must not skip the revocation, nor the reverse)", async () => {
    const calls = [];
    await outcome.runAftermath({
      signOutOthers: async () => { calls.push("auth"); return { error: { message: "x" } }; },
      revokeAuthorization: async () => { calls.push("db"); return { error: null }; },
      sendNotice: async () => { calls.push("mail"); throw new Error("x"); },
    });
    assert.deepEqual(calls, ["auth", "db", "mail"]);
  });
  it("no message carries an error text, an address, a code or a secret", async () => {
    const a = await run({ signOutOthers: bad, sendNotice: refused, revokeAuthorization: bad });
    const m = outcome.aftermathMessage("Your authenticator app was removed.", a).message;
    assert.deepEqual(a, { othersSignedOut: false, notified: false });
    assert.ok(!/secret|credential|smtp|@|[0-9]{6}/i.test(m), m);
  });
  it("removing the authenticator: a failed revocation of its record is retried once, then reported plainly, never hidden and never as a full success", async () => {
    let tries = 0;
    assert.equal(await outcome.succeedsWithin(async () => { tries += 1; if (tries === 1) throw new Error("db detail"); }), true, "the retry succeeds");
    assert.equal(tries, 2);
    tries = 0;
    assert.equal(await outcome.succeedsWithin(async () => { tries += 1; throw new Error("db detail"); }), false);
    assert.equal(tries, 2, "exactly two attempts");
    for (const [steps, devices] of [[{}, /Your other devices were signed out\./], [{ signOutOthers: bad }, /could not confirm that your other devices were signed out[^]*change your password/]]) {
      const a = { ...(await run(steps)), factorRecordRevoked: false };
      const m = outcome.aftermathMessage("Your authenticator app was removed.", a);
      assert.equal(m.complete, false);
      assert.match(m.message, /can no longer be used to sign in, but we could not finish tidying its record/);
      assert.match(m.message, devices);
      assert.match(m.message, /contact support/);
      assert.ok(!/db detail|secret|@|[0-9]{6}/i.test(m.message), m.message);
    }
    // success of the record keeps the ordinary messages
    assert.equal(outcome.aftermathMessage("Your authenticator app was removed.", { ...(await run({})), factorRecordRevoked: true }).complete, true);
  });
});

describe("the sign-up resend pause (PLAT-0022)", () => {
  it("reads the auth service's own wording, formats mm:ss, and counts from the last send", async () => {
    const signup = await import("../../src/lib/accounts/shared/signup.ts");
    assert.equal(signup.parseCooldownSeconds("For security purposes, you can only request this after 45 seconds."), 45);
    assert.equal(signup.parseCooldownSeconds("for security purposes, you can only request this after 1 second."), 1);
    for (const other of ["email rate limit exceeded", "Too many requests", "", null, undefined, "after 99999 seconds"]) assert.equal(signup.parseCooldownSeconds(other), null, String(other));
    assert.equal(signup.parseCooldownSeconds("For security purposes, you can only request this after 0 seconds."), 0, "the service sometimes does not know the remainder");
    assert.deepEqual([signup.pauseSeconds(0), signup.pauseSeconds(45)], [60, 45]);
    assert.equal(signup.formatCountdown(45), "00:45");
    assert.equal(signup.formatCountdown(125), "02:05");
    assert.equal(signup.formatCountdown(-3), "00:00");
    assert.equal(signup.secondsLeft(1_000, 1_000), 60);
    assert.equal(signup.secondsLeft(1_000, 31_000), 30);
    assert.equal(signup.secondsLeft(1_000, 61_000), 0);
    assert.equal(signup.secondsLeft(1_000, 500_000), 0);
  });
});
