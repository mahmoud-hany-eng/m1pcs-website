-- The read-only backup login for the DEV project (tqdkxqjiadwashhwuglx) ONLY. Run it once in the DEV project's SQL Editor.
-- Replace CHOOSE_A_LONG_RANDOM_PASSWORD with a long random password you type here (a password manager can generate it). Never paste it into chat or Git.
-- This creates a NEW login; it does not change any existing role or password. It reads everything (row-level security is bypassed on purpose, or a backup would miss
-- rows) and can never write: sessions are read-only and it owns nothing.
do $$
declare pw text := 'CHOOSE_A_LONG_RANDOM_PASSWORD';
begin
  if pw like 'CHOOSE%' or length(pw) < 24 then raise exception 'type your own random password of at least 24 characters in place of the placeholder'; end if;
  if not exists (select 1 from pg_roles where rolname = 'm1_backup') then
    execute format('create role m1_backup login bypassrls password %L', pw);
  end if;
end $$;
grant pg_read_all_data to m1_backup;
alter role m1_backup set default_transaction_read_only = on;
alter role m1_backup set statement_timeout = '15min';
-- check: one row, login true, bypassrls true, read_all true
select rolname, rolcanlogin, rolbypassrls, pg_has_role(rolname, 'pg_read_all_data', 'member') as read_all from pg_roles where rolname = 'm1_backup';
