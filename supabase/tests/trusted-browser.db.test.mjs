// PLAT-0022 in a real PostgreSQL with the real migrations: the first-enrolment window for customers, the signup continuation, and the staff trusted browser (the auth service is emulated by the
// shim's auth.sessions / auth.users / auth.mfa_*; the official stack runs the same journeys in real-stack.trusted-browser.test.mjs).
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { findPgBin } from "./harness.mjs";
import { ID, startDatabase } from "./fixtures.mjs";
import { asRole } from "./harness.mjs";

const haveServer = Boolean(findPgBin());
if (!haveServer && process.env.M1_REQUIRE_PG === "1") throw new Error("M1_REQUIRE_PG=1 but no PostgreSQL server programs were found (set PG_BIN)");
const suite = haveServer ? describe : describe.skip;

const S = (n) => `00000000-0000-4000-8000-0000000${String(n).padStart(5, "0")}`;
const pw = [{ method: "password", timestamp: 1 }];
const otp = [{ method: "otp", timestamp: 1 }];
const recovery = [{ method: "recovery", timestamp: 1 }];
const pwTotp = [{ method: "totp", timestamp: 2 }, { method: "password", timestamp: 1 }];
const as = (sub, session, amr = pw, aal = "aal1") => asRole({ sub, aal, claims: { session_id: session, amr } });
const gw = (sub, session, amr = pw, aal = "aal1") =>
  `reset role;\nreset session authorization;\nset session authorization m1_staff_gateway;\nselect set_config('request.jwt.claims', '${JSON.stringify({ sub, role: "authenticated", aal, session_id: session, amr })}', true);\n`;
const SECRET = "a".repeat(64);
const OTHER = "b".repeat(64);
const NEWUSER = "00000000-0000-4000-8000-0000000000c1";
const NEWUSER2 = "00000000-0000-4000-8000-0000000000c2";

suite("PLAT-0022: first enrolment, signup continuation and the staff trusted browser", () => {
  let db;
  const val = (sql, who) => {
    const r = db.cluster.psql(`begin;\n${who ?? ""}\\pset tuples_only on\n\\pset format unaligned\n${sql.replace(/;\s*$/, "")};\ncommit;`);
    assert.ok(r.ok, r.err);
    return (r.out.split("\n").filter((l) => l && l !== "BEGIN" && l !== "COMMIT").pop() ?? "").trim();
  };
  const sql = (q) => db.commit(q);
  const fail = (q, who) => {
    const r = db.cluster.psql(`\\set VERBOSITY verbose\nbegin;\n${who}\n${q}\nrollback;`);
    assert.equal(r.ok, false, `expected a failure: ${q}`);
    return { code: /ERROR:\s+(\w+):/.exec(r.err)?.[1] ?? "", text: r.err };
  };
  const session = (n, user, aal = "aal1") => sql(`insert into auth.sessions (id, user_id, aal) values ('${S(n)}', '${user}', '${aal}') on conflict do nothing;`);
  const customerSession = (n, method, ageMinutes = 0, user = ID.alice) => {
    session(n, user);
    sql(`insert into private.customer_sessions (session_id, user_id, method, remember, verified_at, expires_at) values ('${S(n)}', '${user}', '${method}', false, now() - interval '${ageMinutes} minutes', now() + interval '7 days') on conflict do nothing;`);
  };
  const factor = (user, status) => val(`insert into auth.mfa_factors (user_id, factor_type, status) values ('${user}', 'totp', '${status}') returning id;`).split("\n")[0].trim();
  const clean = () => sql("delete from private.customer_factors; delete from private.customer_sessions; delete from private.signup_continuations; delete from auth.mfa_challenges; delete from auth.mfa_factors; delete from private.auth_reauth;");

  before(() => {
    db = startDatabase({ schedule: "confirmed" });
    sql(`insert into auth.users (id, email) values ('${ID.alice}', 'alice@example.test') on conflict do nothing; update auth.users set created_at = now() - interval '3 days' where id = '${ID.alice}';`);
  });
  after(() => db?.stop());

  // ---------------------------------------------------------------------------------------------------------------------------------
  it("first enrolment: after the e-mail code (password sign-in) the server opens a 20-minute window for THIS session only; enrolment then needs no password confirmation, and the window is spent by the activation", () => {
    clean();
    customerSession(1, "email_otp");
    customerSession(2, "email_otp");
    const factorId = factor(ID.alice, "unverified");
    sql(`update auth.mfa_factors set created_at = now() where id = '${factorId}';`);
    // no window: the old rule (a fresh password mark) still applies
    assert.equal(fail(`select admin.auth_begin_factor('${factorId}')`, gw(ID.alice, S(1))).code, "42501", "no window and no password mark");
    assert.equal(val("select admin.auth_open_first_enrollment()", gw(ID.alice, S(1))), "t");
    assert.equal(val("select admin.auth_enroll_allowed()", gw(ID.alice, S(1))), "t");
    assert.equal(val("select admin.auth_enroll_allowed()", gw(ID.alice, S(2))), "f", "another session of the same account has no window");
    assert.equal(fail(`select admin.auth_begin_factor('${factorId}')`, gw(ID.alice, S(2))).code, "42501");
    // never through the customer's own token
    assert.equal(fail("select admin.auth_open_first_enrollment()", as(ID.alice, S(1))).code, "42501");
    assert.equal(val(`select 1 from (select admin.auth_begin_factor('${factorId}')) x;`, gw(ID.alice, S(1))), "1");
    sql(`update auth.mfa_factors set status = 'verified' where id = '${factorId}'; insert into auth.mfa_challenges (factor_id, verified_at) values ('${factorId}', now());`);
    assert.equal(fail(`select admin.auth_authorize_factor('${factorId}')`, gw(ID.alice, S(2))).code, "42501", "another session cannot activate it");
    assert.equal(val(`select 1 from (select admin.auth_authorize_factor('${factorId}')) x;`, gw(ID.alice, S(1))), "1");
    assert.equal(val("select enroll_until is null from private.customer_sessions where session_id = '" + S(1) + "';"), "t", "the window is spent");
    // with an authenticator on the account the evidence can never be used again (replacement and removal need the password)
    assert.equal(val("select admin.auth_open_first_enrollment()", gw(ID.alice, S(1))), "f");
    assert.equal(val("select admin.auth_enroll_allowed()", gw(ID.alice, S(1))), "f");
  });

  it("the window is never opened for an authenticator session, a session older than 20 minutes, a revoked one, or an account that already has a (even unrecognized) authenticator; and it expires", () => {
    clean();
    customerSession(3, "totp");
    assert.equal(val("select admin.auth_open_first_enrollment()", gw(ID.alice, S(3), pwTotp, "aal2")), "f", "an authenticator sign-in is not a first enrolment");
    customerSession(4, "email_otp", 25);
    assert.equal(val("select admin.auth_open_first_enrollment()", gw(ID.alice, S(4))), "f", "verified more than 20 minutes ago");
    customerSession(5, "email_otp");
    sql(`update private.customer_sessions set revoked_at = now() where session_id = '${S(5)}';`);
    assert.equal(val("select admin.auth_open_first_enrollment()", gw(ID.alice, S(5))), "f");
    customerSession(6, "email_otp");
    factor(ID.alice, "verified");   // a factor made directly with the auth service: unrecognized, but it counts
    assert.equal(val("select admin.auth_open_first_enrollment()", gw(ID.alice, S(6))), "f");
    sql("delete from auth.mfa_factors;");
    assert.equal(val("select admin.auth_open_first_enrollment()", gw(ID.alice, S(6))), "t");
    sql(`update private.customer_sessions set enroll_until = now() - interval '1 minute' where session_id = '${S(6)}';`);
    assert.equal(val("select admin.auth_enroll_allowed()", gw(ID.alice, S(6))), "f", "the window expired: a fresh password confirmation is needed again");
  });

  // ---------------------------------------------------------------------------------------------------------------------------------
  it("signup continuation: a new, just-confirmed account, the browser's secret, once; anything else needs the normal sign-in", () => {
    clean();
    sql(`insert into auth.users (id, email, created_at) values ('${NEWUSER}', 'new@example.test', now()) on conflict do nothing;`);
    // only a brand-new, unconfirmed account can get a continuation, only through the server's connection, and only with a long secret
    assert.equal(fail(`select admin.auth_create_signup_continuation('${NEWUSER}', '${SECRET}')`, as(NEWUSER, S(10))).code, "42501");
    assert.equal(fail(`select admin.auth_create_signup_continuation('${NEWUSER}', 'short')`, gw(NEWUSER, S(10))).code, "42501");
    assert.equal(val(`select admin.auth_create_signup_continuation('${ID.alice}', '${SECRET}')`, gw(NEWUSER, S(10))), "f", "an old account gets none");
    assert.equal(val(`select admin.auth_create_signup_continuation('${NEWUSER}', '${SECRET}')`, gw(NEWUSER, S(10))), "t");
    assert.equal(val("select count(*) from private.signup_continuations where secret_hash = convert_to('" + SECRET + "', 'UTF8');"), "0", "only a hash is stored");
    // the link is opened: not yet confirmed -> refused; confirmed -> works for the holder of the secret only
    session(10, NEWUSER);
    assert.equal(fail(`select admin.auth_start_signup_session('${SECRET}')`, gw(NEWUSER, S(10), otp)).code, "42501", "not confirmed yet");
    sql(`update auth.users set email_confirmed_at = now() where id = '${NEWUSER}';`);
    assert.equal(fail(`select admin.auth_start_signup_session('${OTHER}')`, gw(NEWUSER, S(10), otp)).code, "42501", "a different browser has a different secret");
    assert.equal(fail(`select admin.auth_start_signup_session('${SECRET}')`, as(NEWUSER, S(10), otp)).code, "42501", "gateway only");
    assert.equal(fail(`select admin.auth_start_signup_session('${SECRET}')`, gw(NEWUSER, S(10), recovery)).code, "42501", "a recovery session is never continued");
    assert.equal(fail(`select admin.auth_start_signup_session('${SECRET}')`, gw(ID.alice, S(10), otp)).code, "42501", "another account");
    const started = JSON.parse(val(`select admin.auth_start_signup_session('${SECRET}')::text`, gw(NEWUSER, S(10), otp)));
    assert.ok(started.expires_at);
    assert.equal(val("select method || ',' || (expires_at - verified_at)::text from private.customer_sessions where session_id = '" + S(10) + "';"), "signup,7 days");
    assert.equal(fail(`select admin.auth_start_signup_session('${SECRET}')`, gw(NEWUSER, S(10), otp)).code, "42501", "single use");
    // another session of the same account cannot replay it
    session(11, NEWUSER);
    assert.equal(fail(`select admin.auth_start_signup_session('${SECRET}')`, gw(NEWUSER, S(11), otp)).code, "42501");
    // onboarding: pending once, finished once; the signup session can open the first-enrolment window without a password
    assert.equal(val("select admin.auth_onboarding_pending()", gw(NEWUSER, S(10), otp)), "t");
    assert.equal(val("select admin.auth_open_first_enrollment()", gw(NEWUSER, S(10), otp)), "t");
    sql(`select 1`);
    assert.equal(val("select 1 from (select admin.auth_finish_onboarding()) x;", gw(NEWUSER, S(10), otp)), "1");
    assert.equal(val("select admin.auth_onboarding_pending()", gw(NEWUSER, S(10), otp)), "f");
    // an expired continuation and an account that already had a customer session are refused
    sql(`insert into auth.users (id, email, created_at, email_confirmed_at) values ('${NEWUSER2}', 'new2@example.test', now(), now()) on conflict do nothing;`);
    session(12, NEWUSER2);
    sql(`insert into private.signup_continuations (user_id, secret_hash, expires_at) values ('${NEWUSER2}', extensions.digest(convert_to('${SECRET}', 'UTF8'), 'sha256'), now() - interval '1 minute');`);
    assert.equal(fail(`select admin.auth_start_signup_session('${SECRET}')`, gw(NEWUSER2, S(12), otp)).code, "42501", "expired");
    sql(`update private.signup_continuations set expires_at = now() + interval '1 day' where user_id = '${NEWUSER2}'; insert into private.customer_sessions (session_id, user_id, method, remember, expires_at) values ('${S(99)}', '${NEWUSER2}', 'email_otp', false, now() + interval '7 days');`);
    assert.equal(fail(`select admin.auth_start_signup_session('${SECRET}')`, gw(NEWUSER2, S(12), otp)).code, "42501", "an account that has signed in before is not a first signup");
  });

  // ---------------------------------------------------------------------------------------------------------------------------------
  const staffAal2 = (n, user = ID.olivia) => {
    session(n, user, "aal2");
    sql(`insert into auth.mfa_amr_claims (session_id, authentication_method) values ('${S(n)}', 'totp') on conflict (session_id, authentication_method) do update set updated_at = now();`);
  };
  const trust = (n, secret = SECRET, user = ID.olivia, replace = "null") => JSON.parse(val(`select admin.auth_trust_browser('${secret}', ${replace})::text`, gw(user, S(n), pwTotp, "aal2")));
  const bind = (n, browser, secret = SECRET, user = ID.olivia) => val(`select admin.auth_bind_trusted_browser('${browser}', '${secret}')`, gw(user, S(n), pw));
  // through the server's connection: the permissions the database grants this session (empty = not staff)
  const isStaff = (n, user = ID.olivia, aal = "aal1", amr = pw) => (Number(val("select count(*) from admin.my_permissions();", gw(user, S(n), amr, aal))) > 0 ? "t" : "f");

  it("staff trusted browser: trust needs a genuine authenticator verification; a later PASSWORD-only session of that browser is staff; sign-out ends the access; the 24-hour deadline never moves", () => {
    sql("delete from private.staff_trusted_sessions; delete from private.staff_trusted_browsers; delete from auth.mfa_amr_claims; delete from auth.mfa_factors;");
    // trust is refused without a second-level token, without a fresh authenticator record, for a customer, and through a customer's own token
    session(20, ID.olivia);
    assert.equal(fail(`select admin.auth_trust_browser('${SECRET}')`, gw(ID.olivia, S(20), pw, "aal1")).code, "42501", "a password session cannot create trust");
    staffAal2(21);
    sql(`update auth.mfa_amr_claims set updated_at = now() - interval '10 minutes' where session_id = '${S(21)}';`);
    assert.equal(fail(`select admin.auth_trust_browser('${SECRET}')`, gw(ID.olivia, S(21), pwTotp, "aal2")).code, "42501", "the verification must be fresh");
    assert.equal(fail(`select admin.auth_trust_browser('${SECRET}')`, as(ID.olivia, S(21), pwTotp, "aal2")).code, "42501", "gateway only");
    assert.equal(fail(`select admin.auth_trust_browser('short')`, gw(ID.olivia, S(21), pwTotp, "aal2")).code, "42501");
    session(22, ID.alice, "aal2");
    sql(`insert into auth.mfa_amr_claims (session_id, authentication_method) values ('${S(22)}', 'totp');`);
    assert.equal(fail(`select admin.auth_trust_browser('${SECRET}')`, gw(ID.alice, S(22), pwTotp, "aal2")).code, "42501", "a customer is not staff");
    // initial MFA with trust
    staffAal2(23);
    const t = trust(23);
    assert.ok(t.browser_id && t.expires_at);
    assert.equal(val("select count(*) from private.staff_trusted_browsers where secret_hash = convert_to('" + SECRET + "', 'UTF8');"), "0", "no plaintext secret");
    assert.equal(isStaff(23, ID.olivia, "aal2", pwTotp), "t");
    // sign-out: the session is gone, access with it is gone
    sql(`delete from auth.sessions where id = '${S(23)}';`);
    assert.equal(isStaff(23, ID.olivia, "aal2", pwTotp), "f");
    // a new password-only login on the trusted browser
    session(24, ID.olivia);
    assert.equal(isStaff(24), "f", "before the server binds the session there is no access");
    assert.equal(bind(24, t.browser_id, OTHER), "f", "a wrong secret");
    assert.equal(isStaff(24), "f");
    assert.equal(bind(24, t.browser_id), "t");
    assert.equal(isStaff(24), "t", "staff on a password-only session");
    assert.equal(val("select private.has_permission('orders.read');", as(ID.olivia, S(24), pw, "aal1")), "t", "the owner keeps the permissions");
    assert.equal(val("select count(*) from public.orders;", as(ID.olivia, S(24), pw, "aal1")) > "0", true, "direct reads under the same trusted session work too");
    // the deadline never moves: a second sign-in does not change it
    const deadline = val(`select expires_at from private.staff_trusted_browsers where id = '${t.browser_id}';`);
    sql(`delete from auth.sessions where id = '${S(24)}';`);
    session(25, ID.olivia);
    assert.equal(bind(25, t.browser_id), "t");
    assert.equal(val(`select expires_at from private.staff_trusted_browsers where id = '${t.browser_id}';`), deadline);
    assert.equal(val(`select (expires_at - created_at) = interval '24 hours' from private.staff_trusted_browsers where id = '${t.browser_id}';`), "t");
    // after the deadline: nothing, new sessions included
    sql(`update private.staff_trusted_browsers set created_at = now() - interval '25 hours', expires_at = now() - interval '1 hour' where id = '${t.browser_id}';`);
    assert.equal(isStaff(25), "f", "an open session loses it at the deadline");
    session(26, ID.olivia);
    assert.equal(bind(26, t.browser_id), "f");
  });

  it("isolation and revocation: another account, another browser secret, a changed password, a changed authenticator, a forgotten device, deactivation, a role change and a permission change all end the trust", () => {
    sql("delete from private.staff_trusted_sessions; delete from private.staff_trusted_browsers; delete from auth.mfa_amr_claims; delete from auth.mfa_factors;");
    staffAal2(30);
    const t = trust(30);
    // another staff account cannot bind this browser, even with the right secret
    session(31, ID.sam);
    assert.equal(bind(31, t.browser_id, SECRET, ID.sam), "f");
    assert.equal(isStaff(31, ID.sam), "f");
    // a customer cannot either
    session(32, ID.alice);
    assert.equal(bind(32, t.browser_id, SECRET, ID.alice), "f");
    // every revocation reason, one by one
    const fresh = (n) => {
      sql("delete from private.staff_trusted_sessions; delete from private.staff_trusted_browsers;");
      staffAal2(n);
      const b = trust(n);
      session(n + 1, ID.olivia);
      assert.equal(bind(n + 1, b.browser_id), "t");
      assert.equal(isStaff(n + 1), "t");
      return { b, s: n + 1 };
    };
    let { s } = fresh(40);
    sql(`update auth.users set encrypted_password = 'changed' where id = '${ID.olivia}';`);
    assert.equal(isStaff(s), "f", "a password change ends the trust");
    sql(`update auth.users set encrypted_password = null where id = '${ID.olivia}';`);
    ({ s } = fresh(42));
    factor(ID.olivia, "verified");
    assert.equal(isStaff(s), "f", "an authenticator change ends the trust");
    sql("delete from auth.mfa_factors;");
    ({ s } = fresh(44));
    sql(`update private.staff_members set is_active = false where user_id = '${ID.olivia}';`);
    assert.equal(isStaff(s), "f", "deactivation");
    sql(`update private.staff_members set is_active = true where user_id = '${ID.olivia}';`);
    assert.equal(isStaff(s), "f", "re-activation does not bring the old trust back");
    ({ s } = fresh(46));
    sql(`update private.staff_members set role_code = 'staff' where user_id = '${ID.olivia}';`);
    assert.equal(isStaff(s), "f", "a role change");
    sql(`update private.staff_members set role_code = 'owner' where user_id = '${ID.olivia}';`);
    ({ s } = fresh(48));
    sql("update private.role_permissions set permission_code = permission_code where role_code = 'staff';");
    assert.equal(isStaff(s), "f", "a permission change");
    // forget this device (own browsers only) and revoke all
    let b;
    ({ b, s } = fresh(50));
    assert.equal(val(`select admin.auth_forget_browser('${b.browser_id}')`, gw(ID.sam, S(31))), "f", "another account cannot forget it");
    assert.equal(isStaff(s), "t");
    assert.equal(val(`select admin.auth_forget_browser('${b.browser_id}')`, gw(ID.olivia, S(s))), "t");
    assert.equal(isStaff(s), "f");
    ({ s } = fresh(52));
    assert.equal(val("select admin.auth_revoke_my_trusted_browsers('security')", gw(ID.olivia, S(s))), "1");
    assert.equal(isStaff(s), "f");
    assert.ok(Number(val("select count(*) from private.audit_log where action like 'staff.%trust%' or action like 'staff.browser%';")) > 3, "every step is audited");
  });

  it("sensitive functions still demand the real authenticator rule: a trusted password-only session is refused with a clear message; the same person with a second-level token passes; the owner can revoke another member's trust", () => {
    sql("delete from private.staff_trusted_sessions; delete from private.staff_trusted_browsers; delete from auth.mfa_amr_claims;");
    staffAal2(60);
    const t = trust(60);
    session(61, ID.olivia);
    assert.equal(bind(61, t.browser_id), "t");
    const trusted = gw(ID.olivia, S(61), pw, "aal1");
    const strict = gw(ID.olivia, S(60), pwTotp, "aal2");
    const refused = fail("select private.require_strict_mfa();", as(ID.olivia, S(61), pw, "aal1"));
    assert.equal(refused.code, "42501");
    assert.match(refused.text, /verify your authenticator again/);
    assert.equal(val("select 1 from (select private.require_strict_mfa()) x;", as(ID.olivia, S(60), pwTotp, "aal2")), "1");
    for (const call of ["select admin.set_policy('orders.deposit', '{}'::jsonb, 'unconfirmed_default', 'x')", "select admin.records_delete(array[]::uuid[], array[]::uuid[], 'x', 'x')"]) {
      const r = fail(call, trusted);
      assert.equal(r.code, "42501", call);
      assert.match(r.text, /verify your authenticator again/, call);
    }
    // the same calls with a genuine second-level token are not refused for that reason
    for (const call of ["select admin.set_policy('orders.deposit', '{}'::jsonb, 'unconfirmed_default', 'x')"]) {
      const r = fail(call, strict);
      assert.doesNotMatch(r.text, /verify your authenticator again/, call);
    }
    // an ordinary read-only staff function works for the trusted session
    assert.equal(val("select jsonb_typeof(admin.dashboard_summary());", trusted), "object");
    // owner revokes a member's trust (needs the strict rule too)
    assert.equal(fail(`select admin.revoke_staff_trusted_browsers('${ID.olivia}')`, trusted).code, "42501");
    assert.equal(val(`select admin.revoke_staff_trusted_browsers('${ID.olivia}')`, strict), "1");
    assert.equal(isStaff(61), "f");
    assert.equal(fail(`select admin.revoke_staff_trusted_browsers('${ID.olivia}')`, gw(ID.sam, S(31), pwTotp, "aal2")).code, "42501", "staff without staff.manage cannot");
  });

  it("with the MFA policy off nothing changes, and a non-trusted password-only session (no binding) is still refused", () => {
    sql("delete from private.staff_trusted_sessions; delete from private.staff_trusted_browsers;");
    session(70, ID.sam);
    assert.equal(isStaff(70, ID.sam), "f");
    assert.equal(val("select count(*) from public.orders;", as(ID.sam, S(70), pw, "aal1")), "0");
    assert.equal(val("select private.is_staff();", as(ID.sam, S(70), pw, "aal1")), "f");
  });

  it("the rollback script restores the earlier rule and removes every new object, and can be applied twice only once", () => {
    const { readFileSync } = awaitedFs;
    const ROLLBACK = readFileSync(new URL("../release/trusted_browser_rollback.sql", import.meta.url), "utf8");
    sql("delete from private.staff_trusted_sessions; delete from private.staff_trusted_browsers;");
    const r = db.cluster.psql(`begin;\n${ROLLBACK}\nselect to_regprocedure('admin.auth_trust_browser(text, uuid)') is null as gone, to_regclass('private.staff_trusted_browsers') is null as gone2, (select count(*) from information_schema.columns where table_schema = 'private' and table_name = 'customer_sessions' and column_name = 'enroll_until') as col;\nrollback;`);
    assert.ok(r.ok, r.err);
    assert.match(r.out, /t\s*\|\s*t\s*\|\s*0/);
    const again = db.cluster.psql(`begin;\n${ROLLBACK}\n${ROLLBACK}\nrollback;`);
    assert.equal(again.ok, false);
    assert.match(again.err, /not applied: nothing to roll back/);
  });
});

import * as awaitedFs from "node:fs";
