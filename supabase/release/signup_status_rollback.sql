-- PLAT-0022-B rollback of 20261220120000_signup_status_and_rate_limit.sql (an OPERATOR script, not a migration; run in ONE transaction: psql -1 -f ...). Removes the sign-up status function and the attempts
-- table. No customer, order, payment, staff or authentication record changes. Switch the application back to the PLAT-0022 build first (it would otherwise treat the missing function as "unknown" and fall back to
-- the auth service's own answers).
do $rb$
begin
  if to_regprocedure('admin.auth_signup_status(text, text)') is null then
    raise exception 'the sign-up status migration is not applied: nothing to roll back' using errcode = '55000';
  end if;
end
$rb$;
drop function if exists admin.auth_signup_status(text, text);
drop table if exists private.signup_attempts;
