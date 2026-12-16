// OFFICIAL SUPABASE STACK TESTS: the customer second step, the enrolment trust boundary, sessions and the staff 24-hour authenticator rule (PLAT-0021). Real Auth (GoTrue), real PostgREST, real Postgres and
// the real mail-testing service (Mailpit): the token's authentication methods (amr), the session records, the factor and challenge records, token refresh and sign-out are the real ones, which the emulator
// can only imitate. The application's own mailer and gateway code run unchanged; only the address of the mail API is pointed at a local forwarder that hands the message to Mailpit.
// The tests skip (never pass vacuously) when no stack is running; the run records how many ran. Run with `npm run real:test` against `supabase start` (Docker) or the CLI's native runtime.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { randomBytes } from "node:crypto";
import { register } from "node:module";
import { after, before, describe, it } from "node:test";
import { jwtClaims, makeApi, makeMail, ownerClient, PASSWORD, readStack, signUpConfirmed, sleep, tokenFromLink, totp, uniqueEmail } from "./stack.mjs";

register("../support/alias-loader.mjs", import.meta.url);
const stack = readStack();
const skip = stack ? false : "the official Supabase local stack is not running (start it as described in supabase/README.md)";
const api = stack ? makeApi(stack) : null;
const mail = stack ? makeMail(stack) : null;
const gatewayPassword = randomBytes(18).toString("hex");
const ORIGIN = "https://example.test";

describe("the official Supabase stack: password-first second step, enrolment authorization, sessions and staff freshness", { skip, timeout: 600_000 }, () => {
  let db, gw, mailer, templates, forwarder, mailEnv;
  const rpc = (name, token, body = {}) => api.call(`/rest/v1/rpc/${name}`, { method: "POST", token, body });
  const customers = (token) => api.call("/rest/v1/customers?select=id", { token });
  const setting = (key, value) => db.query("update private.auth_settings set value = $2::jsonb where key = $1", [key, JSON.stringify(value)]);
  const verifiedAuth = (token) => {
    const c = jwtClaims(token);
    return { userId: c.sub, sessionId: c.session_id, aal: c.aal, amr: c.amr };
  };
  const passwordSession = async (email, password = PASSWORD) => {
    const r = await api.call("/auth/v1/token?grant_type=password", { method: "POST", body: { email, password } });
    assert.equal(r.status, 200, r.text);
    return r.json;
  };
  /** One second step by e-mail, the way the application does it: issue through the server's connection, deliver by the mailer, read it in the mail service, check it with the customer's own token. */
  async function emailStep(email, token, { remember = false } = {}) {
    const started = Date.now() - 1000;
    const issued = await gw.authCall(verifiedAuth(token), "issue_login_code", [remember, null]);
    await mailer.sendSecurityEmail(issued.email, templates.loginCodeEmail(issued.code, ORIGIN), mailEnv);
    const message = await mail.waitFor(email, { subject: "verification code", after: started });
    assert.ok(message, "the verification email reached the mail service");
    const code = /letter-spacing:10px[^>]*>(\d{6})</.exec(message.html)?.[1];
    assert.match(code, /^\d{6}$/);
    assert.equal(code, issued.code, "the delivered code is the issued one");
    return { code, message, issued };
  }
  async function newCustomer() {
    const email = uniqueEmail("second");
    const user = await signUpConfirmed({ api, mail, email });
    const session = await passwordSession(email);
    await setting("customer.second_step_enforced", false);
    assert.equal((await rpc("create_my_customer_profile", session.access_token, { p_full_name: "Second Step Test", p_phone: null, p_email: email, p_preferred_language: "en" })).status, 200);
    await setting("customer.second_step_enforced", true);
    return { ...user, email, session };
  }
  /** Runs one statement as a signed-in identity, the way PostgREST does. */
  async function asIdentity(token, sql) {
    const c = jwtClaims(token);
    await db.query("begin");
    try {
      await db.query("set local role authenticated");
      await db.query("select set_config('request.jwt.claims', $1, true)", [JSON.stringify({ sub: c.sub, role: "authenticated", aal: c.aal, session_id: c.session_id, amr: c.amr })]);
      const r = await db.query(sql);
      await db.query("commit");
      return r.rows[0];
    } catch (error) {
      await db.query("rollback").catch(() => {});
      throw error;
    }
  }
  const factorOf = async (token, label = "t") => {
    const enrol = await api.call("/auth/v1/factors", { method: "POST", token, body: { factor_type: "totp", friendly_name: label, issuer: "M1 test" } });
    assert.equal(enrol.status, 200, enrol.text);
    return enrol.json;
  };
  // The authorization policy answers "permission denied" (SQLSTATE 42501, HTTP 403) and nothing else: any other status would mean something else went wrong.
  const assertRefused = (res, why) => {
    assert.equal(res.status, 403, `${why}: ${res.text}`);
    assert.equal(res.json.code, "42501", why);
    assert.match(res.json.message, /^permission denied/, why);
  };
  /** register: the server records, BEFORE the code is checked, that the challenge belongs to this customer, session and authorized factor (the sign-in flow does exactly this). */
  const verifyFactor = async (token, factor, code = totp(factor.totp?.secret ?? factor.secret), { register = false } = {}) => {
    const ch = await api.call(`/auth/v1/factors/${factor.id}/challenge`, { method: "POST", token, body: {} });
    assert.equal(ch.status, 200, ch.text);
    if (register) await gw.authCall(verifiedAuth(token), "register_challenge", [ch.json.id]);
    const result = await api.call(`/auth/v1/factors/${factor.id}/verify`, { method: "POST", token, body: { challenge_id: ch.json.id, code } });
    result.challengeId = ch.json.id; // the id the database is shown as the proof of this very verification
    return result;
  };

  before(async () => {
    db = await ownerClient(stack);
    await db.query(`alter role m1_staff_gateway login password '${gatewayPassword}'`);
    const url = new URL(stack.dbUrl);
    url.username = "m1_staff_gateway";
    url.password = gatewayPassword;
    process.env.STAFF_GATEWAY_DATABASE_URL = url.toString();
    gw = await import("../../../src/lib/staff/gateway.ts");
    mailer = await import("../../../src/lib/accounts/server/mailer.ts");
    templates = await import("../../../src/lib/accounts/server/email-templates.ts");
    // the mail API of the application, answered locally and handed to the real mail-testing service
    forwarder = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", async () => {
        const m = JSON.parse(body);
        const r = await fetch(`${stack.mailUrl.replace(/\/$/, "")}/api/v1/send`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ From: { Email: "noreply@example.test", Name: "M1 Gaming PCs" }, To: m.to.map((Email) => ({ Email })), Subject: m.subject, HTML: m.html, Text: m.text }),
        });
        res.writeHead(r.ok ? 200 : 502).end("{}");
      });
    });
    await new Promise((r) => forwarder.listen(0, "127.0.0.1", r));
    mailEnv = { RESEND_API_KEY: "local-test-key", AUTH_EMAIL_FROM: "M1 <noreply@example.test>", RESEND_API_URL: `http://127.0.0.1:${forwarder.address().port}` };
  });
  after(async () => {
    await setting("customer.second_step_enforced", false).catch(() => {});
    await setting("staff.mfa_max_age_hours", 0).catch(() => {});
    await db?.query("alter role m1_staff_gateway nologin password null").catch(() => {});
    await db?.end();
    await gw?.closeGateway?.();
    forwarder?.close();
  });

  it("a password session carries the password method, and with only a password it reads nothing and has no authorization", async () => {
    const u = await newCustomer();
    assert.ok(jwtClaims(u.session.access_token).amr.some((a) => a.method === "password"), "the real token lists the password method");
    assert.deepEqual((await customers(u.session.access_token)).json, [], "no customer row before the second step");
    const status = (await rpc("my_auth_status", u.session.access_token)).json;
    assert.deepEqual([status.verified, status.password_authenticated, status.enforced], [false, true, true]);
    assert.notEqual((await rpc("claim_customer_profile", u.session.access_token, { p_code: "ABCDE-12345-FGHIJ-67890" })).status, 200);
    assert.equal((await rpc("verify_login_code", u.session.access_token, { p_code: "000000" })).json.ok, false, "no code was ever issued");
    assert.equal((await api.call("/rest/v1/rpc/auth_issue_login_code", { method: "POST", token: u.session.access_token, body: { p_remember: false, p_ip_hash: null } })).status, 404, "the code-issuing function is not exposed to customers");
  });

  it("password recovery: the recovery session can only choose a password and is never authorized; afterwards every session ends and a new password sign-in still needs the second step", async () => {
    const u = await newCustomer();
    const started = Date.now() - 1000;
    await api.call("/auth/v1/recover?redirect_to=" + encodeURIComponent("http://localhost:3000/auth/confirm?next=%2Fauth%2Freset-password"), { method: "POST", body: { email: u.email } });
    const message = await mail.waitFor(u.email, { after: started, subject: "Reset" });
    assert.ok(message, "the recovery email arrived");
    const { token_hash } = tokenFromLink(message.links.find((l) => l.includes("token_hash=")));
    const verified = await api.call("/auth/v1/verify", { method: "POST", body: { type: "recovery", token_hash } });
    assert.equal(verified.status, 200, verified.text);
    const token = verified.json.access_token;
    assert.ok(!jwtClaims(token).amr.some((a) => a.method === "password"), "a recovery session has no password method");
    assert.deepEqual((await customers(token)).json, []);
    const status = (await rpc("my_auth_status", token)).json;
    assert.deepEqual([status.verified, status.password_authenticated], [false, false]);
    assert.notEqual((await rpc("verify_login_code", token, { p_code: "123456" })).status, 200, "refused outright, not answered as an invalid code");
    await assert.rejects(gw.authCall(verifiedAuth(token), "issue_login_code", [false, null]), "no code can be issued to a recovery session");
    assertRefused(await rpc("complete_totp_login", token, { p_challenge: "00000000-0000-4000-8000-000000000000", p_remember: true }), "a recovery session cannot complete a sign-in");
    // the new password is set, every session of the account ends (as the application's reset action does), and the old tokens no longer read anything
    const changed = await api.call("/auth/v1/user", { method: "PUT", token, body: { password: "Another-synthetic-passphrase-2" } });
    assert.equal(changed.status, 200, changed.text);
    assert.equal((await api.call("/auth/v1/logout?scope=global", { method: "POST", token })).status, 204);
    assert.deepEqual((await customers(u.session.access_token)).json, [], "the earlier password session is gone");
    const again = await passwordSession(u.email, "Another-synthetic-passphrase-2");
    assert.deepEqual((await customers(again.access_token)).json, [], "signing in again with the new password still needs the second step");
  });

  it("customer e-mail OTP: delivered through the mail service, authorizes for 7 days (30 with Remember me), one use, wrong codes refused, refresh keeps the deadline, sign-out ends it", async () => {
    const u = await newCustomer();
    const t = u.session.access_token;
    const { code, message } = await emailStep(u.email, t);
    assert.equal(message.subject, "Your M1 Gaming PCs verification code");
    assert.match(message.html, /expires in 10 minutes/);
    assert.ok(!message.links.some((l) => l.includes(code)), "the code is not in any link");
    const wrong = code === "999999" ? "999998" : "999999";
    assert.equal((await rpc("verify_login_code", t, { p_code: wrong })).json.reason, "invalid");
    assert.deepEqual((await customers(t)).json, [], "a wrong code opens nothing");
    const ok = await rpc("verify_login_code", t, { p_code: code });
    assert.equal(ok.json.ok, true, ok.text);
    assert.equal((await customers(t)).json.length, 1, "the customer's own record, after the second step");
    const status = (await rpc("my_auth_status", t)).json;
    const hours = (new Date(status.expires_at).getTime() - Date.now()) / 3_600_000;
    assert.ok(hours > 167.9 && hours <= 168.01, `7 days (${hours} h)`);
    // refresh: a new access token for the same session; the deadline is the same
    const refreshed = await api.call("/auth/v1/token?grant_type=refresh_token", { method: "POST", body: { refresh_token: u.session.refresh_token } });
    assert.equal(refreshed.status, 200, refreshed.text);
    assert.equal(jwtClaims(refreshed.json.access_token).session_id, jwtClaims(t).session_id);
    const after = (await rpc("my_auth_status", refreshed.json.access_token)).json;
    assert.equal(after.expires_at, status.expires_at, "a token refresh never moves the deadline");
    assert.equal((await customers(refreshed.json.access_token)).json.length, 1);
    // the code was used once
    assert.equal((await rpc("verify_login_code", t, { p_code: code })).json.already, true, "the session is already authorized; the used code is not an extra key");
    // Remember me: 30 days
    const r = await newCustomer();
    const second = await emailStep(r.email, r.session.access_token, { remember: true });
    assert.equal((await rpc("verify_login_code", r.session.access_token, { p_code: second.code })).json.ok, true);
    const rhours = (new Date((await rpc("my_auth_status", r.session.access_token)).json.expires_at).getTime() - Date.now()) / 3_600_000;
    assert.ok(rhours > 719.9 && rhours <= 720.01, `30 days (${rhours} h)`);
    // sign-out ends the authorization at once, although the access token has not expired
    assert.equal((await api.call("/auth/v1/logout", { method: "POST", token: refreshed.json.access_token })).status, 204);
    assert.deepEqual((await customers(refreshed.json.access_token)).json, [], "the auth service no longer holds the session");
  });

  it("enrolment trust boundary: a factor made and verified directly by a password-only session never authorizes a sign-in", async () => {
    const u = await newCustomer();
    const bearer = u.session.access_token;
    const factor = await factorOf(bearer, "attacker");
    const verify = await verifyFactor(bearer, factor);
    assert.equal(verify.status, 200, verify.text);
    const aal2 = verify.json.access_token;
    const claims = jwtClaims(aal2);
    assert.equal(claims.aal, "aal2");
    assert.ok(claims.amr.some((a) => a.method === "totp") && claims.amr.some((a) => a.method === "password"));
    assertRefused(await rpc("complete_totp_login", aal2, { p_challenge: verify.challengeId, p_remember: false }), "aal2 with a genuine code of a self-made factor is still not authorization");
    // the server cannot register that challenge for the sign-in either: its factor was never authorized through our enrolment
    await assert.rejects(gw.authCall(verifiedAuth(aal2), "register_challenge", [verify.challengeId]));
    assert.deepEqual((await customers(aal2)).json, []);
    const status = (await rpc("my_auth_status", aal2)).json;
    assert.deepEqual([status.verified, status.authenticator_enabled, status.unrecognized_authenticator], [false, false, true]);
    // the enrolment functions refuse it as well, with a fresh password mark and the right factor
    await assert.rejects(gw.authCall(verifiedAuth(aal2), "mark_reauth"), "an unauthorized session cannot even record a password confirmation");
    const other = await factorOf(aal2, "second");
    await assert.rejects(gw.authCall(verifiedAuth(aal2), "begin_factor", [other.id]));
    await assert.rejects(gw.authCall(verifiedAuth(aal2), "authorize_factor", [factor.id]));
  });

  it("legitimate enrolment and later sign-in: begun and activated through our functions by a verified session after a password confirmation; a new password sign-in then needs the authenticator; 7 days, refresh keeps the deadline, revocation and sign-out end it", async () => {
    const u = await newCustomer();
    const t1 = u.session.access_token;
    const { code } = await emailStep(u.email, t1);
    assert.equal((await rpc("verify_login_code", t1, { p_code: code })).json.ok, true);
    // the enrolment, as the Security page does it
    await assert.rejects(gw.authCall(verifiedAuth(t1), "begin_factor", ["00000000-0000-4000-8000-000000000000"]), "no begin without a password confirmation");
    await gw.authCall(verifiedAuth(t1), "mark_reauth");
    const factor = await factorOf(t1, "mine");
    await gw.authCall(verifiedAuth(t1), "begin_factor", [factor.id]);
    assert.equal((await rpc("my_auth_status", t1)).json.authenticator_enabled, false, "not enabled before the first code");
    const first = await verifyFactor(t1, factor);
    assert.equal(first.status, 200, first.text);
    await gw.authCall(verifiedAuth(first.json.access_token), "authorize_factor", [factor.id]);
    const enabled = (await rpc("my_auth_status", first.json.access_token)).json;
    assert.deepEqual([enabled.authenticator_enabled, enabled.authorized_factor_id], [true, factor.id]);
    // a later password sign-in on another device: nothing opens until the authenticator is verified
    await sleep(31_000); // the next time step: a code is accepted once
    const s2 = await passwordSession(u.email);
    assert.deepEqual((await customers(s2.access_token)).json, []);
    const verify2 = await verifyFactor(s2.access_token, factor, totp(factor.totp.secret), { register: true });
    assert.equal(verify2.status, 200, verify2.text);
    const aal2 = verify2.json.access_token;
    assert.deepEqual((await customers(aal2)).json, [], "aal2 alone is not authorization");
    // a second password-only session of the same account: the auth service itself refuses it a factor of its own (an account that has one cannot enrol another below aal2); it can open and own a
    // challenge of its own, but it cannot take this session's challenge, nor use it, and the refusals are the authorization policy's
    const other = await passwordSession(u.email);
    assert.equal((await api.call("/auth/v1/factors", { method: "POST", token: other.access_token, body: { factor_type: "totp", friendly_name: "rogue", issuer: "M1 test" } })).status, 403);
    const otherChallenge = await api.call(`/auth/v1/factors/${factor.id}/challenge`, { method: "POST", token: other.access_token, body: {} });
    assert.equal(otherChallenge.status, 200, otherChallenge.text);
    await gw.authCall(verifiedAuth(other.access_token), "register_challenge", [otherChallenge.json.id]);
    await assert.rejects(gw.authCall(verifiedAuth(other.access_token), "register_challenge", [verify2.challengeId]), "the first session already owns its challenge");
    await assert.rejects(gw.authCall(verifiedAuth(s2.access_token), "register_challenge", [otherChallenge.json.id]), "and the other session owns its own");
    for (const id of ["11111111-1111-4111-8111-111111111111", verify2.challengeId, otherChallenge.json.id]) {
      assertRefused(await rpc("complete_totp_login", other.access_token, { p_challenge: id, p_remember: false }), `the other session must not complete with ${id}`);
    }
    assert.deepEqual((await customers(other.access_token)).json, [], "the other session still reads nothing");
    const done = await rpc("complete_totp_login", aal2, { p_challenge: verify2.challengeId, p_remember: false });
    assert.equal(done.status, 200, done.text);
    assertRefused(await rpc("complete_totp_login", aal2, { p_challenge: verify2.challengeId, p_remember: false }), "a verification is spent once");
    assert.equal((await customers(aal2)).json.length, 1);
    const st = (await rpc("my_auth_status", aal2)).json;
    const hours = (new Date(st.expires_at).getTime() - Date.now()) / 3_600_000;
    assert.ok(st.method === "totp" && hours > 167.9 && hours <= 168.01, `7 days by authenticator (${hours} h)`);
    const refreshed = await api.call("/auth/v1/token?grant_type=refresh_token", { method: "POST", body: { refresh_token: verify2.json.refresh_token } });
    assert.equal(refreshed.status, 200, refreshed.text);
    assert.equal((await rpc("my_auth_status", refreshed.json.access_token)).json.expires_at, st.expires_at, "a token refresh never moves the deadline");
    // customer isolation from staff privileges (the real token, aal2)
    const isolation = await asIdentity(refreshed.json.access_token, "select private.is_staff() as staff, private.has_permission('orders.read') as read, private.has_permission('expenses.manage') as owner");
    assert.deepEqual(isolation, { staff: false, read: false, owner: false });
    // removal through our functions: the factor goes (the auth service allows it from a session that used it), its authorization is revoked, and the sign-in that used it loses access
    await gw.authCall(verifiedAuth(aal2), "mark_reauth");
    await sleep(31_000);
    const again = await verifyFactor(aal2, factor, totp(factor.totp.secret));
    assert.equal(again.status, 200, again.text);
    const removed = await api.call(`/auth/v1/factors/${factor.id}`, { method: "DELETE", token: again.json.access_token });
    assert.equal(removed.status, 200, removed.text);
    await gw.authCall(verifiedAuth(again.json.access_token), "revoke_factor", [factor.id]);
    assert.deepEqual((await rpc("my_auth_status", t1)).json.authenticator_enabled, false);
    // sign-out ends the authorization
    await api.call("/auth/v1/logout", { method: "POST", token: again.json.access_token });
    assert.deepEqual((await customers(again.json.access_token)).json, []);
  });

  it("staff authenticator freshness on the real service: the record of the authenticator verification is renewed by a new verification and NOT by a token refresh, and the 24-hour rule follows it", async () => {
    const email = uniqueEmail("owner");
    const o = await signUpConfirmed({ api, mail, email });
    await db.query("insert into private.staff_members (user_id, role_code, display_name, is_active) values ($1, 'owner', 'Owner (test)', true)", [o.userId]);
    const factor = await factorOf(o.session.access_token, "staff");
    const v = await verifyFactor(o.session.access_token, factor);
    assert.equal(v.status, 200, v.text);
    let token = v.json.access_token;
    const sid = jwtClaims(token).session_id;
    const record = async () => (await db.query("select updated_at from auth.mfa_amr_claims where session_id = $1 and authentication_method = 'totp'", [sid])).rows[0]?.updated_at;
    const allowed = async (t) => (await asIdentity(t, "select private.has_permission('orders.read') as ok")).ok;
    assert.ok(await record(), "the real service records the authenticator verification of the session");
    await setting("staff.mfa_max_age_hours", 24);
    try {
      assert.equal(await allowed(token), true, "a verification from a moment ago is fresh");
      // time passes (the record is aged in this DISPOSABLE stack to simulate it): the rule closes
      await db.query("update auth.mfa_amr_claims set updated_at = now() - interval '25 hours' where session_id = $1 and authentication_method = 'totp'", [sid]);
      assert.equal(await allowed(token), false, "older than 24 hours: not enough");
      assert.equal((await gw.authCall(verifiedAuth(token), "staff_mfa_fresh")), false, "the gateway statement the application asks says so, so the second-step page is shown again");
      // a token refresh does not renew it
      const refreshed = await api.call("/auth/v1/token?grant_type=refresh_token", { method: "POST", body: { refresh_token: v.json.refresh_token } });
      assert.equal(refreshed.status, 200, refreshed.text);
      token = refreshed.json.access_token;
      assert.equal(jwtClaims(token).session_id, sid);
      assert.equal(await allowed(token), false, "a refresh did not renew the verification");
      const aged = await record();
      assert.ok(Date.now() - new Date(aged).getTime() > 24 * 3_600_000);
      // a new verification of the same session (the next time step) renews it
      await sleep(31_000);
      const again = await verifyFactor(token, factor);
      assert.equal(again.status, 200, again.text);
      assert.ok(Date.now() - new Date(await record()).getTime() < 120_000, "a new authenticator verification renewed the record");
      assert.equal(await allowed(again.json.access_token), true, "fresh again");
      assert.equal(await gw.authCall(verifiedAuth(again.json.access_token), "staff_mfa_fresh"), true);
    } finally {
      await setting("staff.mfa_max_age_hours", 0);
    }
    assert.equal(await allowed(token), true, "with the rule off, nothing changed for staff");
  });
});
