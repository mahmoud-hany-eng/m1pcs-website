-- Customer account unification and customer receipt access (PLAT-0017). ADDITIVE: no order, payment, refund, receipt, loyalty entry or customer row is deleted or has its figures changed.
--   * customers.merged_into / merged_at          a staff-created profile that was merged into the customer's own website profile is ARCHIVED (kept, never deleted)
--   * private.customer_merges / _moves           every merge, and exactly which rows it moved, so it can be reversed (or refused when that would be a guess)
--   * private.merge_customers                    the one atomic merge: orders, refunds and quotations are RE-ASSIGNED (never copied); the points are TRANSFERRED by two ledger entries
--   * claim_customer_profile                     a code for a staff-created customer, redeemed by an account that already has its own website profile, merges it into that profile;
--                                                a customer already linked to ANOTHER account is refused
--   * admin.customer_merge_overview / merge_customer_profiles / reverse_customer_merge   the owner's explicit reconciliation and reversal (customers.unlink: owner + second factor)
--   * private.order_receipts.category / visible_to_customer   receipts are private unless staff share them; admin.set_receipt_visibility; the customer reads and downloads only shared files
--   * public.my_attachments / public.my_attachment_download   fresh ownership + visibility check on every request
-- The listings that must not show an archived profile (search, customer list, customer count) and the refund guard are patched in place; the originals are kept in
-- private.customer_merge_function_backups so the rollback can put them back exactly.

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 1. Merge schema
-- ---------------------------------------------------------------------------------------------------------------------------------
alter table public.customers add column if not exists merged_into uuid references public.customers (id) on delete restrict;
alter table public.customers add column if not exists merged_at timestamptz;
alter table public.customers add constraint customers_merge_shape check ((merged_into is null) = (merged_at is null) and merged_into is distinct from id);

create table if not exists private.customer_merges (
  id uuid primary key default gen_random_uuid(),
  primary_customer_id uuid not null,
  source_customer_id uuid not null,
  account_user_id uuid,
  claim_code_id uuid,
  via text not null check (via in ('claim_code', 'owner_reconciliation')),
  merged_at timestamptz not null default now(),
  merged_by uuid,
  points_moved integer not null default 0,
  status text not null default 'active' check (status in ('active', 'reversed')),
  reversed_at timestamptz,
  reversed_by uuid
);
create table if not exists private.customer_merge_moves (
  merge_id uuid not null references private.customer_merges (id),
  table_name text not null,
  row_key text not null,
  primary key (merge_id, table_name, row_key)
);
create unique index if not exists customer_merges_one_active_source on private.customer_merges (source_customer_id) where status = 'active';
alter table private.customer_merges enable row level security;
alter table private.customer_merge_moves enable row level security;
revoke all on table private.customer_merges, private.customer_merge_moves from public, anon, authenticated, service_role;

-- an archived profile takes no new order or quotation
create or replace function private.refuse_merged_customer()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if exists (select 1 from public.customers c where c.id = new.customer_id and c.merged_into is not null) then
    raise exception 'this customer profile was merged into the customer''s own profile; use that profile' using errcode = '55000';
  end if;
  return new;
end;
$$;
revoke all on function private.refuse_merged_customer() from public;
create or replace trigger orders_refuse_merged_customer before insert or update of customer_id on public.orders for each row execute function private.refuse_merged_customer();
create or replace trigger quotations_refuse_merged_customer before insert or update of customer_id on public.quotations for each row execute function private.refuse_merged_customer();

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 2. In-place patches (originals kept for the rollback)
-- ---------------------------------------------------------------------------------------------------------------------------------
create table if not exists private.customer_merge_function_backups (signature text primary key, def text not null);
alter table private.customer_merge_function_backups enable row level security;
revoke all on table private.customer_merge_function_backups from public, anon, authenticated, service_role;

do $patch$
declare
  rec record;
  d text;
  patched text;
begin
  for rec in select * from (values
    ('admin.list_customers_page(text, text, integer, integer)', 'from public.customers c', 'from (select * from public.customers where merged_into is null) c'),
    ('admin.search_customers(text, integer)', 'from public.customers c', 'from (select * from public.customers where merged_into is null) c'),
    ('admin.dashboard_summary()', '(select count(*) from public.customers)', '(select count(*) from public.customers where merged_into is null)'),
    ('private.guard_refund_update()', 'or new.customer_id is distinct from old.customer_id or',
       'or (new.customer_id is distinct from old.customer_id and coalesce(current_setting(''m1.customer_merge'', true), '''') <> ''on'') or'),
    ('admin.list_orders_overview(text, text, integer, integer, date, date, text, integer, integer)', '''uploaded_at'', rc.uploaded_at)',
       '''uploaded_at'', rc.uploaded_at, ''category'', rc.category, ''visible_to_customer'', rc.visible_to_customer)')
  ) as t (sig, find, repl) loop
    d := pg_get_functiondef(rec.sig::regprocedure);
    patched := replace(d, rec.find, rec.repl);
    if patched = d then
      raise exception 'the function % does not have the expected text; nothing was changed', rec.sig;
    end if;
    insert into private.customer_merge_function_backups (signature, def) values (rec.sig, d) on conflict (signature) do nothing;
    execute patched;
  end loop;
end
$patch$;

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 3. The merge itself
-- ---------------------------------------------------------------------------------------------------------------------------------
create or replace function private.merge_customers(p_primary uuid, p_source uuid, p_user uuid, p_code uuid, p_via text, p_drop_link boolean, p_actor uuid)
returns uuid
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  mid uuid := gen_random_uuid();
  bal bigint;
  moved integer;
  src public.customers%rowtype;
  prim public.customers%rowtype;
  out_id uuid := gen_random_uuid();
  in_id uuid := gen_random_uuid();
  link public.customer_accounts%rowtype;
begin
  if p_primary is null or p_source is null or p_primary = p_source then
    raise exception 'two different customer profiles are needed' using errcode = '22023';
  end if;
  perform 1 from public.customers where id in (p_primary, p_source) order by id for update;
  select * into prim from public.customers where id = p_primary;
  select * into src from public.customers where id = p_source;
  if prim.id is null or src.id is null then
    raise exception 'customer not found' using errcode = 'P0002';
  end if;
  if prim.merged_into is not null or src.merged_into is not null then
    raise exception 'a merged profile cannot be merged again' using errcode = '55000';
  end if;
  if exists (select 1 from public.customer_accounts ca where ca.customer_id = p_source and ca.user_id is distinct from p_user) then
    raise exception 'the profile to merge belongs to another website account' using errcode = '55000';
  end if;
  bal := private.loyalty_balance(p_source);
  if bal < 0 then
    raise exception 'the profile to merge has a negative points balance; resolve it first' using errcode = '55000';
  end if;

  perform private.set_write_ctx(true);
  perform set_config('m1.customer_merge', 'on', true);
  insert into private.customer_merges (id, primary_customer_id, source_customer_id, account_user_id, claim_code_id, via, merged_by, points_moved)
  values (mid, p_primary, p_source, p_user, p_code, p_via, p_actor, bal);

  with m as (update public.orders set customer_id = p_primary where customer_id = p_source returning id)
  insert into private.customer_merge_moves select mid, 'orders', id::text from m;
  with m as (update public.order_refunds set customer_id = p_primary where customer_id = p_source returning id)
  insert into private.customer_merge_moves select mid, 'order_refunds', id::text from m;
  with m as (update public.quotations set customer_id = p_primary where customer_id = p_source returning id)
  insert into private.customer_merge_moves select mid, 'quotations', id::text from m;

  if bal > 0 then
    -- the points are moved by two entries (the ledger is append-only): nothing is copied, so the total of both profiles is exactly what it was
    insert into public.loyalty_ledger (id, customer_id, entry_type, points, description) values (out_id, p_source, 'adjustment', -bal::integer, 'Points moved to the merged customer profile');
    insert into public.loyalty_ledger (id, customer_id, entry_type, points, description) values (in_id, p_primary, 'adjustment', bal::integer, 'Points moved from a merged customer profile');
    insert into private.loyalty_entry_reasons (entry_id, reason, recorded_by) values (out_id, 'Customer profiles merged', p_actor), (in_id, 'Customer profiles merged', p_actor);
    insert into private.customer_merge_moves values (mid, 'loyalty_out', out_id::text), (mid, 'loyalty_in', in_id::text);
  end if;

  update private.customer_claim_codes set revoked_at = now(), revoked_by = p_actor, revoked_reason = 'Customer profile merged into another profile'
   where customer_id = p_source and used_at is null and revoked_at is null;

  if p_drop_link then
    select * into link from public.customer_accounts where customer_id = p_source and user_id = p_user;
    if found then
      delete from public.customer_accounts where customer_id = p_source and user_id = p_user;
      insert into private.customer_merge_moves values (mid, 'customer_accounts', p_user::text || '|' || link.linked_via || '|' || link.linked_at::text);
    end if;
  end if;

  update public.customers set merged_into = p_primary, merged_at = now() where id = p_source;
  select count(*) into moved from private.customer_merge_moves where merge_id = mid and table_name = 'orders';
  perform private.audit('customer.merged', 'customer', p_primary::text, jsonb_build_object('merge_id', mid, 'source', p_source, 'via', p_via, 'orders', moved, 'points', bal));
  perform set_config('m1.customer_merge', '', true);
  perform private.set_write_ctx(false);
  return mid;
end;
$$;
revoke all on function private.merge_customers(uuid, uuid, uuid, uuid, text, boolean, uuid) from public;

-- Why a merge cannot be undone cleanly (empty = it can). Anything that would need a guess is a reason; nothing is adjusted silently.
create or replace function private.merge_reversal_blockers(p_merge uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  m private.customer_merges%rowtype;
  b jsonb := '[]'::jsonb;
  n integer;
begin
  select * into m from private.customer_merges where id = p_merge;
  if not found then
    return jsonb_build_array('merge not found');
  end if;
  if m.status <> 'active' then
    return jsonb_build_array('this merge was already reversed');
  end if;
  select count(*) into n from private.customer_merge_moves mv join public.orders o on o.id = mv.row_key::uuid
   where mv.merge_id = p_merge and mv.table_name = 'orders' and o.customer_id <> m.primary_customer_id;
  if n > 0 then
    b := b || jsonb_build_array(n || ' of the moved orders now belong to another customer, so the original owner cannot be restored safely');
  end if;
  select count(*) into n from public.loyalty_ledger l
   where l.created_at > m.merged_at and l.order_id in (select mv.row_key::uuid from private.customer_merge_moves mv where mv.merge_id = p_merge and mv.table_name = 'orders');
  if n > 0 then
    b := b || jsonb_build_array(n || ' points entr' || case when n = 1 then 'y was' else 'ies were' end || ' recorded on the moved orders after the merge (for example an award or a refund adjustment); who owns those points would be a guess');
  end if;
  if m.points_moved > 0 and private.loyalty_balance(m.primary_customer_id) < m.points_moved then
    b := b || jsonb_build_array('the points that came with the merge (' || m.points_moved || ') have been partly used since, so they cannot be handed back');
  end if;
  if exists (select 1 from public.customers c where c.id = m.source_customer_id and c.merged_into is distinct from m.primary_customer_id) then
    b := b || jsonb_build_array('the archived profile is no longer merged into this customer');
  end if;
  return b;
end;
$$;
revoke all on function private.merge_reversal_blockers(uuid) from public;

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 4. Claim: merge into the customer's own profile
-- ---------------------------------------------------------------------------------------------------------------------------------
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
  prim uuid;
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

  -- A customer who already has a website account (this one or another) or who was merged away is never claimed here: that needs the owner.
  if exists (select 1 from public.customer_accounts where customer_id = hit.customer_id)
     or exists (select 1 from public.customers where id = hit.customer_id and merged_into is not null) then
    insert into private.claim_attempts (user_id, success) values (uid, false);
    return null;
  end if;

  -- The profile the customer made for themselves (website sign-up) is the primary record.
  select ca.customer_id into prim
  from public.customer_accounts ca join public.customers c on c.id = ca.customer_id
  where ca.user_id = uid and ca.linked_via = 'self_signup' and c.merged_into is null
  order by ca.linked_at limit 1;

  if prim is not null then
    perform private.merge_customers(prim, hit.customer_id, uid, hit.id, 'claim_code', false, uid);
    update private.customer_claim_codes set used_at = now(), used_by = uid where id = hit.id;
    insert into private.claim_attempts (user_id, success) values (uid, true);
    perform private.audit('customer.claim_code_used', 'customer', prim::text, jsonb_build_object('user_id', uid, 'merged', hit.customer_id));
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
revoke all on function public.claim_customer_profile(text) from public, anon;
grant execute on function public.claim_customer_profile(text) to authenticated;

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 5. The owner: overview, explicit reconciliation, reversal
-- ---------------------------------------------------------------------------------------------------------------------------------
create or replace function admin.customer_merge_overview(p_customer_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  dup jsonb;
  mer jsonb;
begin
  perform private.require_permission('customers.manage');
  -- other profiles linked to the same website account as this (primary) profile: existing duplicates, merged only when the owner says so
  select coalesce(jsonb_agg(jsonb_build_object(
      'customer_id', c.id, 'full_name', c.full_name, 'customer_code', c.customer_code, 'phone', c.phone, 'linked_via', ca2.linked_via,
      'orders', (select count(*) from public.orders o where o.customer_id = c.id),
      'refunds', (select count(*) from public.order_refunds r where r.customer_id = c.id),
      'points', private.loyalty_balance(c.id),
      'blockers', case when private.loyalty_balance(c.id) < 0 then jsonb_build_array('negative points balance') else '[]'::jsonb end
        || case when exists (select 1 from public.customer_accounts x where x.customer_id = c.id and x.user_id <> ca1.user_id) then jsonb_build_array('also linked to another website account') else '[]'::jsonb end
        || case when ca1.linked_via <> 'self_signup' then jsonb_build_array('this profile is not the one the customer created') else '[]'::jsonb end
    ) order by c.created_at), '[]'::jsonb) into dup
  from public.customer_accounts ca1
  join public.customer_accounts ca2 on ca2.user_id = ca1.user_id and ca2.customer_id <> ca1.customer_id
  join public.customers c on c.id = ca2.customer_id and c.merged_into is null
  where ca1.customer_id = p_customer_id;
  select coalesce(jsonb_agg(jsonb_build_object(
      'merge_id', m.id, 'merged_at', m.merged_at, 'status', m.status, 'via', m.via, 'reversed_at', m.reversed_at,
      'source', jsonb_build_object('customer_id', s.id, 'full_name', s.full_name, 'customer_code', s.customer_code, 'phone', s.phone),
      'orders', (select count(*) from private.customer_merge_moves mv where mv.merge_id = m.id and mv.table_name = 'orders'),
      'refunds', (select count(*) from private.customer_merge_moves mv where mv.merge_id = m.id and mv.table_name = 'order_refunds'),
      'points', m.points_moved,
      'blockers', case when m.status = 'active' then private.merge_reversal_blockers(m.id) else '[]'::jsonb end
    ) order by m.merged_at desc), '[]'::jsonb) into mer
  from private.customer_merges m join public.customers s on s.id = m.source_customer_id
  where m.primary_customer_id = p_customer_id;
  return jsonb_build_object('duplicates', dup, 'merges', mer);
end;
$$;

create or replace function admin.merge_customer_profiles(p_primary uuid, p_source uuid)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  uid uuid;
  mid uuid;
begin
  perform private.require_permission('customers.unlink');
  -- both profiles must be linked to the SAME website account, and the primary must be the one the customer created
  select ca1.user_id into uid from public.customer_accounts ca1 join public.customer_accounts ca2 on ca2.user_id = ca1.user_id
   where ca1.customer_id = p_primary and ca1.linked_via = 'self_signup' and ca2.customer_id = p_source;
  if uid is null then
    raise exception 'these profiles are not both linked to the same website account, or the primary is not the profile the customer created' using errcode = '55000';
  end if;
  mid := private.merge_customers(p_primary, p_source, uid, null, 'owner_reconciliation', true, (select auth.uid()));
  return jsonb_build_object('merge_id', mid);
end;
$$;

create or replace function admin.reverse_customer_merge(p_merge_id uuid)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  m private.customer_merges%rowtype;
  blockers jsonb;
  mv record;
  out_id uuid := gen_random_uuid();
  in_id uuid := gen_random_uuid();
  restored integer;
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
  perform private.set_write_ctx(true);
  perform set_config('m1.customer_merge', 'on', true);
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
  for mv in select row_key from private.customer_merge_moves where merge_id = p_merge_id and table_name = 'customer_accounts' loop
    insert into public.customer_accounts (user_id, customer_id, linked_via, linked_at)
    values (split_part(mv.row_key, '|', 1)::uuid, m.source_customer_id, split_part(mv.row_key, '|', 2), split_part(mv.row_key, '|', 3)::timestamptz)
    on conflict do nothing;
  end loop;
  update private.customer_merges set status = 'reversed', reversed_at = now(), reversed_by = (select auth.uid()) where id = p_merge_id;
  perform private.audit('customer.merge_reversed', 'customer', m.primary_customer_id::text, jsonb_build_object('merge_id', p_merge_id, 'source', m.source_customer_id, 'orders', restored, 'points', m.points_moved));
  perform set_config('m1.customer_merge', '', true);
  perform private.set_write_ctx(false);
  return jsonb_build_object('merge_id', p_merge_id, 'orders_restored', restored, 'points_returned', m.points_moved);
end;
$$;

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 6. Receipts and attachments: category, visibility, customer access
-- ---------------------------------------------------------------------------------------------------------------------------------
alter table private.order_receipts add column if not exists category text not null default 'other'
  check (category in ('deposit_receipt', 'final_receipt', 'customer_invoice', 'warranty', 'supplier_invoice', 'internal', 'other'));
alter table private.order_receipts add column if not exists visible_to_customer boolean not null default false;   -- every existing file stays private

create or replace function admin.add_order_receipt(p_order_id uuid, p_receipt_id uuid, p_file_name text, p_content bytea, p_category text, p_visible boolean)
returns uuid
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  rid uuid;
  cat text := coalesce(nullif(btrim(p_category), ''), 'other');
  vis boolean;
begin
  perform private.require_permission('payments.record');
  if cat not in ('deposit_receipt', 'final_receipt', 'customer_invoice', 'warranty', 'supplier_invoice', 'internal', 'other') then
    raise exception 'choose the kind of document' using errcode = '22023';
  end if;
  -- customer-facing kinds default to shared; supplier invoices, internal documents and unspecified files stay private unless staff say otherwise
  vis := coalesce(p_visible, cat in ('deposit_receipt', 'final_receipt', 'customer_invoice', 'warranty'));
  rid := admin.add_order_receipt(p_order_id, p_receipt_id, p_file_name, p_content);
  if coalesce(current_setting('m1.replayed', true), '') <> 'true' then
    perform private.set_write_ctx(true);
    update private.order_receipts set category = cat, visible_to_customer = vis where id = rid;
    perform private.audit('order.receipt_visibility', 'order', (select order_id::text from private.order_receipts where id = rid), jsonb_build_object('receipt_id', rid, 'category', cat, 'visible', vis));
    perform private.set_write_ctx(false);
  end if;
  return rid;
end;
$$;

create or replace function admin.set_receipt_visibility(p_receipt_id uuid, p_visible boolean)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  r private.order_receipts%rowtype;
begin
  perform private.require_permission('payments.record');
  if p_visible is null then
    raise exception 'choose whether the customer can see this file' using errcode = '22023';
  end if;
  select * into r from private.order_receipts where id = p_receipt_id and status = 'active' for update;
  if not found then
    raise exception 'receipt not found' using errcode = 'P0002';
  end if;
  if r.visible_to_customer is distinct from p_visible then
    perform private.set_write_ctx(true);
    update private.order_receipts set visible_to_customer = p_visible where id = r.id;
    perform private.audit('order.receipt_visibility', 'order', r.order_id::text, jsonb_build_object('receipt_id', r.id, 'category', r.category, 'visible', p_visible));
    perform private.set_write_ctx(false);
  end if;
  return jsonb_build_object('receipt_id', r.id, 'visible', p_visible);
end;
$$;

-- The customer's list: only active, shared files of orders that belong to the signed-in account (checked now, on every call).
create or replace function public.my_attachments(p_order_id uuid default null)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce(jsonb_agg(jsonb_build_object('id', r.id, 'order_id', r.order_id, 'file_name', r.file_name, 'category', r.category, 'size_bytes', r.size_bytes, 'uploaded_at', r.uploaded_at)
                            order by r.uploaded_at desc, r.id), '[]'::jsonb)
  from private.order_receipts r
  where r.status = 'active' and r.visible_to_customer and private.owns_order(r.order_id) and (p_order_id is null or r.order_id = p_order_id)
$$;

create or replace function public.my_attachment_download(p_receipt_id uuid)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select jsonb_build_object('id', r.id, 'order_id', r.order_id, 'file_name', r.file_name, 'size_bytes', r.size_bytes, 'content_base64', encode(r.content, 'base64'))
  from private.order_receipts r
  where r.id = p_receipt_id and r.status = 'active' and r.visible_to_customer and private.owns_order(r.order_id)
$$;

do $grants$
declare
  f text;
begin
  foreach f in array array['admin.customer_merge_overview(uuid)', 'admin.merge_customer_profiles(uuid, uuid)', 'admin.reverse_customer_merge(uuid)',
                           'admin.add_order_receipt(uuid, uuid, text, bytea, text, boolean)', 'admin.set_receipt_visibility(uuid, boolean)'] loop
    execute format('revoke all on function %s from public, anon, service_role', f);
    execute format('grant execute on function %s to authenticated, m1_staff_gateway', f);
  end loop;
  foreach f in array array['public.my_attachments(uuid)', 'public.my_attachment_download(uuid)'] loop
    execute format('revoke all on function %s from public, anon, service_role', f);
    execute format('grant execute on function %s to authenticated', f);
  end loop;
end
$grants$;
