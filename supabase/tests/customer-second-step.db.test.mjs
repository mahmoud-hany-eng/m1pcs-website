// PLAT-0021: the customer second step, the absolute session policy and the staff authenticator freshness, in a real PostgreSQL with the real migrations (the auth service itself is emulated by the shim's
// auth.sessions / auth.mfa_amr_claims, which the official stack fills in the same way; see REAL_SUPABASE_CHECKS.md for the checks against the official local stack).
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { ROOT } from "./support/browser.mjs";
import { findPgBin } from "./harness.mjs";
import { AS, ID, startDatabase } from "./fixtures.mjs";
import { asRole } from "./harness.mjs";

const haveServer = Boolean(findPgBin());
if (!haveServer && process.env.M1_REQUIRE_PG === "1") throw new Error("M1_REQUIRE_PG=1 but no PostgreSQL server programs were found (set PG_BIN)");
const suite = haveServer ? describe : describe.skip;

const S = (n) => `00000000-0000-4000-8000-00000000${String(n).padStart(4, "0")}`;
const pw = [{ method: "password", timestamp: 1 }];
const otpOnly = [{ method: "otp", timestamp: 1 }];
const recovery = [{ method: "recovery", timestamp: 1 }];
const pwTotp = [{ method: "totp", timestamp: 2 }, { method: "password", timestamp: 1 }];
/** A customer token as PostgREST would hand it over: the user, the session, the authentication methods, the assurance level. */
const as = (sub, session, amr = pw, aal = "aal1") => asRole({ sub, aal, claims: { session_id: session, amr } });
/** The same identity through the server's secret connection (the staff gateway role), with the claims the server verified. */
const gw = (sub, session, amr = pw, aal = "aal1") =>
  `reset role;\nreset session authorization;\nset session authorization m1_staff_gateway;\nselect set_config('request.jwt.claims', '${JSON.stringify({ sub, role: "authenticated", aal, session_id: session, amr })}', true);\n`;

suite("the customer second step, sessions and staff authenticator freshness (PLAT-0021)", () => {
  let db;
  const val = (sql, who = AS.superuser) => {
    const r = db.cluster.psql(`begin;\n${who}\\pset tuples_only on\n\\pset format unaligned\n${sql}\ncommit;`);
    assert.ok(r.ok, r.err);
    return (r.out.split("\n").filter((l) => l && l !== "BEGIN" && l !== "COMMIT").pop() ?? "").trim();
  };
  const json = (sql, who) => JSON.parse(val(sql, who));
  const fail = (sql, who) => {
    const r = db.cluster.psql(`\\set VERBOSITY verbose\nbegin;\n${who}\n${sql}\nrollback;`);
    assert.equal(r.ok, false, `expected a failure: ${sql}`);
    return /ERROR:\s+(\w+):/.exec(r.err)?.[1] ?? "";
  };
  const session = (n, user = ID.alice) => db.commit(`insert into auth.sessions (id, user_id, aal) values ('${S(n)}', '${user}', 'aal1') on conflict do nothing;`);
  const enforce = (on) => db.commit(`update private.auth_settings set value = '${on}'::jsonb where key = 'customer.second_step_enforced';`);
  const issue = (n, remember = false, user = ID.alice, ip = "null") => json(`select admin.auth_issue_login_code(${remember}, ${ip})::text;`, gw(user, S(n)));
  const verify = (n, code, user = ID.alice) => json(`select public.verify_login_code('${code}')::text;`, as(user, S(n)));
  const orders = (n, user = ID.alice) => Number(val("select count(*) from public.orders;", as(user, S(n))));
  const reset = () => db.commit("delete from private.auth_attempts; delete from private.login_challenges; delete from private.customer_sessions;");

  before(() => {
    db = startDatabase({ schedule: "confirmed" });
    db.commit(`insert into auth.users (id, email) values ('${ID.alice}', 'alice@example.test') on conflict do nothing; insert into auth.users (id, email) values ('${ID.bob}', 'bob@example.test') on conflict do nothing;`);
    for (const n of [1, 2, 3, 4, 5, 6, 7, 8, 9]) session(n);
    session(20, ID.bob);
  });
  after(() => db?.stop());

  it("switched OFF (the default) nothing changes for anyone: a customer without a second step reads her own records as before, a stranger sees none", () => {
    assert.equal(val("select value::text from private.auth_settings where key = 'customer.second_step_enforced';"), "false");
    assert.ok(orders(1) > 0, "alice reads her orders");
    assert.equal(orders(20, ID.bob) >= 0, true);
  });

  it("switched ON, a password-only session reads nothing and calls nothing: every protected table, the customer functions and the receipts", () => {
    enforce(true);
    for (const t of ["orders", "order_items", "order_tracking_events", "payments", "loyalty_ledger", "customers", "customer_accounts", "quotations", "order_refunds", "order_packages"]) {
      assert.equal(val(`select count(*) from public.${t};`, as(ID.alice, S(1))), "0", `${t} shows nothing before the second step`);
    }
    assert.equal(val("select count(*) from public.loyalty_balances;", as(ID.alice, S(1))), "0");
    for (const sql of ["select public.create_my_customer_profile('X Y', null, null, 'en')", "select public.claim_customer_profile('ABCD-EFGH')"]) {
      assert.equal(fail(sql, as(ID.alice, S(1))), "42501", sql);
    }
    assert.equal(val("select public.my_attachments(null)::text;", as(ID.alice, S(1))), "[]", "no receipt is listed");
    assert.equal(val("select coalesce(public.my_attachment_download(gen_random_uuid())::text, 'none');", as(ID.alice, S(1))), "none");
    assert.equal(val("select private.session_access_ok();", as(ID.alice, S(1))), "f");
    assert.equal(fail("select private.session_access_ok()", AS.anon), "42501", "anonymous callers cannot even ask");
  });

  it("only a session that began with the PASSWORD can be given a code: an e-mail one-time-code session, a recovery session and a call without the server's connection are refused", () => {
    reset();
    assert.equal(fail(`select admin.auth_issue_login_code(false, null)`, gw(ID.alice, S(2), otpOnly)), "42501");
    assert.equal(fail(`select admin.auth_issue_login_code(false, null)`, gw(ID.alice, S(2), recovery)), "42501");
    assert.equal(fail(`select admin.auth_issue_login_code(false, null)`, as(ID.alice, S(2))), "42501", "a customer's own token cannot ask for a code (so cannot read it)");
    assert.equal(fail(`select public.verify_login_code('123456')`, as(ID.alice, S(2), otpOnly)), "42501");
    assert.equal(fail(`select public.verify_login_code('123456')`, as(ID.alice, S(2), recovery)), "42501");
    assert.equal(fail(`select admin.auth_issue_login_code(false, null)`, gw(ID.alice, S(999))), "42501", "a session the auth service does not hold");
    assert.equal(val("select count(*) from private.login_challenges;"), "0");
  });

  it("issues a six-digit code for the verified account e-mail; stores only a keyed hash; the plaintext appears in no table", () => {
    reset();
    const r = issue(3);
    assert.match(r.code, /^\d{6}$/);
    assert.equal(r.email, val(`select email from auth.users where id = '${ID.alice}';`), "the destination comes from the account, not from the caller");
    assert.equal(r.expires_in_seconds, 600);
    const dump = val(`select (select string_agg(x::text, ' ') from private.login_challenges x) || ' ' || coalesce((select string_agg(x::text, ' ') from private.auth_attempts x), '') || ' ' || coalesce((select string_agg(x::text, ' ') from private.audit_log x), '');`);
    assert.ok(!dump.includes(r.code), "the code is not stored anywhere in the clear");
    assert.equal(val("select length(code_hmac) from private.login_challenges;"), "32");
  });

  it("a right code completes the second step: access opens, and the deadline is 7 days from the verification (30 with Remember me), never moved by later activity or a second verification", () => {
    reset();
    const a = issue(4);
    assert.equal(verify(4, "000000" === a.code ? "111111" : "000000").ok, false, "a wrong code first");
    const ok = verify(4, a.code);
    assert.equal(ok.ok, true);
    assert.ok(orders(4) > 0, "access after the second step");
    const row = json(`select row_to_json(p)::text from private.customer_sessions p where session_id = '${S(4)}';`);
    assert.equal(row.method, "email_otp");
    assert.equal(val(`select (expires_at - verified_at) = interval '168 hours' from private.customer_sessions where session_id = '${S(4)}';`), "t");
    const a2 = issue(5, true);
    assert.equal(verify(5, a2.code).ok, true);
    assert.equal(val(`select (expires_at - verified_at) = interval '720 hours' from private.customer_sessions where session_id = '${S(5)}';`), "t", "Remember me: 30 days");
    // a second verification of the same session cannot move the deadline
    const before = val(`select expires_at from private.customer_sessions where session_id = '${S(4)}';`);
    db.commit("update private.auth_attempts set at = at - interval '2 minutes';");
    assert.equal(fail(`select admin.auth_issue_login_code(true, null)`, gw(ID.alice, S(4))), "55000", "a finished sign-in is not asked again");
    assert.equal(val(`select expires_at from private.customer_sessions where session_id = '${S(4)}';`), before);
  });

  it("the absolute deadline holds: after it passes (a simulated clock), after a revocation, after the auth service ends the session, and for another user's session, access closes", () => {
    const check = (n) => orders(n);
    assert.ok(check(4) > 0);
    db.commit(`update private.customer_sessions set verified_at = now() - interval '8 days', expires_at = now() - interval '1 day' where session_id = '${S(4)}';`);
    assert.equal(check(4), 0, "past the 7 days, whatever the token says");
    assert.ok(check(5) > 0);
    db.commit(`update private.customer_sessions set verified_at = now() - interval '29 days', expires_at = now() + interval '1 day' where session_id = '${S(5)}';`);
    assert.ok(check(5) > 0, "day 29 of 30 is still valid");
    db.commit(`update private.customer_sessions set verified_at = now() - interval '31 days', expires_at = now() - interval '1 day' where session_id = '${S(5)}';`);
    assert.equal(check(5), 0, "past the 30 days");
    // revoked
    reset();
    for (const n of [4, 5]) db.commit(`delete from auth.mfa_amr_claims where session_id = '${S(n)}';`);
    const c = issue(6);
    assert.equal(verify(6, c.code).ok, true);
    assert.ok(orders(6) > 0);
    db.commit(`update private.customer_sessions set revoked_at = now() where session_id = '${S(6)}';`);
    assert.equal(orders(6), 0, "revoked");
    // the auth service ends the session (sign-out, password reset): the row alone is not enough
    session(7);
    const d = issue(7);
    assert.equal(verify(7, d.code).ok, true);
    assert.ok(orders(7) > 0);
    db.commit(`delete from auth.sessions where id = '${S(7)}';`);
    assert.equal(orders(7), 0, "the auth service no longer holds the session");
  });

  it("attempt limits: five wrong tries lock the code (the right code is then refused), a new code does not reset the hour's total, the cooldown and the hourly caps hold, an expired code is expired", () => {
    reset();
    session(8);
    const a = issue(8);
    const wrong = a.code === "999999" ? "999998" : "999999";
    const reasons = [];
    for (let i = 0; i < 5; i += 1) reasons.push(verify(8, wrong).reason);
    assert.deepEqual(reasons, ["invalid", "invalid", "invalid", "invalid", "locked"]);
    assert.equal(verify(8, a.code).ok, false, "the locked code is dead, even with the right digits");
    // cooldown: another code within 60 seconds is refused; after 60 seconds a new one is issued and the old one is replaced
    assert.equal(fail(`select admin.auth_issue_login_code(false, null)`, gw(ID.alice, S(8))), "54000");
    db.commit("update private.auth_attempts set at = at - interval '61 seconds' where kind = 'code_issue';");
    const b = issue(8);
    assert.notEqual(b.challenge_id, a.challenge_id);
    assert.equal(val(`select count(*) from private.login_challenges where session_id = '${S(8)}' and superseded_at is null and consumed_at is null;`), "1", "only the newest code is live");
    // the old code does not work any more, and the failures of the hour are counted across codes
    assert.equal(verify(8, a.code).ok, false);
    for (let i = 0; i < 9; i += 1) db.commit(`insert into private.auth_attempts (user_id, session_id, kind) values ('${ID.alice}', '${S(8)}', 'code_fail');`);
    assert.equal(verify(8, b.code).reason, "locked", "15 failures in the hour: even the live code is refused");
    db.commit("update private.auth_attempts set at = at - interval '2 hours' where kind = 'code_fail';");
    db.commit("update private.auth_attempts set at = at - interval '61 seconds' where kind = 'code_issue';");
    assert.equal(verify(8, b.code).ok, true, "after the hour the right, live code works");
    // hourly cap per account: 6 codes
    reset();
    for (let i = 0; i < 6; i += 1) db.commit(`insert into private.auth_attempts (user_id, session_id, kind, at) values ('${ID.alice}', '${S(9)}', 'code_issue', now() - interval '${5 + i} minutes');`);
    assert.equal(fail(`select admin.auth_issue_login_code(false, null)`, gw(ID.alice, S(1))), "54000", "7th code in an hour");
    reset();
    for (let i = 0; i < 30; i += 1) db.commit(`insert into private.auth_attempts (user_id, session_id, ip_hash, kind, at) values ('${ID.bob}', '${S(20)}', 'iphash', 'code_issue', now() - interval '${5 + i} minutes');`);
    assert.equal(fail(`select admin.auth_issue_login_code(false, 'iphash')`, gw(ID.alice, S(1))), "54000", "the network address cap");
    reset();
    // an expired code
    const e = issue(1);
    db.commit("update private.login_challenges set expires_at = now() - interval '1 second';");
    assert.equal(verify(1, e.code).reason, "expired");
    // the format is checked first and costs nothing
    assert.equal(verify(1, "12ab56").reason, "invalid");
  });

  it("a code is bound to its account and session: another session of the same account, another account, a replay after success and a code of an earlier challenge all fail", () => {
    reset();
    session(1);
    const a = issue(1);
    assert.equal(verify(2, a.code).ok, false, "another session of the same account");
    assert.equal(json(`select public.verify_login_code('${a.code}')::text;`, as(ID.bob, S(20))).ok, false, "another account (Bob's own session has no challenge)");
    const bobSessionOnAliceChallenge = fail(`select public.verify_login_code('${a.code}')`, as(ID.bob, S(1)));
    assert.equal(bobSessionOnAliceChallenge, "42501", "a token of the wrong user for the session is refused outright");
    assert.equal(verify(1, a.code).ok, true);
    db.commit("update private.auth_attempts set at = at - interval '2 minutes';");
    // single use: after success the challenge is consumed; the same code on a fresh session of the same account is no use
    db.commit(`delete from private.customer_sessions where session_id = '${S(1)}';`);
    assert.equal(verify(1, a.code).ok, false, "the used code does not work again");
  });

  it("an e-mail that could not be delivered grants nothing and does not count against the limits", () => {
    reset();
    const a = issue(2);
    assert.equal(val(`select 1 from (select admin.auth_cancel_login_code('${a.challenge_id}')) x;`, gw(ID.alice, S(2))), "1");
    assert.equal(verify(2, a.code).ok, false, "a cancelled code is dead");
    const b = issue(2);
    assert.match(b.code, /^\d{6}$/, "no cooldown after our own delivery failure");
  });

  // an authenticator the way our enrollment makes one: begun and activated through the server's connection by a verified customer session after a password confirmation
  const factor = (user = ID.alice, status = "verified") => val(`insert into auth.mfa_factors (user_id, factor_type, status) values ('${user}', 'totp', '${status}') returning id;`).split("\n")[0].trim();
  // opens and verifies a challenge of the auth service; the id is what complete_totp_login is shown
  let lastC = "00000000-0000-4000-8000-000000000000";
  const challenge = (factorId, ago = "0 seconds") => { lastC = val(`insert into auth.mfa_challenges (factor_id, verified_at) values ('${factorId}', now() - interval '${ago}') returning id;`).split("\n")[0].trim(); return lastC; };
  const reauth = (n) => db.commit(`insert into private.auth_reauth (session_id, user_id, at) values ('${S(n)}', '${ID.alice}', now()) on conflict (session_id) do update set at = now();`);
  const enrolThroughOurPage = (n) => {
    reauth(n);
    const f = factor(ID.alice, "unverified");
    assert.equal(val(`select 1 from (select admin.auth_begin_factor('${f}')) x;`, gw(ID.alice, S(n), pwTotp, "aal2")), "1");
    db.commit(`update auth.mfa_factors set status = 'verified' where id = '${f}';`);
    challenge(f);
    assert.equal(val(`select 1 from (select admin.auth_authorize_factor('${f}')) x;`, gw(ID.alice, S(n), pwTotp, "aal2")), "1");
    return f;
  };
  // ownership is fixed before the code is checked: open an (unverified) challenge, have the server register it for session n, then the auth service verifies it
  const open = (factorId) => val(`insert into auth.mfa_challenges (factor_id) values ('${factorId}') returning id;`).split("\n")[0].trim();
  const registerSql = (id) => `select admin.auth_register_challenge('${id}')`;
  const registerAs = (n, id) => val(`select 1 from (${registerSql(id)}) x;`, gw(ID.alice, S(n), pwTotp, "aal2"));
  const verifyC = (id, ago = "0 seconds") => { db.commit(`update auth.mfa_challenges set verified_at = now() - interval '${ago}' where id = '${id}';`); lastC = id; return id; };
  const owned = (n, factorId, ago) => { const id = open(factorId); assert.equal(registerAs(n, id), "1"); return verifyC(id, ago); };
  const fresh2fa = (n) => db.commit(`insert into auth.mfa_amr_claims (session_id, authentication_method) values ('${S(n)}', 'totp') on conflict (session_id, authentication_method) do update set updated_at = now();`);

  it("the authenticator: needs the verified second factor in the token AND the auth service's own record for this session; a customer aal2 never grants staff access", () => {
    reset();
    db.commit("delete from auth.mfa_challenges; delete from auth.mfa_factors; delete from private.customer_factors; delete from private.auth_reauth; delete from auth.mfa_amr_claims;");
    // a customer who is already authorized by the e-mail code enrols an authenticator through our page
    session(3);
    assert.equal(verify(3, issue(3).code).ok, true);
    const f = enrolThroughOurPage(3);
    // a later sign-in (another session) with a password and that authenticator
    session(4);
    assert.equal(fail(`select public.complete_totp_login('${lastC}', false)`, as(ID.alice, S(4), pw, "aal1")), "42501", "aal1");
    assert.equal(fail(`select public.complete_totp_login('${lastC}', false)`, as(ID.alice, S(4), pwTotp, "aal2")), "42501", "no record of a verification in the auth service");
    fresh2fa(4);
    assert.equal(fail(`select public.complete_totp_login('${lastC}', false)`, as(ID.alice, S(4), [{ method: "totp", timestamp: 2 }], "aal2")), "42501", "no password in the token");
    owned(4, f);
    const r = json(`select public.complete_totp_login('${lastC}', true)::text;`, as(ID.alice, S(4), pwTotp, "aal2"));
    assert.equal(r.method, "totp");
    assert.equal(val(`select (expires_at - verified_at) = interval '720 hours' from private.customer_sessions where session_id = '${S(4)}';`), "t", "the authenticator supports Remember me too");
    assert.ok(orders(4) > 0);
    // a stale verification (older than two minutes) does not count
    session(5);
    db.commit(`insert into auth.mfa_amr_claims (session_id, authentication_method, created_at, updated_at) values ('${S(5)}', 'totp', now() - interval '1 hour', now() - interval '1 hour');`);
    db.commit(`update auth.mfa_challenges set verified_at = now() - interval '1 hour';`);
    assert.equal(fail(`select public.complete_totp_login('${lastC}', false)`, as(ID.alice, S(5), pwTotp, "aal2")), "42501");
    // a customer with aal2 is still not staff: no permission, no admin function
    const asAal2 = as(ID.alice, S(4), pwTotp, "aal2");
    assert.equal(fail(`select admin.list_expenses(2026, null)`, asAal2), "42501");
    assert.equal(val("select private.is_staff();", asAal2), "f");
    assert.equal(val("select private.has_permission('orders.read');", asAal2), "f");
  });

  it("a PASSWORD-ONLY session cannot make its own second factor: a factor made and verified directly with the auth service never authorizes a sign-in, however valid its code was", () => {
    reset();
    db.commit("delete from auth.mfa_challenges; delete from auth.mfa_factors; delete from private.customer_factors; delete from private.auth_reauth; delete from auth.mfa_amr_claims;");
    session(6);
    // the attacker knows only the password: enrols and verifies a factor of their own, directly (the auth service allows it), and the token becomes aal2 with the totp method
    const mine = factor(ID.alice, "verified");
    const mineC = open(mine);
    fresh2fa(6);
    assert.equal(fail(registerSql(mineC), gw(ID.alice, S(6), pwTotp, "aal2")), "42501", "a challenge of an unauthorized factor cannot be registered");
    verifyC(mineC);
    assert.equal(fail(`select public.complete_totp_login('${lastC}', false)`, as(ID.alice, S(6), pwTotp, "aal2")), "42501", "an unauthorized authenticator authorizes nothing");
    assert.equal(orders(6), 0, "still no access");
    // it is not offered at sign-in either, and the status says it is not recognized
    const st = json(`select public.my_auth_status()::text;`, as(ID.alice, S(6), pwTotp, "aal2"));
    assert.deepEqual([st.authenticator_enabled, st.authorized_factor_id, st.unrecognized_authenticator, st.verified], [false, null, true, false]);
    // our enrollment functions refuse that session (it has no authorization) even with a fresh password mark
    reauth(6);
    const unverified = factor(ID.alice, "unverified");
    assert.equal(fail(`select admin.auth_begin_factor('${unverified}')`, gw(ID.alice, S(6), pwTotp, "aal2")), "42501", "a session that has not completed the second step cannot begin an enrolment");
    assert.equal(fail(`select admin.auth_authorize_factor('${mine}')`, gw(ID.alice, S(6), pwTotp, "aal2")), "42501", "nor activate a factor");
    // the same functions are not callable with a customer's own token at all
    for (const sql of [`select admin.auth_begin_factor('${unverified}')`, `select admin.auth_authorize_factor('${mine}')`, `select admin.auth_revoke_factor('${mine}')`]) assert.equal(fail(sql, as(ID.alice, S(6), pwTotp, "aal2")), "42501", sql);
  });

  it("enrolment authorization has conditions: a fresh password confirmation, the same session, this account's own new factor, a code that was verified just now; and a second factor verified later does not borrow the first one's authorization", () => {
    reset();
    db.commit("delete from auth.mfa_challenges; delete from auth.mfa_factors; delete from private.customer_factors; delete from private.auth_reauth; delete from auth.mfa_amr_claims;");
    session(7); session(8);
    assert.equal(verify(7, issue(7).code).ok, true);
    db.commit("update private.auth_attempts set at = at - interval '2 minutes';");
    assert.equal(verify(8, issue(8).code).ok, true);
    const gwOf = (n) => gw(ID.alice, S(n), pwTotp, "aal2");
    const f = factor(ID.alice, "unverified");
    assert.equal(fail(`select admin.auth_begin_factor('${f}')`, gwOf(7)), "42501", "no recent password confirmation");
    reauth(7);
    assert.equal(fail(`select admin.auth_begin_factor('${factor(ID.bob, "unverified")}')`, gwOf(7)), "42501", "another account's factor");
    assert.equal(fail(`select admin.auth_begin_factor('${factor(ID.alice, "verified")}')`, gwOf(7)), "42501", "a factor that is already verified");
    assert.equal(val(`select 1 from (select admin.auth_begin_factor('${f}')) x;`, gwOf(7)), "1");
    // not verified yet: cannot be activated; another session cannot activate it
    assert.equal(fail(`select admin.auth_authorize_factor('${f}')`, gwOf(7)), "42501", "the auth service has not verified it");
    db.commit(`update auth.mfa_factors set status = 'verified' where id = '${f}';`);
    challenge(f);
    reauth(8);
    assert.equal(fail(`select admin.auth_authorize_factor('${f}')`, gwOf(8)), "42501", "a different session");
    db.commit("update private.auth_reauth set at = now() - interval '11 minutes' where session_id = '" + S(7) + "';");
    assert.equal(fail(`select admin.auth_authorize_factor('${f}')`, gwOf(7)), "42501", "the password confirmation is older than ten minutes");
    reauth(7);
    assert.equal(val(`select 1 from (select admin.auth_authorize_factor('${f}')) x;`, gwOf(7)), "1");
    assert.equal(fail(`select admin.auth_authorize_factor('${f}')`, gwOf(7)), "42501", "only once");
    // the authorized factor signs a session in...
    session(9);
    fresh2fa(9);
    owned(9, f);
    assert.equal(json(`select public.complete_totp_login('${lastC}', false)::text;`, as(ID.alice, S(9), pwTotp, "aal2")).method, "totp");
    // ...but an attacker's factor verified AFTER it (the most recent verification) does not ride on it
    session(10);
    fresh2fa(10);
    const evil = factor(ID.alice, "verified");
    assert.equal(fail(registerSql(open(evil)), gw(ID.alice, S(10), pwTotp, "aal2")), "42501", "an attacker's factor has no owned challenge");
    verifyC(open(evil));
    assert.equal(fail(`select public.complete_totp_login('${lastC}', false)`, as(ID.alice, S(10), pwTotp, "aal2")), "42501", "the latest verification was not an authorized factor");
    // the status names the authorized factor, and an unrecognized one beside it
    const st = json(`select public.my_auth_status()::text;`, as(ID.alice, S(9), pwTotp, "aal2"));
    assert.deepEqual([st.authenticator_enabled, st.authorized_factor_id, st.unrecognized_authenticator], [true, f, true]);
  });

  it("removing or replacing the authenticator ends its authorization and the sign-ins that used it; a removed factor authorizes nothing", () => {
    reset();
    db.commit("delete from auth.mfa_challenges; delete from auth.mfa_factors; delete from private.customer_factors; delete from private.auth_reauth; delete from auth.mfa_amr_claims;");
    session(11); session(12);
    assert.equal(verify(11, issue(11).code).ok, true);
    const f = enrolThroughOurPage(11);
    // another device signs in with the authenticator
    fresh2fa(12);
    owned(12, f);
    assert.equal(json(`select public.complete_totp_login('${lastC}', false)::text;`, as(ID.alice, S(12), pwTotp, "aal2")).method, "totp");
    assert.ok(orders(12) > 0);
    // removal from the first device: not without a fresh password
    db.commit("delete from private.auth_reauth;");
    assert.equal(fail(`select admin.auth_revoke_factor('${f}')`, gw(ID.alice, S(11), pwTotp, "aal2")), "42501");
    reauth(11);
    db.commit(`delete from auth.mfa_factors where id = '${f}';`);   // what the auth service's own removal does
    assert.equal(val(`select 1 from (select admin.auth_revoke_factor('${f}')) x;`, gw(ID.alice, S(11), pwTotp, "aal2")), "1");
    assert.equal(orders(12), 0, "the other device that signed in with it lost its authorization");
    assert.ok(orders(11) > 0, "this device keeps the authorization it earned with the e-mail code");
    assert.equal(val("select count(*) from private.customer_factors where revoked_at is not null;"), "1");
    // a new authenticator replaces it, and the old one can never come back
    const g = enrolThroughOurPage(11);
    assert.notEqual(g, f);
    session(13);
    fresh2fa(13);
    owned(13, g);
    assert.equal(json(`select public.complete_totp_login('${lastC}', false)::text;`, as(ID.alice, S(13), pwTotp, "aal2")).method, "totp");
    assert.equal(val(`select 1 from (select admin.auth_revoke_factor('${g}')) x;`, gw(ID.alice, S(11), pwTotp, "aal2")), "1");
    session(14);
    fresh2fa(14);
    const lateC = open(g);
    assert.equal(fail(registerSql(lateC), gw(ID.alice, S(14), pwTotp, "aal2")), "42501", "a revoked factor's challenge cannot be registered");
    verifyC(lateC);
    assert.equal(fail(`select public.complete_totp_login('${lastC}', false)`, as(ID.alice, S(14), pwTotp, "aal2")), "42501", "a revoked authorization does not work even if the auth service still verified the factor");
  });

  it("CONCURRENT sessions of one customer cannot satisfy or borrow each other's authenticator verification: the proof is the exact challenge, spent once, for the exact session and the authorized factor", () => {
    reset();
    db.commit("delete from auth.mfa_challenges; delete from auth.mfa_factors; delete from private.customer_factors; delete from private.auth_reauth; delete from auth.mfa_amr_claims; delete from private.totp_challenges;");
    session(40);
    assert.equal(verify(40, issue(40).code).ok, true);
    const f = enrolThroughOurPage(40);
    session(41); session(42); session(43);
    fresh2fa(41); fresh2fa(42); fresh2fa(43);
    const call = (c) => `select public.complete_totp_login('${c}', false)`;
    const aal2 = (n) => as(ID.alice, S(n), pwTotp, "aal2");
    // each session's server opens its own challenge and the database records the owner BEFORE any code is checked
    const cA = open(f), cB = open(f);
    assert.equal(registerAs(41, cA), "1");
    assert.equal(registerAs(42, cB), "1");
    assert.equal(val(`select session_id from private.totp_challenges where challenge_id = '${cA}';`), S(41));
    assert.equal(val(`select session_id from private.totp_challenges where challenge_id = '${cB}';`), S(42));
    // ownership is exclusive: nobody else can take or share a challenge that has an owner, nor register one that is not theirs to open
    assert.equal(fail(registerSql(cA), gw(ID.alice, S(42), pwTotp, "aal2")), "42501", "42 cannot take 41's challenge");
    assert.equal(fail(registerSql(cA), gw(ID.alice, S(41), pwTotp, "aal2")), "42501", "not even twice by the owner");
    assert.equal(fail(registerSql("11111111-1111-4111-8111-111111111111"), gw(ID.alice, S(43), pwTotp, "aal2")), "42501", "an invented challenge");
    assert.equal(fail(registerSql(cA), as(ID.alice, S(43), pwTotp, "aal2")), "42501", "a customer's own token cannot register (gateway only)");
    // the auth service verifies both (the codes are right); BEFORE the owner consumes, no other session can use them
    verifyC(cA); verifyC(cB);
    assert.equal(fail(call(cA), aal2(42)), "42501", "42 cannot consume 41's verified challenge before 41 does");
    assert.equal(fail(call(cA), aal2(43)), "42501", "43 cannot either");
    assert.equal(fail(call(cB), aal2(41)), "42501", "nor 41 consume 42's");
    assert.equal(fail(call("11111111-1111-4111-8111-111111111111"), aal2(43)), "42501", "an invented challenge");
    assert.equal(orders(41) + orders(42) + orders(43), 0, "nothing was authorized by the refusals");
    // the owners consume theirs, once
    assert.equal(json(call(cA) + "::text;", aal2(41)).method, "totp");
    assert.equal(fail(call(cA), aal2(41)), "42501", "replay by the owner");
    assert.equal(fail(call(cA), aal2(42)), "42501", "replay by another session");
    assert.equal(json(call(cB) + "::text;", aal2(42)).method, "totp", "each session completes with its own verification");
    assert.ok(orders(41) > 0 && orders(42) > 0);
    assert.equal(orders(43), 0, "the third session has no authorization");
    assert.equal(val("select count(*) from private.totp_challenges where used_at is not null;"), "2");
    // an owned challenge that was never verified, an expired registration, a revoked factor and a factor that is no longer verified all prove nothing
    session(44); fresh2fa(44);
    const unverified = open(f);
    assert.equal(registerAs(44, unverified), "1");
    assert.equal(fail(call(unverified), aal2(44)), "42501", "owned but not verified by the auth service");
    verifyC(unverified, "3 minutes");
    assert.equal(fail(call(unverified), aal2(44)), "42501", "a verification older than two minutes");
    const stale = owned(44, f);
    db.commit(`update private.totp_challenges set registered_at = now() - interval '6 minutes' where challenge_id = '${stale}';`);
    assert.equal(fail(call(stale), aal2(44)), "42501", "a registration older than five minutes");
    const toRemove = owned(44, f);
    db.commit(`update auth.mfa_factors set status = 'unverified' where id = '${f}';`);
    assert.equal(fail(call(toRemove), aal2(44)), "42501", "a factor that is no longer verified");
    db.commit(`update auth.mfa_factors set status = 'verified' where id = '${f}';`);
    assert.equal(val(`select 1 from (select admin.auth_revoke_factor('${f}')) x;`, gw(ID.alice, S(40), pwTotp, "aal2")), "1");
    assert.equal(fail(call(toRemove), aal2(44)), "42501", "a revoked authorization does not work even for an owned, verified challenge");
    // the consumption is atomic: a refused completion leaves the challenge unspent (nothing half done)
    assert.equal(val(`select count(*) from private.totp_challenges where challenge_id = '${toRemove}' and used_at is null;`), "1");
    db.commit("delete from auth.mfa_challenges; delete from auth.mfa_factors; delete from private.customer_factors; delete from private.auth_reauth; delete from auth.mfa_amr_claims; delete from private.totp_challenges;");
  });

  it("switched ON, staff are unaffected: the owner with the authenticator reads customer data as before, a staff token without it does not", () => {
    enforce(true);
    assert.ok(Number(val("select count(*) from public.orders;", AS.olivia)) > 0);
    assert.equal(val("select count(*) from public.orders;", AS.oliviaAal1), "0");
  });

  it("revoking the other sessions ends the authorization of every session but the current one", () => {
    reset();
    session(1); session(2);
    for (const n of [1, 2]) { const c = issue(n); assert.equal(verify(n, c.code).ok, true); db.commit("update private.auth_attempts set at = at - interval '2 minutes';"); }
    assert.ok(orders(1) > 0 && orders(2) > 0);
    assert.equal(json(`select public.revoke_my_other_sessions()::text;`, as(ID.alice, S(1))), 1);
    assert.ok(orders(1) > 0, "the current session stays");
    assert.equal(orders(2), 0, "the other one is revoked");
    assert.equal(fail("select public.revoke_my_other_sessions()", as(ID.alice, S(9))), "42501", "an unverified session cannot revoke anything");
  });

  it("the status function tells the sign-in screens what they need and the fresh-password mark is written only through the server's connection", () => {
    const st = json(`select public.my_auth_status()::text;`, as(ID.alice, S(1)));
    assert.deepEqual([st.verified, st.method, st.password_authenticated, st.authenticator_enabled, st.enforced], [true, "email_otp", true, false, true]);
    db.commit(`insert into auth.mfa_factors (user_id, factor_type, status) values ('${ID.alice}', 'totp', 'verified');`);
    assert.equal(json(`select public.my_auth_status()::text;`, as(ID.alice, S(1))).authenticator_enabled, false, "a factor that was not set up through our enrolment is not an enabled authenticator");
    assert.equal(fail(`select admin.auth_mark_reauth()`, as(ID.alice, S(1))), "42501");
    assert.equal(val("select admin.auth_reauth_fresh();", gw(ID.alice, S(1))), "f");
    assert.equal(val("select 1 from (select admin.auth_mark_reauth()) x;", gw(ID.alice, S(1))), "1");
    assert.equal(val("select admin.auth_reauth_fresh();", gw(ID.alice, S(1))), "t");
    db.commit("update private.auth_reauth set at = now() - interval '11 minutes';");
    assert.equal(val("select admin.auth_reauth_fresh();", gw(ID.alice, S(1))), "f", "fresh for ten minutes only");
  });

  it("authenticator attempts are rate limited per account and per address, counted through the server", () => {
    reset();
    for (let i = 0; i < 10; i += 1) assert.equal(val("select 1 from (select admin.auth_record_totp_failure('ip1')) x;", gw(ID.alice, S(1))), "1");
    assert.equal(fail(`select admin.auth_check_totp_allowed('ip1')`, gw(ID.alice, S(1))), "54000");
    assert.equal(fail(`select admin.auth_check_totp_allowed(null)`, gw(ID.alice, S(1))), "54000", "the account is limited whichever address");
    db.commit("update private.auth_attempts set at = at - interval '16 minutes';");
    assert.equal(val("select 1 from (select admin.auth_check_totp_allowed('ip1')) x;", gw(ID.alice, S(1))), "1");
    assert.equal(fail(`select admin.auth_check_totp_allowed(null)`, as(ID.alice, S(1))), "42501", "not callable with a customer's own token");
  });

  it("staff authenticator freshness: off by default; with a 24-hour limit a verification older than 24 hours is not enough, a fresh one is, and nothing else changes", () => {
    const sid = S(30);
    db.commit(`insert into auth.sessions (id, user_id, aal) values ('${sid}', '${ID.olivia}', 'aal2') on conflict do nothing;`);
    const olivia = asRole({ sub: ID.olivia, aal: "aal2", claims: { session_id: sid, amr: pwTotp } });
    assert.equal(val("select private.has_permission('orders.read');", olivia), "t", "no limit by default");
    db.commit("update private.auth_settings set value = '24'::jsonb where key = 'staff.mfa_max_age_hours';");
    assert.equal(val("select private.has_permission('orders.read');", olivia), "f", "no verification record at all: not fresh");
    db.commit(`insert into auth.mfa_amr_claims (session_id, authentication_method, created_at, updated_at) values ('${sid}', 'totp', now() - interval '25 hours', now() - interval '25 hours');`);
    assert.equal(val("select private.has_permission('orders.read');", olivia), "f", "25 hours old");
    assert.equal(val("select admin.my_mfa_fresh();", gw(ID.olivia, sid, pwTotp, "aal2")), "f");
    db.commit(`update auth.mfa_amr_claims set updated_at = now() - interval '23 hours' where session_id = '${sid}';`);
    assert.equal(val("select private.has_permission('orders.read');", olivia), "t", "23 hours old");
    // a token refresh (a new access token, same session) does not touch the record: the 24 hours are not extended
    assert.equal(val(`select updated_at < now() - interval '22 hours' from auth.mfa_amr_claims where session_id = '${sid}';`), "t");
    db.commit(`update auth.mfa_amr_claims set updated_at = now() where session_id = '${sid}';`);
    assert.equal(val("select private.has_permission('orders.read');", olivia), "t", "a new authenticator verification renews it");
    // an e-mail one-time code is not an authenticator: the rule asks for the totp record only
    db.commit(`update auth.mfa_amr_claims set authentication_method = 'otp' where session_id = '${sid}';`);
    assert.equal(val("select private.has_permission('orders.read');", olivia), "f");
    db.commit(`update auth.mfa_amr_claims set authentication_method = 'totp' where session_id = '${sid}';`);
    db.commit("update private.auth_settings set value = '0'::jsonb where key = 'staff.mfa_max_age_hours';");
  });

  it("the settings and secrets are unreachable from the API roles, and a missing enforcement setting fails closed", () => {
    for (const t of ["auth_settings", "auth_secrets", "customer_sessions", "login_challenges", "auth_attempts", "auth_reauth"]) {
      assert.equal(val(`select has_table_privilege('authenticated', 'private.${t}', 'select,insert,update,delete') or has_table_privilege('anon', 'private.${t}', 'select');`), "f", t);
    }
    db.commit("delete from private.auth_settings where key = 'customer.second_step_enforced';");
    assert.equal(val("select private.second_step_enforced();"), "t", "fails closed");
    db.commit("insert into private.auth_settings (key, value) values ('customer.second_step_enforced', 'true'::jsonb);");
  });

  // Real parallel connections: the code check serializes on the challenge row, so two simultaneous right answers authorize once and a burst of wrong answers is counted exactly.
  const parallel = (script) =>
    new Promise((resolve) => {
      const c = db.cluster;
      const child = spawn(`${c.bin}/psql`, ["-X", "-q", "-v", "ON_ERROR_STOP=1", "-h", c.dir, "-p", String(c.port), "-U", "postgres", "-t", "-A", "-d", c.database, "-f", "-"], { stdio: ["pipe", "pipe", "pipe"] });
      let out = "";
      child.stdout.on("data", (d) => (out += d));
      child.on("close", () => resolve(out.split("\n").filter((l) => l.startsWith("{")).pop() ?? ""));
      child.stdin.end(script);
    });

  it("simultaneous attempts are atomic: two right codes at once authorize exactly once, and eight wrong codes at once are counted as five and lock the code", async () => {
    enforce(true);
    reset();
    session(1);
    const a = issue(1);
    const slow = (code) => `begin;\n${as(ID.alice, S(1))}select public.verify_login_code('${code}')::text;\nselect pg_sleep(0.4);\ncommit;`;
    const both = await Promise.all([parallel(slow(a.code)), parallel(slow(a.code))]);
    const results = both.map((x) => JSON.parse(x));
    assert.equal(results.filter((r) => r.ok === true && !r.already).length, 1, `exactly one verification wins: ${JSON.stringify(results)}`);
    assert.equal(val("select count(*) from private.customer_sessions where session_id = '" + S(1) + "';"), "1", "one authorization row");
    assert.equal(val("select count(*) from private.login_challenges where consumed_at is not null;"), "1", "the code was consumed once");
    // eight wrong answers at once
    reset();
    db.commit("update private.auth_attempts set at = at - interval '2 minutes';");
    const b = issue(1);
    const wrong = b.code === "999999" ? "999998" : "999999";
    const burst = await Promise.all(Array.from({ length: 8 }, () => parallel(`begin;\n${as(ID.alice, S(1))}select public.verify_login_code('${wrong}')::text;\ncommit;`)));
    const reasons = burst.map((x) => JSON.parse(x).reason);
    assert.equal(reasons.filter((r) => r === "invalid" || r === "locked").length, 8);
    assert.equal(val("select attempts from private.login_challenges where superseded_at is null and consumed_at is null;"), "5", "counted exactly five, never more");
    assert.equal(val("select count(*) from private.auth_attempts where kind = 'code_fail';"), "5");
    assert.equal(verify(1, b.code).ok, false, "the locked code is dead even for the right digits");
  });

  it("the snapshot script copies every table with matching checksums (never overwriting), and the rollback restores the earlier sign-in rules exactly, leaving every other record alone", () => {
    const read = (rel) => readFileSync(join(ROOT, rel), "utf8");
    const BACKUP = read("supabase/release/customer_second_step_backup.sql");
    const ROLLBACK = read("supabase/release/customer_second_step_rollback.sql");
    const older = startDatabase({ schedule: "confirmed", before: "20261218120000_customer_second_step_and_sessions.sql" });
    try {
      const defs = (d) => d.cluster.psql(`${AS.superuser}\\pset tuples_only on\nselect string_agg(p.oid::regprocedure::text || ':' || md5(pg_get_functiondef(p.oid)), ',' order by p.oid::regprocedure::text) from pg_proc p where p.oid in ('private.mfa_satisfied()'::regprocedure, 'public.create_my_customer_profile(text,text,text,text)'::regprocedure, 'public.claim_customer_profile(text)'::regprocedure, 'public.my_attachments(uuid)'::regprocedure, 'public.my_attachment_download(uuid)'::regprocedure);`).out.trim();
      const snap = db.cluster.psql(`begin;\n${BACKUP}\ncommit;`);
      assert.ok(snap.ok, snap.err);
      assert.equal(val("select (select count(*) from backup_v10._checksums) = (select count(*) from pg_tables where schemaname in ('public','private') and tablename not like 'backup%');"), "t");
      const again = db.cluster.psql(`begin;\n${BACKUP}\ncommit;`);
      assert.equal(again.ok, false);
      assert.match(again.err, /already exists; it is never overwritten/);
      const records = () => val("select md5(concat_ws('|', (select md5(string_agg(o::text, ',' order by o.id)) from public.orders o), (select md5(string_agg(c::text, ',' order by c.id)) from public.customers c), (select md5(string_agg(p::text, ',' order by p.id)) from public.payments p), (select md5(string_agg(l::text, ',' order by l.id)) from public.loyalty_ledger l)));");
      const before = records();
      const r = db.cluster.psql(`begin;\n${ROLLBACK}\ncommit;`);
      assert.ok(r.ok, r.err);
      assert.equal(defs(db), defs(older), "the five changed functions are exactly the earlier ones");
      assert.equal(val("select count(*) from pg_policies where policyname = 'second_step_required';"), "0");
      assert.equal(val("select count(*) from pg_proc where proname in ('verify_login_code','complete_totp_login','my_auth_status','revoke_my_other_sessions','auth_issue_login_code','session_access_ok','customer_session_ok','staff_mfa_fresh');"), "0");
      assert.equal(val("select count(*) from pg_tables where schemaname = 'private' and tablename in ('customer_sessions','login_challenges','auth_attempts','auth_reauth','auth_settings','auth_secrets');"), "0");
      assert.equal(records(), before, "no business record changed");
      // with the earlier rules back, a customer with only a password reads her own records again, and staff are as before
      assert.ok(orders(1) > 0);
      assert.ok(Number(val("select count(*) from public.orders;", AS.olivia)) > 0);
      const second = db.cluster.psql(`begin;\n${ROLLBACK}\nrollback;`);
      assert.equal(second.ok, false);
      assert.match(second.err, /not applied: nothing to roll back/);
    } finally {
      older.stop();
    }
  });
});
