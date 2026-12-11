-- PLAT-0017 rollback (an OPERATOR script, not a migration). It puts the database back exactly as it was before 20261212120000_customer_unification_and_receipts.sql:
--   * restores the earlier claim_customer_profile, the customer list / search / dashboard count, the refund guard and the orders overview (from the copies the migration kept);
--   * drops the merge functions, tables and triggers, customers.merged_into / merged_at, and the receipt category and visibility columns and functions.
-- It changes NO order, payment, refund, receipt file, loyalty entry or customer row.
-- It REFUSES to run while any merge is still ACTIVE: an archived profile would reappear as a duplicate with its orders and points missing. Reverse each merge first (owner, Customers page).
-- It also REFUSES while any receipt is shared with a customer or has a category, because dropping the columns would withdraw them; to accept that on purpose run:
--   set m1.confirm_receipts_rollback = 'discard-receipt-settings';
-- (Points that were moved by a merge and returned by its reversal stay as the two ledger entries they are: the ledger is append-only.)
-- Run it in one transaction (psql -1 -f ...), after the website that uses the new functions is no longer deployed.
do $rb$
declare
  confirmed boolean := coalesce(current_setting('m1.confirm_receipts_rollback', true) = 'discard-receipt-settings', false);
begin
  if to_regprocedure('admin.reverse_customer_merge(uuid)') is null then
    raise exception 'the customer-unification migration is not applied: nothing to roll back' using errcode = '55000';
  end if;
  if exists (select 1 from private.customer_merges where status = 'active') then
    raise exception 'there are active customer merges; reverse them first (Customers page, owner)' using errcode = '55000';
  end if;
  if not confirmed and exists (select 1 from private.order_receipts where visible_to_customer or category <> 'other') then
    raise exception 'receipts are shared with customers or have a category; rolling back withdraws them. To accept that set m1.confirm_receipts_rollback = ''discard-receipt-settings'' and run again' using errcode = '55000';
  end if;
end
$rb$;

do $restore$
declare
  rec record;
begin
  for rec in select signature, def from private.customer_merge_function_backups loop
    execute rec.def;
  end loop;
end
$restore$;

create or replace function public.claim_customer_profile(p_code text)
returns uuid
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  uid uuid := (select auth.uid());
  normalised text;
  hit private.customer_claim_codes%rowtype;
  recent_failures integer;
  links_before integer;
begin
  if uid is null then
    raise exception 'sign in first' using errcode = '28000';
  end if;

  select count(*) into recent_failures
  from private.claim_attempts
  where user_id = uid and not success and at > now() - interval '1 hour';
  if recent_failures >= 5 then
    return null;
  end if;

  normalised := upper(regexp_replace(coalesce(p_code, ''), '[^A-Za-z0-9]', '', 'g'));
  if char_length(normalised) <> 20 then
    insert into private.claim_attempts (user_id, success) values (uid, false);
    return null;
  end if;

  select * into hit
  from private.customer_claim_codes
  where code_hash = sha256(convert_to(normalised, 'UTF8'))
    and used_at is null
    and revoked_at is null
    and expires_at > now()
  for update;

  if not found then
    insert into private.claim_attempts (user_id, success) values (uid, false);
    return null;
  end if;

  if exists (select 1 from public.customer_accounts where user_id = uid and customer_id = hit.customer_id) then
    -- Already this account's own record: nothing to join, and the code is not spent.
    insert into private.claim_attempts (user_id, success) values (uid, false);
    return null;
  end if;

  select count(*) into links_before from public.customer_accounts where user_id = uid;
  begin
    insert into public.customer_accounts (user_id, customer_id, linked_via) values (uid, hit.customer_id, 'claim_code');
  exception when sqlstate '54000' then
    insert into private.claim_attempts (user_id, success) values (uid, false);
    return null;
  end;
  update private.customer_claim_codes set used_at = now(), used_by = uid where id = hit.id;
  insert into private.claim_attempts (user_id, success) values (uid, true);
  perform private.audit('customer.claim_code_used', 'customer', hit.customer_id::text,
    jsonb_build_object('user_id', uid, 'records_linked_before', links_before));
  return hit.customer_id;
end;
$$;

drop function if exists admin.customer_merge_overview(uuid);
drop function if exists admin.merge_customer_profiles(uuid, uuid);
drop function if exists admin.reverse_customer_merge(uuid);
drop function if exists admin.add_order_receipt(uuid, uuid, text, bytea, text, boolean);
drop function if exists admin.set_receipt_visibility(uuid, boolean);
drop function if exists public.my_attachments(uuid);
drop function if exists public.my_attachment_download(uuid);
drop function if exists private.merge_customers(uuid, uuid, uuid, uuid, text, boolean, uuid);
drop function if exists private.merge_reversal_blockers(uuid);
drop trigger if exists orders_refuse_merged_customer on public.orders;
drop trigger if exists quotations_refuse_merged_customer on public.quotations;
drop function if exists private.refuse_merged_customer();
drop table if exists private.customer_merge_moves;
drop table if exists private.customer_merges;
alter table public.customers drop constraint if exists customers_merge_shape;
alter table public.customers drop column if exists merged_into;
alter table public.customers drop column if exists merged_at;
alter table private.order_receipts drop column if exists visible_to_customer;
alter table private.order_receipts drop column if exists category;
drop table if exists private.customer_merge_function_backups;
