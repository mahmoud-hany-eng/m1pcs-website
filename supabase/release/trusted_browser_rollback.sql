-- PLAT-0022 rollback of 20261219120000_trusted_browser_and_signup_continuation.sql (an OPERATOR script, not a migration; run in ONE transaction: psql -1 -f ...). The functions that migration replaced
-- (private.mfa_satisfied, the two enrolment functions and the sensitive staff functions) come back from the copies it kept; the new functions, triggers and tables are dropped. It changes no order, payment,
-- customer, loyalty, report, expense or permission record. Staff who were signed in only because of a trusted browser lose access and sign in again with the authenticator; first customer sessions made by a
-- signup continuation stay (their method is recorded as 'email_otp'). Switch the application back to the PLAT-0021-B build at the same time (or earlier).
do $rb$
declare
  rec record;
  n integer := 0;
begin
  if to_regprocedure('admin.auth_trust_browser(text, uuid)') is null then
    raise exception 'the trusted browser migration is not applied: nothing to roll back' using errcode = '55000';
  end if;
  for rec in select signature, def from private.release_function_backups where signature like 'plat0022:%' loop
    execute rec.def;
    n := n + 1;
  end loop;
  if n < 3 then
    raise exception 'the saved earlier definitions are missing (% found): nothing rolled back', n using errcode = '55000';
  end if;
end
$rb$;
drop trigger if exists staff_members_revoke_trust on private.staff_members;
drop trigger if exists role_permissions_revoke_trust on private.role_permissions;
drop function if exists private.revoke_trust_for_member();
drop function if exists private.revoke_trust_for_permissions();
drop function if exists admin.revoke_staff_trusted_browsers(uuid);
drop function if exists admin.auth_my_trusted_browsers();
drop function if exists admin.auth_revoke_my_trusted_browsers(text);
drop function if exists admin.auth_forget_browser(uuid);
drop function if exists admin.auth_staff_trusted();
drop function if exists admin.auth_bind_trusted_browser(uuid, text);
drop function if exists admin.auth_trust_browser(text, uuid);
drop function if exists admin.auth_finish_onboarding();
drop function if exists admin.auth_onboarding_pending();
drop function if exists admin.auth_start_signup_session(text);
drop function if exists admin.auth_create_signup_continuation(uuid, text);
drop function if exists admin.auth_enroll_allowed();
drop function if exists admin.auth_first_enrollment_ok();
drop function if exists admin.auth_open_first_enrollment();
drop function if exists private.require_strict_mfa();
drop function if exists private.strict_mfa_satisfied();
drop function if exists private.trusted_session_ok();
drop function if exists private.staff_factors_fp(uuid);
drop function if exists private.staff_password_fp(uuid);
drop function if exists private.first_enrollment_possible();
drop table if exists private.staff_trusted_sessions;
drop table if exists private.staff_trusted_browsers;
drop table if exists private.signup_continuations;
update private.customer_sessions set method = 'email_otp' where method = 'signup';
alter table private.customer_sessions drop constraint if exists customer_sessions_method_check;
alter table private.customer_sessions add constraint customer_sessions_method_check check (method in ('email_otp', 'totp'));
alter table private.customer_sessions drop column if exists enroll_until;
delete from private.release_function_backups where signature like 'plat0022:%';
