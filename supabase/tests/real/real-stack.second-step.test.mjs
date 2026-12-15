// OFFICIAL SUPABASE LOCAL STACK TESTS: the customer second step and the session policy (PLAT-0021). Real Auth (GoTrue), real PostgREST, real Postgres: the authentication-method claim (amr), the auth service's own
// session and verification records, token refresh, sign-out and the authenticator are the real ones, which the emulator can only imitate. The tests skip (never pass vacuously) when no stack is running.
// NOT RUN in the environment where this release was prepared (no Docker daemon): they must be run on the DEV machine before the hosted release (npm run real:test).
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { jwtClaims, makeApi, makeMail, ownerClient, PASSWORD, readStack, signUpConfirmed, sleep, tokenFromLink, totp, uniqueEmail } from "./stack.mjs";

const stack = readStack();
const skip = stack ? false : "the official Supabase local stack is not running (start it as described in supabase/README.md)";
const api = stack ? makeApi(stack) : null;
const mail = stack ? makeMail(stack) : null;

describe("the official Supabase local stack: password-first second step, sessions and the authenticator", { skip, timeout: 300_000 }, () => {
  let db;
  const rpc = (name, token, body = {}) => api.call(`/rest/v1/rpc/${name}`, { method: "POST", token, body });
  const customers = (token) => api.call("/rest/v1/customers?select=id", { token });
  const passwordSession = async (email, password = PASSWORD) => {
    const r = await api.call("/auth/v1/token?grant_type=password", { method: "POST", body: { email, password } });
    assert.equal(r.status, 200, r.text);
    return r.json;
  };
  async function newCustomer() {
    const email = uniqueEmail("second");
    const user = await signUpConfirmed({ api, mail, email });
    const session = await passwordSession(email);
    // the profile is created while enforcement is still off (the way an existing customer already has one)
    await db.query("update private.auth_settings set value = 'false'::jsonb where key = 'customer.second_step_enforced'");
    assert.equal((await rpc("create_my_customer_profile", session.access_token, { p_full_name: "Second Step Test", p_phone: null, p_email: email, p_preferred_language: "en" })).status, 200);
    await db.query("update private.auth_settings set value = 'true'::jsonb where key = 'customer.second_step_enforced'");
    return { ...user, email, session };
  }
  before(async () => {
    db = await ownerClient(stack);
  });
  after(async () => {
    await db?.query("update private.auth_settings set value = 'false'::jsonb where key = 'customer.second_step_enforced'").catch(() => {});
    await db?.end();
  });

  it("a password session carries the password method, and with only a password it reads nothing and has no authorization", async () => {
    const u = await newCustomer();
    const claims = jwtClaims(u.session.access_token);
    assert.ok(claims.amr.some((a) => a.method === "password"), "the real token lists the password method");
    assert.deepEqual((await customers(u.session.access_token)).json, [], "no customer row before the second step");
    const status = (await rpc("my_auth_status", u.session.access_token)).json;
    assert.deepEqual([status.verified, status.password_authenticated, status.enforced], [false, true, true]);
    assert.notEqual((await rpc("claim_customer_profile", u.session.access_token, { p_code: "ABCDE-12345-FGHIJ-67890" })).status, 200, "the customer functions refuse a password-only session");
    assert.equal((await rpc("verify_login_code", u.session.access_token, { p_code: "000000" })).json.ok, false, "no code was ever issued");
    assert.equal((await api.call("/rest/v1/rpc/auth_issue_login_code", { method: "POST", token: u.session.access_token, body: { p_remember: false, p_ip_hash: null } })).status, 404, "the code-issuing function is not exposed to customers");
  });

  it("a session that did not begin with the password (a recovery link) can never be authorized", async () => {
    const u = await newCustomer();
    const started = Date.now() - 1000;
    await api.call("/auth/v1/recover?redirect_to=" + encodeURIComponent("http://localhost:3000/auth/confirm?next=%2Fauth%2Freset-password"), { method: "POST", body: { email: u.email } });
    const message = await mail.waitFor(u.email, { after: started });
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
    assert.notEqual((await rpc("complete_totp_login", token, { p_remember: true })).status, 200);
  });

  it("the authenticator: enrol and verify with the real service, then the database authorizes the session for 7 days (30 with Remember me), refresh keeps the deadline, and sign-out ends it", async () => {
    const u = await newCustomer();
    const bearer = u.session.access_token;
    const enrol = await api.call("/auth/v1/factors", { method: "POST", token: bearer, body: { factor_type: "totp", friendly_name: "t", issuer: "M1 test" } });
    assert.equal(enrol.status, 200, enrol.text);
    // an enrolled but unverified factor changes nothing
    assert.equal((await rpc("my_auth_status", bearer)).json.authenticator_enabled, false, "not enabled before the first code");
    const challenge = await api.call(`/auth/v1/factors/${enrol.json.id}/challenge`, { method: "POST", token: bearer, body: {} });
    const verify = await api.call(`/auth/v1/factors/${enrol.json.id}/verify`, { method: "POST", token: bearer, body: { challenge_id: challenge.json.id, code: totp(enrol.json.totp.secret) } });
    assert.equal(verify.status, 200, verify.text);
    const aal2 = verify.json.access_token;
    const claims = jwtClaims(aal2);
    assert.equal(claims.aal, "aal2");
    assert.ok(claims.amr.some((a) => a.method === "totp") && claims.amr.some((a) => a.method === "password"));
    // the authenticator alone has not authorized anything yet: the database does that only on request, with all the evidence
    assert.deepEqual((await customers(aal2)).json, [], "aal2 is not authorization");
    const done = await rpc("complete_totp_login", aal2, { p_remember: false });
    assert.equal(done.status, 200, done.text);
    assert.equal((await customers(aal2)).json.length, 1);
    const status = (await rpc("my_auth_status", aal2)).json;
    const hours = (new Date(status.expires_at).getTime() - Date.now()) / 3_600_000;
    assert.ok(hours > 167.9 && hours <= 168.01, `7 days (${hours} h)`);
    // refresh: a new access token for the same session; the deadline is the same
    const refreshed = await api.call("/auth/v1/token?grant_type=refresh_token", { method: "POST", body: { refresh_token: verify.json.refresh_token } });
    assert.equal(refreshed.status, 200, refreshed.text);
    assert.equal(jwtClaims(refreshed.json.access_token).session_id, claims.session_id);
    assert.equal((await rpc("my_auth_status", refreshed.json.access_token)).json.expires_at, status.expires_at, "a token refresh never moves the deadline");
    // the auth service's own verification record, which the staff freshness rule reads: one row, renewed by a new verification, not by a refresh
    const row = (await db.query("select updated_at from auth.mfa_amr_claims where session_id = $1 and authentication_method = 'totp'", [claims.session_id])).rows[0];
    assert.ok(row, "the real service records the authenticator verification of the session");
    await sleep(1500);
    await api.call("/auth/v1/token?grant_type=refresh_token", { method: "POST", body: { refresh_token: refreshed.json.refresh_token } });
    const after = (await db.query("select updated_at from auth.mfa_amr_claims where session_id = $1 and authentication_method = 'totp'", [claims.session_id])).rows[0];
    assert.equal(after.updated_at.getTime(), row.updated_at.getTime(), "a refresh does not renew the verification record");
    const again = await api.call(`/auth/v1/factors/${enrol.json.id}/challenge`, { method: "POST", token: refreshed.json.access_token, body: {} });
    // the same code is refused in the same time step; the next step's code renews the record
    await sleep(31_000);
    const second = await api.call(`/auth/v1/factors/${enrol.json.id}/verify`, { method: "POST", token: refreshed.json.access_token, body: { challenge_id: again.json.id, code: totp(enrol.json.totp.secret) } });
    assert.equal(second.status, 200, second.text);
    const renewed = (await db.query("select updated_at from auth.mfa_amr_claims where session_id = $1 and authentication_method = 'totp'", [claims.session_id])).rows[0];
    assert.ok(renewed.updated_at.getTime() > row.updated_at.getTime(), "a new verification renews the record (what the 24-hour rule measures)");
    // a customer's aal2 is not staff
    assert.equal((await db.query("select private.is_staff() as s", [])).rows[0].s, false);
    // sign-out ends the authorization at once, although the access token has not expired
    await api.call("/auth/v1/logout", { method: "POST", token: second.json.access_token });
    assert.deepEqual((await customers(second.json.access_token)).json, [], "the auth service no longer holds the session");
  });
});
