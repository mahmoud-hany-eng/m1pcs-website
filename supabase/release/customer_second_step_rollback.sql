-- PLAT-0021 rollback of 20261218120000_customer_second_step_and_sessions.sql (an OPERATOR script, not a migration; run in ONE transaction: psql -1 -f ...). Returns the database to the earlier sign-in rules:
-- the restrictive second-step policies and the checks inside the four customer functions are removed (the earlier definitions come back from the copies the migration kept), private.mfa_satisfied() loses the
-- optional authenticator age limit, and the new functions and tables are dropped. It changes no order, payment, customer, loyalty, report, staff or permission record, and no sign-in session of the auth service.
-- Everyone who was signed in stays signed in; customers are simply no longer asked for a second step by the database. Switch the application's CUSTOMER_SECOND_STEP off at the same time (or earlier).
do $rb$
declare
  rec record;
  n integer := 0;
begin
  if to_regprocedure('private.session_access_ok()') is null then
    raise exception 'the customer second step migration is not applied: nothing to roll back' using errcode = '55000';
  end if;
  for rec in select signature, def from private.release_function_backups where signature like 'plat0021:%' loop
    execute rec.def;
    n := n + 1;
  end loop;
  if n <> 5 then
    raise exception 'the saved earlier definitions are missing (% of 5): nothing rolled back', n using errcode = '55000';
  end if;
end
$rb$;
do $pol$
declare t text;
begin
  foreach t in array array['customers', 'customer_accounts', 'quotations', 'quotation_lines', 'orders', 'order_items', 'order_tracking_events', 'payments', 'loyalty_ledger',
                           'order_refunds', 'order_refund_items', 'order_packages', 'order_package_events'] loop
    execute format('drop policy if exists second_step_required on public.%I', t);
  end loop;
end
$pol$;
drop function if exists public.complete_totp_login(uuid, boolean);
drop function if exists public.verify_login_code(text);
drop function if exists public.revoke_my_other_sessions();
drop function if exists public.my_auth_status();
drop function if exists admin.auth_issue_login_code(boolean, text);
drop function if exists admin.auth_cancel_login_code(uuid);
drop function if exists admin.auth_check_totp_allowed(text);
drop function if exists admin.auth_record_totp_failure(text);
drop function if exists admin.auth_mark_reauth();
drop function if exists admin.auth_reauth_fresh();
drop function if exists admin.my_mfa_fresh();
drop function if exists admin.auth_begin_factor(uuid);
drop function if exists admin.auth_authorize_factor(uuid);
drop function if exists admin.auth_revoke_factor(uuid);
drop function if exists admin.auth_register_challenge(uuid);
drop function if exists private.require_customer_session();
drop function if exists private.session_access_ok();
drop function if exists private.customer_session_ok();
drop function if exists private.start_customer_session(text, boolean);
drop function if exists private.staff_mfa_fresh();
drop function if exists private.second_step_enforced();
drop function if exists private.jwt_has_amr(text);
drop function if exists private.auth_session_id();
drop function if exists private.auth_setting(text);
drop table if exists private.auth_reauth;
drop table if exists private.customer_factors;
drop table if exists private.totp_challenges;
drop table if exists private.auth_attempts;
drop table if exists private.login_challenges;
drop table if exists private.customer_sessions;
drop table if exists private.auth_secrets;
drop table if exists private.auth_settings;
