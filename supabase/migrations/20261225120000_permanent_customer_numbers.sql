-- PLAT-0030: customer numbers are permanent, and an account that claims an existing customer takes that customer's number. ADDITIVE: one new table and functions; no existing row is changed.
--   * private.customer_code_history: every number that stopped being a profile's number (a one-time resequencing, a temporary sign-up number retired by a claim, or a deleted record listed by
--     the operator), so that searching an old number says who held it before instead of silently showing only today's holder. Append-only.
--   * claim_customer_profile: the EXISTING customer record stays the record; the profile the account created at sign-up is merged into it (orders, refunds, quotations and points move,
--     nothing is copied), archived, and its number retired. The website account and its session are unchanged. Every refusal and the claim code itself work as before.
--   * admin.reverse_customer_merge: reversing such a merge also gives the account its own sign-up record back and takes the claimed record away from it.
--   * admin.customer_code_notice: the read for the warning on the staff search pages.
-- New numbers still come from private.reference_counters, which never goes back, so a retired number is never given to anyone again.
-- Rollback: supabase/release/plat0030_rollback.sql (keeps the history).

create table if not exists private.customer_code_history (
  id bigint generated always as identity primary key,
  code text not null check (char_length(code) between 4 and 40),
  customer_id uuid,  -- no foreign key: the row must outlive a deleted record
  reason text not null check (reason in ('resequenced', 'merged_signup', 'deleted')),
  recorded_at timestamptz not null default now()
);
create index if not exists customer_code_history_code_idx on private.customer_code_history (upper(code));
alter table private.customer_code_history enable row level security;
revoke all on table private.customer_code_history from public, anon, authenticated, service_role;
create or replace trigger customer_code_history_write_guard before insert on private.customer_code_history for each row execute function private.require_write_ctx();
create or replace trigger customer_code_history_append_only before update or delete on private.customer_code_history for each row execute function private.forbid_mutation();
create or replace trigger customer_code_history_no_truncate before truncate on private.customer_code_history for each statement execute function private.forbid_mutation();

insert into private.customer_merge_function_backups (signature, def)
select 'plat0030:' || sig, pg_get_functiondef(sig::regprocedure)
from (values ('public.claim_customer_profile(text)'), ('admin.reverse_customer_merge(uuid)')) v (sig)
on conflict (signature) do nothing;

create or replace function public.claim_customer_profile(p_code text)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 set search_path = ''
AS $$
declare
  uid uuid := (select auth.uid());
  normalised text;
  hit private.customer_claim_codes%rowtype;
  recent_failures integer;
  links_before integer;
  prim uuid;
  signup uuid;
  mid uuid;
begin
  perform private.require_customer_session();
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

  -- A customer who already has a website account (this one or another) or who was merged away is never claimed here: that needs the owner.
  if exists (select 1 from public.customer_accounts where customer_id = hit.customer_id)
     or exists (select 1 from public.customers where id = hit.customer_id and merged_into is not null) then
    insert into private.claim_attempts (user_id, success) values (uid, false);
    return null;
  end if;

  -- The profile the customer made for themselves (website sign-up) is the primary record.
  -- The EXISTING customer keeps their record and number. The profile this account made at sign-up (if it has absorbed nothing itself) is merged into it and archived.
  select ca.customer_id into signup
  from public.customer_accounts ca join public.customers c on c.id = ca.customer_id
  where ca.user_id = uid and ca.linked_via = 'self_signup' and c.merged_into is null
  order by ca.linked_at limit 1;

  if signup is not null and not exists (select 1 from public.customers c where c.merged_into = signup) then
    mid := private.merge_customers(hit.customer_id, signup, uid, hit.id, 'claim_code', true, uid);
    insert into public.customer_accounts (user_id, customer_id, linked_via) values (uid, hit.customer_id, 'claim_code');
    perform private.set_write_ctx(true);
    insert into private.customer_merge_moves values (mid, 'adopted_link', uid::text);
    insert into private.customer_code_history (code, customer_id, reason) select c.customer_code, c.id, 'merged_signup' from public.customers c where c.id = signup;
    perform private.set_write_ctx(false);
    prim := hit.customer_id;
  else
    -- a later claim: the record joins the one this account already has as its own (the adopted one, or an older sign-up record that absorbed others)
    prim := coalesce(signup, (select m.primary_customer_id from private.customer_merges m
                                join private.customer_merge_moves mv on mv.merge_id = m.id and mv.table_name = 'adopted_link'
                               where m.account_user_id = uid and m.status = 'active' order by m.merged_at limit 1));
    if prim is not null then
      perform private.merge_customers(prim, hit.customer_id, uid, hit.id, 'claim_code', false, uid);
    end if;
  end if;

  if prim is not null then
    update private.customer_claim_codes set used_at = now(), used_by = uid where id = hit.id;
    insert into private.claim_attempts (user_id, success) values (uid, true);
    perform private.audit('customer.claim_code_used', 'customer', prim::text, jsonb_build_object('user_id', uid, 'merged', case when prim = hit.customer_id then signup else hit.customer_id end));
    return prim;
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

create or replace function admin.reverse_customer_merge(p_merge_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 set search_path = ''
AS $$
declare
  m private.customer_merges%rowtype;
  blockers jsonb;
  out_id uuid := gen_random_uuid();
  in_id uuid := gen_random_uuid();
  restored integer;
  revoked integer := 0;
begin
  perform private.require_permission('customers.unlink');
  select * into m from private.customer_merges where id = p_merge_id for update;
  if not found then
    raise exception 'merge not found' using errcode = 'P0002';
  end if;
  perform 1 from public.customers where id in (m.primary_customer_id, m.source_customer_id) order by id for update;
  blockers := private.merge_reversal_blockers(p_merge_id);
  if jsonb_array_length(blockers) > 0 then
    raise exception 'this merge cannot be reversed safely: %', blockers ->> 0 using errcode = '55000';
  end if;
  -- a claim that gave the account this record: the account's later claims joined the same record, so they are reversed first
  if exists (select 1 from private.customer_merge_moves where merge_id = p_merge_id and table_name = 'adopted_link')
     and exists (select 1 from private.customer_merges l where l.primary_customer_id = m.primary_customer_id and l.account_user_id = m.account_user_id and l.status = 'active' and l.merged_at > m.merged_at) then
    raise exception 'this merge cannot be reversed safely: reverse the account''s later claim first' using errcode = '55000';
  end if;
  perform private.set_write_ctx(true);
  perform set_config('m1.customer_merge', 'on', true);
  -- Only the archive mark of the staff-created profile is cleared. The customer's own profile (name, phone, email, address, reference, language) and its self-signup link are never written.
  update public.customers set merged_into = null, merged_at = null where id = m.source_customer_id;
  update public.orders set customer_id = m.source_customer_id
   where id in (select row_key::uuid from private.customer_merge_moves where merge_id = p_merge_id and table_name = 'orders') and customer_id = m.primary_customer_id;
  get diagnostics restored = row_count;
  update public.order_refunds set customer_id = m.source_customer_id
   where id in (select row_key::uuid from private.customer_merge_moves where merge_id = p_merge_id and table_name = 'order_refunds') and customer_id = m.primary_customer_id;
  update public.quotations set customer_id = m.source_customer_id
   where id in (select row_key::uuid from private.customer_merge_moves where merge_id = p_merge_id and table_name = 'quotations') and customer_id = m.primary_customer_id;
  if m.points_moved > 0 then
    insert into public.loyalty_ledger (id, customer_id, entry_type, points, description) values (out_id, m.primary_customer_id, 'adjustment', -m.points_moved, 'Points returned to the restored customer profile');
    insert into public.loyalty_ledger (id, customer_id, entry_type, points, description) values (in_id, m.source_customer_id, 'adjustment', m.points_moved, 'Points returned from the merged profile');
    insert into private.loyalty_entry_reasons (entry_id, reason, recorded_by) values (out_id, 'Customer merge reversed', (select auth.uid())), (in_id, 'Customer merge reversed', (select auth.uid()));
  end if;
  -- The claim link that a merge dropped is NOT restored, and a claim-based link the account holds to the restored profile is removed: the account must not keep seeing the returned orders.
  -- Only that one claim link goes; the account's other links (its self-signup profile above all) are untouched.
  delete from public.customer_accounts where user_id = m.account_user_id and customer_id = m.source_customer_id and linked_via = 'claim_code';
  get diagnostics revoked = row_count;
  if exists (select 1 from private.customer_merge_moves where merge_id = p_merge_id and table_name = 'adopted_link') then
    delete from public.customer_accounts where user_id = m.account_user_id and customer_id = m.primary_customer_id;
    -- the account's own sign-up link comes back exactly as the merge recorded it (user|method|time)
    insert into public.customer_accounts (user_id, customer_id, linked_via, linked_at)
    select m.account_user_id, m.source_customer_id, split_part(mv.row_key, '|', 2), split_part(mv.row_key, '|', 3)::timestamptz
      from private.customer_merge_moves mv where mv.merge_id = p_merge_id and mv.table_name = 'customer_accounts'
    on conflict do nothing;
  end if;
  update private.customer_merges set status = 'reversed', reversed_at = now(), reversed_by = (select auth.uid()) where id = p_merge_id;
  perform private.audit('customer.merge_reversed', 'customer', m.primary_customer_id::text,
    jsonb_build_object('merge_id', p_merge_id, 'source', m.source_customer_id, 'orders', restored, 'points', m.points_moved, 'claim_links_removed', revoked));
  perform set_config('m1.customer_merge', '', true);
  perform private.set_write_ctx(false);
  return jsonb_build_object('merge_id', p_merge_id, 'orders_restored', restored, 'points_returned', m.points_moved, 'claim_links_removed', revoked);
end;
$$;

-- Read only. For a full customer number that once belonged to someone else (or was retired): who has it now and who had it before. Null when there is nothing to warn about.
create or replace function admin.customer_code_notice(p_code text)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  want text := upper(btrim(coalesce(p_code, '')));
  result jsonb;
begin
  perform private.require_permission('customers.read');
  select jsonb_build_object(
           'code', want,
           'holder', (select jsonb_build_object('id', c.id, 'name', c.full_name, 'customer_code', c.customer_code) from public.customers c where upper(c.customer_code) = want and c.merged_into is null),
           'former', jsonb_agg(distinct jsonb_build_object(
                        'reason', h.reason,
                        'id', coalesce(n.id, c.id),
                        'name', coalesce(n.full_name, c.full_name),
                        'customer_code', coalesce(n.customer_code, c.customer_code))))
    into result
    from private.customer_code_history h
    left join public.customers c on c.id = h.customer_id
    left join public.customers n on n.id = c.merged_into
   where upper(h.code) = want and not coalesce(c.merged_into is null and upper(c.customer_code) = want, false)  -- not the record that actively holds it today
  having count(*) > 0;
  return result;
end;
$$;
revoke all on function admin.customer_code_notice(text) from public, anon, service_role;
grant execute on function admin.customer_code_notice(text) to authenticated, m1_staff_gateway;
