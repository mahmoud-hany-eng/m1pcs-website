# Authentication and session security (PLAT-0021)

Status: implemented and tested locally; NOT applied to hosted DEV. Hosted release needs the owner's explicit approval (see "Release plan").

## What the owner asked for, and what was built

| Area | Behaviour |
|---|---|
| Customer password | Minimum **8** characters (was 12). Maximum (72 bytes), the common-password screen and the distinct-character rule are kept. Staff keep **12** on every route the application controls. Existing customers are not forced to change anything. |
| Second step | A customer signs in with email + password, then must verify with an **email code** or, if enrolled, an **authenticator app**. No second step, no customer data. |
| Email code | 6 digits from the database's cryptographic generator, 10 minutes, single use, 5 wrong tries per code, 60 s between codes, 6 codes/hour/account, 30 codes/hour/network address, 15 wrong tries/hour/account across all codes. Stored only as an HMAC keyed with a database-held secret and bound to code id + account + session + purpose. Sent only after the password was accepted, to the account's own address, only through the server's secret connection. |
| Authenticator | The auth service's native TOTP factor, **set up only through the Security page** (see "Enrolment authorization"). Verified on the server with `mfa.challenge` then `mfa.verify` (the server holds the challenge id); attempts are counted (10 failures / 15 min / account, 40 / address) before and after. The database then records the authorization only if the token is `aal2` with `password` and `totp`, the auth service's own record (`auth.mfa_amr_claims`) shows a TOTP verification for this session in the last 2 minutes, **and the exact challenge the server presents (`p_challenge`) is OWNED by this session**: before the code is checked, the server opens the challenge and registers it through the gateway (`admin.auth_register_challenge`; the owner is taken from the verified token, never from a parameter) against this customer, this session and an authorized, not revoked factor (`private.totp_challenges`); if registration fails the code is never sent to the auth service. Completion consumes the row atomically, only for its owning session, once, within 5 minutes of registration, and the auth service's own record must show that challenge verified in the last 2 minutes for a still-authorized factor. Ownership therefore depends neither on the id being secret nor on timing: another session can neither register nor consume it, before or after use, so concurrent sessions of an account cannot satisfy or borrow each other's. The auth service also refuses a second factor from an aal1 session once the account has a verified one. |
| Sessions | **7 days**, or **30 days** with Remember me (unchecked by default). The deadline is computed in the database when the second step completes, stored with the session id, and **never moves** (a token refresh does not touch it). Checked on every protected read. Cookies are capped to the remaining lifetime. |
| Developer / staff | Unchanged permissions and mandatory authenticator. Optional **maximum age of the authenticator verification** (`staff.mfa_max_age_hours`, set it to 24): measured from the auth service's own record for the session, not renewed by refresh, one extra gateway call per staff request. Off (0) until the owner turns it on. |

## How the database enforces it (not just middleware)

* `private.customer_sessions` holds one row per authorized customer session: user, **session id**, method, remember, `verified_at`, `expires_at`, `revoked_at`.
* `private.customer_session_ok()` is true only if the token's `session_id` has a row for the token's user that is not revoked, not past `expires_at`, **and** the auth service still holds that session (`auth.sessions`) for that user. Signing out, a password reset or any revocation ends it at once, whatever the access token's remaining life.
* A **RESTRICTIVE** policy `second_step_required` on every table a customer can read (customers, customer_accounts, quotations, quotation_lines, orders, order_items, order_tracking_events, payments, loyalty_ledger, order_refunds, order_refund_items, order_packages, order_package_events; `loyalty_balances` is a security-invoker view) and a check inside the four customer functions (`create_my_customer_profile`, `claim_customer_profile`, `my_attachments`, `my_attachment_download`) require `private.session_access_ok()`: an authorized customer session, **or** active staff who pass the authenticator rule. Direct REST, RPC and receipt downloads are therefore refused with a bare password session.
* Rows are written only by `public.verify_login_code` (the code) and `public.complete_totp_login` (the authenticator). Both require `password` in the token's signed `amr`, so a session that began with an email link, a one-time code of the auth service, a magic link or a **recovery link** can never be authorized. They also require the auth service to hold the very session. Nothing is read from user metadata or from the browser.
* Issuing a code (`admin.auth_issue_login_code`) works only through the server's gateway role (`private.via_gateway()`), so a customer calling the database with their own token can never read a code. The gateway passes the claims the server verified (the real `aal` and `amr`), never a synthesized `aal2`.
* The switch `private.auth_settings 'customer.second_step_enforced'` (false at install; **a missing row means enforced**). The application has its own `CUSTOMER_SECOND_STEP=on`.

## Enrolment authorization (the trust boundary)

A native authenticator factor proves only that someone holding a password also holds a secret **they chose**. If a password-only session could enrol and verify its own factor, a stolen password would defeat the second step. So only factors set up through our page count:

1. `admin.auth_begin_factor(factor)` (server connection only) runs right after the auth service creates the unverified factor. It requires a **fully authorized customer session** and a **password confirmation in the last 10 minutes**, and a new factor of this account (created in the last 15 minutes).
2. `admin.auth_authorize_factor(factor)` runs after the auth service verified the first code. It requires the same account and **the same session that began it**, a fresh password confirmation, a verified factor and a successful verification of that factor in the last 2 minutes. Only then is the factor usable for sign-in.
3. `public.complete_totp_login(challenge, remember)` accepts a session only with a spent-once verified challenge of an authorized, not revoked factor (see the table). A factor made directly with the auth API (by anyone, including a verified session) is never authorized; it does not enable the authenticator option in the status either (`unrecognized_authenticator` is reported).
4. Removal or replacement (`admin.auth_revoke_factor`, after the auth service removed the factor) revokes the factor's authorization **and every other session that signed in with an authenticator**; the application also signs the other devices out.
5. The email code stays available for every customer: it is the recovery path.

Not achievable without a privileged credential: stopping a *verified* session from creating or deleting factors directly in the auth service (it cannot be blocked or notified from the database without touching managed tables). Such factors never authorize anything, but no notice email is sent for them.

## Verification on the real service

`supabase/tests/real/real-stack.second-step.test.mjs` runs against the official stack (Auth, REST layer, Postgres, Mailpit). It was executed with the CLI's native runtime (no Docker): `SUPABASE_EXPERIMENTAL_STACK_ENABLED=1 SUPABASE_NATIVE_POSTGRES_USER=<non-root user> supabase start --runtime native -x realtime,storage,functions,studio`, then `supabase db reset`, then the tests with `M1_STACK_URL`, `M1_STACK_ANON_KEY`, `M1_STACK_DB_URL` (and the local default JWT secret) in the environment.

## Alternate authentication paths

| Path | Result |
|---|---|
| Password sign-in | Gets a session with `password` in `amr`; needs the second step. |
| Sign-in with an email one-time code / magic link (direct auth API) | Session has no `password` in `amr`: cannot be given a code or an authorization; reads nothing (tested with `otp` and `recovery` tokens). The site never offers these; the auth service still accepts them, which is why the database does not trust them. |
| Email confirmation link | Same as above; the confirmation page sends the person to sign in. |
| Password recovery | The recovery session can only choose a new password; afterwards **all sessions of the account end** and the person signs in again with password + second step. |
| Token refresh | Same session id, same authorization row, same deadline. |
| MFA enroll / verify through the auth API | The token becomes `aal2`, but no authorization row is written, and a factor not set up through our page never qualifies (tested on the real service). |

## Staff password policy: an honest limitation

The auth service has **one project-wide** minimum password length. Lowering it to 8 for customers (`minimum_password_length = 8`, and the same value in the hosted project's Auth settings) lowers it for staff too **at the auth API**. What is enforced for staff is: the application's reset page requires 12 for anyone the staff check does not clearly identify as a customer; staff must have an enrolled authenticator (`aal2`) to use any staff function, so a weak staff password alone gives no staff access. A staff member who calls the auth API directly can still set a password of 8 or more characters; stricter per-role enforcement would need the paid password-verification hook. This is reported, not hidden.

## Lost authenticator: an honest limitation (decided: email code only)

The auth service allows a **verified** factor to be removed only from a session that already used it (assurance level 2). A customer who lost the app therefore cannot remove it themselves, and this release does **not** bypass that rule (no direct deletion from the auth tables, no service-role key). They are not locked out: the second step always accepts the **email code**, and every security change they can still make needs the password again. Removing a dead factor is an owner/operator action (auth admin API) that needs the owner's approval of a service-role mechanism. Decision requested in the report.

## Developer testing without losing the developer session

The repeated authenticator prompts happen because staff and customers share one browser cookie jar and one session cookie: signing in as a customer replaces the developer session, and the next developer sign-in needs the password and an authenticator code again. The design keeps the cookie model (changing it is a larger, riskier change). Use **separate browser profiles** (or a private window) for customer testing; the developer profile then keeps its session for the 24-hour window. Signing out ends the session for real. A "remember this browser across sign-outs" mechanism would be a trusted-device cookie; its design and risks are listed in the report and **not implemented**.

## Existing sessions and owner lockout

* The database migration changes nothing visible (enforcement off). The application with `CUSTOMER_SECOND_STEP` unset behaves as before.
* When enforcement is switched on, every existing **customer** session lacks an authorization row and is asked for the second step once (no lockout: the email code is always available). Staff are not affected.
* The staff age limit is off until `staff.mfa_max_age_hours` is set. Before setting it the owner should sign in once and complete the authenticator step, then set 24. If anything goes wrong the owner can set it back to 0 with the operator SQL below (no application access is needed).

## Release plan (staged; needs approval)

1. Take the internal snapshot `backup_v10` (`supabase/release/customer_second_step_backup.sql`) and verify the checksums.
2. Apply `20261218120000_customer_second_step_and_sessions.sql` (enforcement off, staff limit off). Verify the existing site still works.
3. Hosted Auth settings (owner, in the dashboard): minimum password length 8; keep email confirmation and the existing email templates; keep TOTP enroll/verify enabled; leave the SMTP settings alone.
4. Create a restricted Resend key ("sending access", the existing verified domain), set `RESEND_API_KEY` and `AUTH_EMAIL_FROM` on the DEV deployment. **Needs approval.**
5. Deploy the application with `CUSTOMER_SECOND_STEP` still off; then set it to `on` and, at the same time, set `customer.second_step_enforced` to true:
   `update private.auth_settings set value = 'true'::jsonb where key = 'customer.second_step_enforced';`
6. Test a customer sign-in (email code), enrol an authenticator, test the authenticator path, test Remember me.
7. After a successful owner authenticator sign-in: `update private.auth_settings set value = '24'::jsonb where key = 'staff.mfa_max_age_hours';`

Rollback: `supabase/release/customer_second_step_rollback.sql` (rehearsed by a test); also switch `CUSTOMER_SECOND_STEP` off. Owner recovery without the application: set `staff.mfa_max_age_hours` to 0 and `customer.second_step_enforced` to false with the SQL above, using the project's SQL editor.

## Free tier

Supabase Free and Vercel Hobby only: no Pro session timeboxing, no auth hooks, no paid dependency. Email codes use the Resend HTTP API with a separate key (the account's existing plan; each sign-in with the email method sends one message, and a resend sends another; choosing the authenticator sends none).

## Removing the authenticator: partial failure

The factor is removed at the auth service first; then `revoke_factor` closes its record and ends the authorization of sign-ins that used it. A failure of that step is retried once and reported to the person ("it can no longer be used to sign in, but we could not finish tidying its record", other devices and notice reported separately, "contact support"); the removed factor cannot sign anyone in because the auth service no longer holds it, and the aftermath still ends every other session's authorization. No error text is shown.

## PLAT-0022: first enrolment without a second password entry, the signup continuation, the staff trusted browser

**First enrolment (customers).** After the e-mail code of a password sign-in (or a new signup session) the server opens a 20-minute window on THAT session only (`private.customer_sessions.enroll_until`, `admin.auth_open_first_enrollment`). While it is open, `admin.auth_enroll_allowed()` is true and the two enrolment functions accept it instead of the "password confirmed in the last 10 minutes" mark. It is never opened for an authenticator session, a session older than 20 minutes, a revoked one, or an account that already has any authenticator (an unrecognized one counts); it is spent by the activation; removal and replacement never accept it (they need the password). An unfinished earlier attempt is closed when a new one begins (one pending enrolment). The setup page shows the QR code by itself; if the window has run out it asks for the password, exactly as the Security page does.

**Signup continuation.** At a NEW signup the server stores a one-way hash of a random 256-bit secret (`private.signup_continuations`) and keeps the secret only in an HttpOnly cookie of the browser that signed up (together with the address, so "send the link again" needs no typing; nothing is in an address). The confirmation link opened in that browser may turn the confirmation session into the first customer session ONCE (`method = 'signup'`, 7 days): the account must be brand new and confirmed within 15 minutes, have no earlier customer session, the session must be live and not a recovery session, and the secret must match. Another browser, an old account, a recovery or magic link, a second use or an expired continuation (24 h) get nothing and sign in normally. "Secure your account" (`/auth/welcome`) is shown once; "No" goes on to the dashboard, "Yes" opens the first-enrolment window and the setup page shows the QR code at once (no e-mail code, no password: the confirmation was the proof).

**Staff trusted browser.** The existing gateway and database accept staff only on a second-level token the auth service confirms (`private.mfa_satisfied()`), and the auth service cannot issue one without an authenticator code, so a trusted browser cannot be a token. It is a SEPARATE, database-validated authorization: after a genuine authenticator verification (`admin.auth_trust_browser`: a real aal2 session and a TOTP record from the last 5 minutes) a record is made with a hash of a random secret, the fixed deadline (24 h from that verification), and fingerprints of the password hash and the set of verified authenticators. The browser keeps `<record>.<secret>` in an HttpOnly cookie. A later PASSWORD sign-in is bound by the server (`admin.auth_bind_trusted_browser`, never a boolean from the browser); `private.mfa_satisfied()` then returns `strict (aal2, fresh) OR trusted_session_ok()`. `trusted_session_ok()` requires: the bound session is live in the auth service, the same account, the record unrevoked and before its deadline, the staff member active, and both fingerprints unchanged. So the trust ends by itself on a password change, a change of authenticators, deactivation, a role change (trigger), a permission change (trigger), "Forget this device", "End trust on all my browsers" or an owner's `admin.revoke_staff_trusted_browsers`, and a sign-out ends the session it was bound to while the browser's trust stays. The token is never altered: the staff functions are called with the real first-level claim. The deadline never moves with sign-in, sign-out, activity or refresh; a new authenticator verification may create a new record. Particularly sensitive functions (everything guarded by the permissions `records.delete`, `policies.manage`, `import.manage` and `staff.manage`, through `private.require_permission`) also call `private.require_strict_mfa()` and refuse a trusted-only session with "verify your authenticator again". Every trust, bind, forget and revoke is written to the audit log. Customer sessions are unchanged. Limit: the browser cookie is an HttpOnly bearer secret like the session cookies themselves; anyone who copies it AND knows the password within the 24 hours is trusted; "Forget this device" and revocation end it at once.
