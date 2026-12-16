// PLAT-0022 on the OFFICIAL Supabase local stack (a disposable stack only; see stack.mjs): the staff trusted browser against the REAL auth service. Real sessions, a real authenticator
// verification, a real sign-out, a real password sign-in afterwards, a real password change. The shipped gateway module talks to the database as the dedicated gateway login.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { register } from "node:module";
import { after, before, describe, it } from "node:test";
import { jwtClaims, makeApi, makeMail, ownerClient, PASSWORD, readStack, signUpConfirmed, totp, uniqueEmail } from "./stack.mjs";

register("../support/alias-loader.mjs", import.meta.url);

const stack = readStack();
const skip = stack ? false : "the official Supabase local stack is not running (start it as described in supabase/README.md)";
const api = stack ? makeApi(stack) : null;
const mail = stack ? makeMail(stack) : null;
const gatewayPassword = randomBytes(18).toString("hex");
let gatewayUrl = null;
if (stack) {
  const url = new URL(stack.dbUrl);
  url.username = "m1_staff_gateway";
  url.password = gatewayPassword;
  gatewayUrl = url.toString();
}

describe("the staff trusted browser against the official Supabase stack", { skip, timeout: 300_000 }, () => {
  let db, gw;
  const secretOf = () => randomBytes(32).toString("hex");
  const who = (token) => {
    const c = jwtClaims(token);
    return { userId: c.sub, sessionId: c.session_id, aal: c.aal, amr: c.amr };
  };
  const staffFrom = (token, aal) => ({ userId: jwtClaims(token).sub, sessionId: jwtClaims(token).session_id, email: null, aal });
  const passwordSession = async (email, password = PASSWORD) => {
    const r = await api.call("/auth/v1/token?grant_type=password", { method: "POST", body: { email, password } });
    assert.equal(r.status, 200, r.text);
    return r.json;
  };
  async function addFactor(session) {
    const bearer = session.access_token;
    const enrol = await api.call("/auth/v1/factors", { method: "POST", token: bearer, body: { factor_type: "totp", friendly_name: "t", issuer: "M1 test" } });
    assert.equal(enrol.status, 200, enrol.text);
    const ch = await api.call(`/auth/v1/factors/${enrol.json.id}/challenge`, { method: "POST", token: bearer, body: {} });
    const verify = await api.call(`/auth/v1/factors/${enrol.json.id}/verify`, { method: "POST", token: bearer, body: { challenge_id: ch.json.id, code: totp(enrol.json.totp.secret) } });
    assert.equal(verify.status, 200, verify.text);
    return { factorId: enrol.json.id, secret: enrol.json.totp.secret, session: verify.json };
  }
  const newStaff = async (label, role = "owner") => {
    const user = await signUpConfirmed({ api, mail, email: uniqueEmail(label) });
    await db.query("insert into private.staff_members (user_id, role_code, display_name, is_active) values ($1,$2,$3,true)", [user.userId, role, `${label} (test)`]);
    const factor = await addFactor(user.session);
    return { user, factor };
  };
  const permissions = (token, aal) => gw.api.staffApi(staffFrom(token, aal)).permissions();
  const trustedAccess = async (token) => (await permissions(token, "aal1").catch(() => [])).length > 0;

  before(async () => {
    db = await ownerClient(stack);
    await db.query(`alter role m1_staff_gateway login password '${gatewayPassword}'`);
    process.env.STAFF_GATEWAY_DATABASE_URL = gatewayUrl;
    gw = { gateway: await import("../../../src/lib/staff/gateway.ts"), api: await import("../../../src/lib/staff/api.ts") };
  });
  after(async () => {
    await gw?.gateway.closeGateway();
    await db?.query("alter role m1_staff_gateway nologin password null").catch(() => {});
    await db?.end();
  });

  it("initial authenticator, trust, a real sign-out ends all access, a password-only sign-in on the trusted browser is staff, the deadline is fixed, other browsers and accounts get nothing", async () => {
    const olivia = await newStaff("trust-owner");
    const aal2 = olivia.factor.session;
    assert.equal(jwtClaims(aal2.access_token).aal, "aal2");
    const secret = secretOf();
    const made = await gw.gateway.authCall(who(aal2.access_token), "trust_browser", [secret, null]);
    assert.ok(made.browser_id && made.expires_at);
    const hours = (new Date(made.expires_at).getTime() - Date.now()) / 3_600_000;
    assert.ok(hours > 23.9 && hours <= 24.01, `24 hours (${hours})`);
    assert.ok((await permissions(aal2.access_token, "aal2")).includes("orders.read"));
    // real sign-out: the session is gone and so is its access
    assert.equal((await api.call("/auth/v1/logout", { method: "POST", token: aal2.access_token })).status, 204);
    assert.deepEqual(await permissions(aal2.access_token, "aal2"), [], "a signed-out second-level session has no access");
    // password-only sign-in: before binding there is no access, a wrong secret binds nothing, the right one does
    const again = await passwordSession(olivia.user.email);
    assert.equal(jwtClaims(again.access_token).aal, "aal1");
    assert.equal(await trustedAccess(again.access_token), false, "a password session alone is not staff");
    assert.equal(await gw.gateway.authCall(who(again.access_token), "bind_trusted_browser", [made.browser_id, secretOf()]), false);
    assert.equal(await trustedAccess(again.access_token), false);
    assert.equal(await gw.gateway.authCall(who(again.access_token), "bind_trusted_browser", [made.browser_id, secret]), true);
    assert.ok((await permissions(again.access_token, "aal1")).includes("orders.read"), "staff with the owner's real permissions, on an honest first-level token");
    assert.equal(jwtClaims(again.access_token).aal, "aal1");
    // the deadline never moves: another sign-in and sign-out in between
    await api.call("/auth/v1/logout", { method: "POST", token: again.access_token });
    const third = await passwordSession(olivia.user.email);
    assert.equal(await gw.gateway.authCall(who(third.access_token), "bind_trusted_browser", [made.browser_id, secret]), true);
    const row = (await db.query("select expires_at from private.staff_trusted_browsers where id = $1", [made.browser_id])).rows[0];
    assert.equal(new Date(row.expires_at).toISOString(), new Date(made.expires_at).toISOString());
    // a token refresh is not a new verification and does not extend anything
    const refreshed = await api.call("/auth/v1/token?grant_type=refresh_token", { method: "POST", body: { refresh_token: third.refresh_token } });
    assert.equal(refreshed.status, 200, refreshed.text);
    assert.equal((await db.query("select expires_at from private.staff_trusted_browsers where id = $1", [made.browser_id])).rows[0].expires_at.toISOString(), new Date(made.expires_at).toISOString());
    // another account, even with the right secret, gets nothing
    const sam = await newStaff("trust-other", "staff");
    const samPassword = await passwordSession(sam.user.email);
    assert.equal(await gw.gateway.authCall(who(samPassword.access_token), "bind_trusted_browser", [made.browser_id, secret]), false);
    assert.equal(await trustedAccess(samPassword.access_token), false);
    // the deadline passes: open sessions lose it and new ones cannot bind
    await db.query("update private.staff_trusted_browsers set created_at = now() - interval '25 hours', expires_at = now() - interval '1 hour' where id = $1", [made.browser_id]);
    assert.equal(await trustedAccess(third.access_token), false);
    const late = await passwordSession(olivia.user.email);
    assert.equal(await gw.gateway.authCall(who(late.access_token), "bind_trusted_browser", [made.browser_id, secret]), false);
  });

  it("a password change, a changed authenticator, deactivation, forgetting the device and a permission change each end the trust (the real auth service changes the password and the factors)", async () => {
    const make = async (label) => {
      const s = await newStaff(label);
      const secret = secretOf();
      const made = await gw.gateway.authCall(who(s.factor.session.access_token), "trust_browser", [secret, null]);
      const session = await passwordSession(s.user.email);
      assert.equal(await gw.gateway.authCall(who(session.access_token), "bind_trusted_browser", [made.browser_id, secret]), true);
      assert.equal(await trustedAccess(session.access_token), true);
      return { s, secret, made, session };
    };
    // a password change through the real service
    let t = await make("rev-password");
    const changed = await api.call("/auth/v1/user", { method: "PUT", token: t.s.factor.session.access_token, body: { password: `${PASSWORD}-changed` } });
    assert.ok(changed.status < 300, changed.text);
    assert.equal(await trustedAccess(t.session.access_token), false, "a new password ends the trust");
    const relog = await passwordSession(t.s.user.email, `${PASSWORD}-changed`);
    assert.equal(await gw.gateway.authCall(who(relog.access_token), "bind_trusted_browser", [t.made.browser_id, t.secret]), false);
    // an authenticator change: a second factor is added by the real service
    t = await make("rev-factor");
    const second = await api.call("/auth/v1/factors", { method: "POST", token: t.s.factor.session.access_token, body: { factor_type: "totp", friendly_name: "second", issuer: "M1 test" } });
    assert.equal(second.status, 200, second.text);
    const chal = await api.call(`/auth/v1/factors/${second.json.id}/challenge`, { method: "POST", token: t.s.factor.session.access_token, body: {} });
    await new Promise((r) => setTimeout(r, 31_000)); // a code is accepted once per time step
    const verified = await api.call(`/auth/v1/factors/${second.json.id}/verify`, { method: "POST", token: t.s.factor.session.access_token, body: { challenge_id: chal.json.id, code: totp(second.json.totp.secret) } });
    assert.equal(verified.status, 200, verified.text);
    assert.equal(await trustedAccess(t.session.access_token), false, "a changed authenticator ends the trust");
    // deactivation, forgetting, permissions
    t = await make("rev-off");
    await db.query("update private.staff_members set is_active = false where user_id = $1", [t.s.user.userId]);
    assert.equal(await trustedAccess(t.session.access_token), false);
    t = await make("rev-forget");
    assert.equal(await gw.gateway.authCall(who(t.session.access_token), "forget_browser", [t.made.browser_id]), true);
    assert.equal(await trustedAccess(t.session.access_token), false);
    t = await make("rev-perm");
    await db.query("update private.role_permissions set permission_code = permission_code where role_code = 'staff'");
    assert.equal(await trustedAccess(t.session.access_token), false);
  });

  it("sensitive actions still need the real authenticator: a trusted first-level session is refused with a clear message, the same account with a second-level token is not", async () => {
    const s = await newStaff("sensitive");
    const secret = secretOf();
    const made = await gw.gateway.authCall(who(s.factor.session.access_token), "trust_browser", [secret, null]);
    const session = await passwordSession(s.user.email);
    assert.equal(await gw.gateway.authCall(who(session.access_token), "bind_trusted_browser", [made.browser_id, secret]), true);
    const trustedApi = gw.api.staffApi(staffFrom(session.access_token, "aal1"));
    assert.ok((await trustedApi.permissions()).length > 0);
    await assert.rejects(trustedApi.setPolicy("orders.deposit", {}, "unconfirmed_default", "test"), (e) => e instanceof gw.gateway.StaffPermissionError && /fresh authenticator check/.test(e.message));
    // the strict session is not refused for that reason (the policy value itself is invalid, a different, ordinary refusal)
    await assert.rejects(gw.api.staffApi(staffFrom(s.factor.session.access_token, "aal2")).setPolicy("orders.deposit", {}, "unconfirmed_default", "test"), (e) => !/fresh authenticator check/.test(e.message));
  });
});
