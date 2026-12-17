-- PLAT-0023 rollback of 20261221120000_delete_choices_unlinked_accounts_handoff.sql (an OPERATOR script, not a migration; run in ONE transaction: psql -1 -f ...). It needs the snapshot taken by
-- plat0023_backup.sql (backup_v13_private._function_defs), because the two deletion-plan functions that the migration re-created are put back from their saved definitions. Everything the migration
-- added is dropped; the columns it added to private.signup_continuations are dropped (a handoff in progress ends; the signup continuation itself stays). No customer, order, payment, staff or
-- authentication record changes. Switch the application back to the PLAT-0022-B build first (it would otherwise call functions that no longer exist).
do $rb$
declare
  d record;
  n integer := 0;
begin
  if to_regprocedure('admin.records_delete_choice(uuid[], uuid[], text, text, text)') is null then
    raise exception 'the PLAT-0023 migration is not applied: nothing to roll back' using errcode = '55000';
  end if;
  if to_regclass('backup_v13_private._function_defs') is null then
    raise exception 'the snapshot backup_v13 is missing: take it (plat0023_backup.sql) or restore the two plan functions from the earlier migrations by hand' using errcode = '55000';
  end if;
  -- the two plan functions as they were before the migration
  for d in select def from backup_v13_private._function_defs where schema_name = 'private' and proname in ('record_plan_pick', 'record_plan_checked') loop
    execute d.def;
    n := n + 1;
  end loop;
  if n <> 2 then
    raise exception 'expected the saved definitions of two plan functions, found %', n using errcode = '55000';
  end if;
end
$rb$;
drop function if exists admin.records_delete_preview_choice(uuid[], uuid[], text);
drop function if exists admin.records_delete_choice(uuid[], uuid[], text, text, text);
drop function if exists admin.records_exist(uuid[], uuid[]);
drop function if exists admin.list_unlinked_accounts(text, integer);
drop function if exists admin.unlinked_account_preview(uuid);
drop function if exists admin.unlinked_account_delete(uuid, text, text);
drop function if exists admin.auth_set_signup_handoff(uuid, text, text, text);
drop function if exists admin.auth_signup_handoff_key(uuid);
drop function if exists admin.auth_stage_signup_handoff(uuid, text, text);
drop function if exists admin.auth_approve_signup_handoff(text, text);
drop function if exists admin.auth_signup_handoff_status(text);
drop function if exists admin.auth_take_signup_handoff(text);
drop function if exists private.record_set_mode(text);
drop function if exists private.unlinked_plan(uuid);
drop function if exists private.unlinked_reasons(uuid);
alter table private.signup_continuations drop constraint if exists signup_continuations_handoff_state_check;
alter table private.signup_continuations
  drop column if exists public_key, drop column if exists code_hash, drop column if exists approve_hash, drop column if exists sealed,
  drop column if exists handoff_state, drop column if exists handoff_expires_at, drop column if exists approve_attempts;
