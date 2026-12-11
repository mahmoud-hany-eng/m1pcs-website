-- PLAT-0017 merge-reversal fix: OPTIONAL repair of the two hosted DEV profiles C2600001 (website-created) and C2600002 (staff-created). An OPERATOR script: NOT a migration, NOT applied
-- without the owner's approval. It guesses nothing: every value comes from the existing rows and the audit log, and it stops (changing nothing) when the database is not in the state it expects.
-- Run in one transaction (psql -1 -f ...), after backup_v5 (or a fresh snapshot) and after 20261213120000_fix_merge_reversal.sql.
--   Part A (always): removes the claim-based link from the website account to C2600002 that the earlier reversal restored. That link makes the account see order 261012 again.
--   Part B (only when the owner confirms the unlink of C2600001 was NOT intended):  set m1.repair_restore_selfsignup = 'yes';  re-creates the self-signup link with its ORIGINAL date from the audit log.
-- No profile column is written: the profiles' own information was compared with backup_v5 and had not been changed by the merge or the reversal.
do $repair$
declare
  a uuid; b uuid; u uuid; n integer; orig timestamptz;
begin
  select id into a from public.customers where customer_code = coalesce(current_setting('m1.repair_website_code', true), 'C2600001');
  select id into b from public.customers where customer_code = coalesce(current_setting('m1.repair_staff_code', true), 'C2600002');
  if a is null or b is null then raise exception 'C2600001 or C2600002 not found: nothing changed' using errcode = '55000'; end if;
  if exists (select 1 from private.customer_merges where status = 'active' and source_customer_id in (a, b)) then raise exception 'an active merge involves these profiles: reverse it first' using errcode = '55000'; end if;
  select user_id into u from public.customer_accounts where customer_id = b and linked_via = 'claim_code';
  perform private.set_write_ctx(true);
  if u is not null then
    delete from public.customer_accounts where user_id = u and customer_id = b and linked_via = 'claim_code';
    get diagnostics n = row_count;
    perform private.audit('customer.account_unlinked', 'customer', b::text, jsonb_build_object('user_id', u, 'linked_via', 'claim_code', 'repair', 'PLAT-0017 merge reversal', 'codes_revoked', 0));
  end if;
  if coalesce(current_setting('m1.repair_restore_selfsignup', true), '') = 'yes' then
    select (details ->> 'user_id')::uuid, (details ->> 'linked_at')::timestamptz into u, orig
    from private.audit_log where action = 'customer.account_unlinked' and entity_id = a::text and details ->> 'linked_via' = 'self_signup' order by id desc limit 1;
    if u is null or orig is null then raise exception 'the original self-signup link is not in the audit log: nothing restored' using errcode = '55000'; end if;
    if exists (select 1 from public.customer_accounts where user_id = u and linked_via = 'self_signup') then raise exception 'the account already has a self-signup link' using errcode = '55000'; end if;
    insert into public.customer_accounts (user_id, customer_id, linked_via, linked_at) values (u, a, 'self_signup', orig);
    perform private.audit('customer.account_relinked', 'customer', a::text, jsonb_build_object('user_id', u, 'linked_via', 'self_signup', 'repair', 'PLAT-0017 merge reversal'));
  end if;
  perform private.set_write_ctx(false);
end
$repair$;
