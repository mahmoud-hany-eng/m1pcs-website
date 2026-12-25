-- PLAT-0031: one-time Services orders, owner-only test website accounts, and two numbering safeguards.
--   * Services: orders.order_type gains 'service'. A service order has no packages, shipment events, delivery details or fulfilment branch (refused by triggers, whatever calls),
--     goes from "received" to completed (or cancelled), and can only be completed once it is paid. Payments, receipts, refunds and order numbers are the existing ones.
--   * Test accounts: a website login flagged in private.test_accounts with its own TEST-0001 sequence. It never gets a customer record (so no customer number is used), can never be linked to
--     one, and its test service orders live in their own table, outside every order, payment, loyalty and finance figure.
--   * A staff account or a test account is never given a customer profile automatically, so neither uses up a customer number.
-- Rollback: supabase/release/plat0031_rollback.sql.

create table if not exists private.release_function_backups (signature text primary key, def text not null);
insert into private.release_function_backups (signature, def)
select 'plat0031:' || sig, pg_get_functiondef(sig::regprocedure)
from (values ('public.create_my_customer_profile(text,text,text,text)'), ('private.order_next_statuses(public.orders)'), ('admin.list_unlinked_accounts(text,integer)')) v (sig)
on conflict (signature) do nothing;

-- ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
-- 1. Services
-- ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
alter table public.orders drop constraint if exists orders_order_type_check;
alter table public.orders add constraint orders_order_type_check check (order_type is null or order_type in ('whole_pc', 'component', 'bundle', 'service'));

create or replace function private.guard_service_order()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.order_type is distinct from 'service' and (tg_op = 'INSERT' or old.order_type is distinct from 'service') then
    return new;
  end if;
  if tg_op = 'UPDATE' and new.order_type is distinct from old.order_type
     and not (old.order_type is null and new.order_type = 'service' and old.status = 'pending_confirmation') then
    raise exception 'an order cannot be changed to or from a service' using errcode = '55000';
  end if;
  if new.delivery_method is not null or new.delivery_address is not null or new.fulfillment_type is not null then
    raise exception 'a service has no shipping, delivery or fulfilment details' using errcode = '55000';
  end if;
  if new.status not in ('pending_confirmation', 'delivered', 'cancelled') then
    raise exception 'a service has no shipping steps: it is completed or cancelled' using errcode = '55000';
  end if;
  if tg_op = 'UPDATE' and new.status = 'delivered' and old.status is distinct from 'delivered'
     and new.amount_paid_minor < new.total_minor - new.discount_minor - new.loyalty_credit_minor then
    raise exception 'record the full payment before completing a service' using errcode = '55000';
  end if;
  return new;
end;
$$;
revoke all on function private.guard_service_order() from public;
create or replace trigger orders_guard_service before insert or update on public.orders for each row execute function private.guard_service_order();

create or replace function private.refuse_shipping_on_service()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if exists (select 1 from public.orders o where o.id = new.order_id and o.order_type = 'service') then
    raise exception 'a service has no packages or tracking' using errcode = '55000';
  end if;
  return new;
end;
$$;
revoke all on function private.refuse_shipping_on_service() from public;
create or replace trigger order_packages_refuse_service before insert or update on public.order_packages for each row execute function private.refuse_shipping_on_service();
create or replace trigger order_tracking_events_refuse_service before insert on public.order_tracking_events for each row execute function private.refuse_shipping_on_service();

create or replace function private.order_next_statuses(o public.orders)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  previous text := case when o.status = 'on_hold' then private.order_held_from(o.id) end;
begin
  return coalesce((
    select jsonb_agg(jsonb_build_object('code', c.to_code, 'label', ns.customer_label,
             'blocked_reason', private.transition_block_reason(o, c.to_code, o.workflow_version)) order by ns.sort_order)
    from (
      select t.to_code, t.requires_permission from private.order_status_transitions t
      where o.workflow_version = 1 and t.from_code = o.status
      union
      select w.to_code, w.requires_permission from private.order_workflow_transitions w
      where o.workflow_version >= 2 and w.workflow_version = o.workflow_version and w.from_code = o.status
        and (w.branch in ('any', coalesce(o.fulfillment_type, '-'))
             -- until the type is chosen, show both branches (blocked, with the reason) so staff see what comes next
             or (o.fulfillment_type is null and o.status = 'carrier_delivering'))
    ) c
    join public.order_statuses ns on ns.code = c.to_code
    where private.has_permission(c.requires_permission)
      and (o.status <> 'on_hold' or c.to_code = 'cancelled' or c.to_code = previous)
      -- PLAT-0031: a service is completed from its own form; the only status change offered is cancelling it
      and (o.order_type is distinct from 'service' or c.to_code = 'cancelled')
  ), '[]'::jsonb);
end;
$$;

-- Completes a service: records what is still owed (only with an explicit confirmation that it was received) and marks it completed, in one transaction.
create or replace function admin.complete_service_order(p_order_id uuid, p_method text, p_amount_minor bigint, p_confirm boolean, p_reference text default null)
returns uuid
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  o public.orders%rowtype;
  owed bigint;
begin
  perform private.require_permission('orders.transition');
  perform set_config('m1.replayed', 'false', true);
  select * into o from public.orders where id = p_order_id for update;
  if not found or o.order_type is distinct from 'service' then
    raise exception 'service order not found' using errcode = 'P0002';
  end if;
  if o.status = 'delivered' then
    perform set_config('m1.replayed', 'true', true);  -- a repeat: nothing is recorded again
    return o.id;
  end if;
  if o.status <> 'pending_confirmation' then
    raise exception 'a cancelled service cannot be completed' using errcode = '55000';
  end if;
  owed := o.total_minor - o.discount_minor - o.loyalty_credit_minor - o.amount_paid_minor;
  if p_amount_minor is distinct from owed then
    raise exception 'the amount still owed on this order changed while you were working; nothing was recorded. Reload the page' using errcode = 'M1K03';
  end if;
  if owed > 0 then
    if not coalesce(p_confirm, false) then
      raise exception 'confirm that the payment has been received' using errcode = '22023';
    end if;
    if p_method is null or p_method not in ('cash', 'card', 'fawran') then
      raise exception 'choose how the payment was received: cash, card or Fawran' using errcode = '22023';
    end if;
    -- the key is made from the order, so this one payment cannot be recorded twice
    perform admin.record_payment(o.id, 'balance', owed, p_method, null::timestamptz, null, nullif(btrim(p_reference), ''), null, md5('service:' || o.id::text)::uuid::text, o.amount_paid_minor);
  end if;
  perform private.set_write_ctx(true);
  update public.orders set status = 'delivered' where id = o.id;
  insert into private.order_status_history (order_id, from_status, to_status, changed_by, reason)
  values (o.id, o.status, 'delivered', (select auth.uid()), 'Service completed');
  perform private.try_award_loyalty(o.id);
  perform private.audit('order.service_completed', 'order', o.id::text, jsonb_build_object('paid_now_minor', owed, 'method', case when owed > 0 then p_method end));
  perform private.set_write_ctx(false);
  perform set_config('m1.replayed', 'false', true);
  return o.id;
end;
$$;

-- Creates a service order (and, when the payment is confirmed, records it and completes the order in the same transaction). The same key returns the same order.
create or replace function admin.create_service_order(
  p_customer_id uuid, p_description text, p_price_minor bigint, p_idempotency_key text, p_complete boolean default false, p_method text default null, p_reference text default null)
returns uuid
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  oid uuid;
  d text := btrim(coalesce(p_description, ''));
  deposit bigint;
begin
  perform private.require_permission('orders.create');
  if char_length(d) not between 3 and 200 or d ~ '[\r\n]' then
    raise exception 'describe the service in one line (3 to 200 characters)' using errcode = '22023';
  end if;
  if p_price_minor is null or p_price_minor <= 0 or p_price_minor > 100000000000 then
    raise exception 'enter the full price in QAR (more than zero)' using errcode = '22023';
  end if;
  deposit := (admin.preview_deposit(p_price_minor) ->> 'amount_minor')::bigint;
  oid := admin.create_order(p_customer_id, jsonb_build_array(jsonb_build_object('kind', 'component', 'description', d, 'quantity', 1, 'unit_price_minor', p_price_minor)),
                            null::uuid, 'admin', null, null, p_idempotency_key, null::jsonb, 0::bigint, p_price_minor, deposit, null::jsonb);
  if coalesce(current_setting('m1.replayed', true), '') = 'true' then
    return oid;  -- the same form sent again: the order exists already, with whatever was recorded with it
  end if;
  perform private.set_write_ctx(true);
  update public.orders set order_type = 'service', workflow_version = 2 where id = oid and order_type is null;
  perform private.audit('order.service_created', 'order', oid::text, '{}'::jsonb);
  perform private.set_write_ctx(false);
  if coalesce(p_complete, false) then
    perform admin.complete_service_order(oid, p_method, p_price_minor, true, p_reference);
  end if;
  perform set_config('m1.replayed', 'false', true);
  return oid;
end;
$$;

-- Which of the listed orders are services, so the staff lists can say "Completed" rather than "Delivered / Collected". Read only.
create or replace function admin.service_orders_among(p_order_ids uuid[])
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  perform private.require_permission('orders.read');
  return coalesce((select jsonb_agg(o.id) from public.orders o where o.id = any (coalesce(p_order_ids, '{}'::uuid[])) and o.order_type = 'service'), '[]'::jsonb);
end;
$$;

-- ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
-- 2. Test website accounts
-- ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
insert into private.permissions (code, description) values ('testing.manage', 'Create and remove disposable test website accounts (owner only)') on conflict do nothing;
insert into private.role_permissions (role_code, permission_code) values ('owner', 'testing.manage') on conflict do nothing;

create sequence if not exists private.test_account_seq;
create sequence if not exists private.test_order_seq;
revoke all on sequence private.test_account_seq, private.test_order_seq from public, anon, authenticated, service_role;

create table if not exists private.test_accounts (
  user_id uuid primary key references auth.users (id) on delete cascade,
  code text not null unique check (code ~ '^TEST-[0-9]{4,}$'),
  created_by uuid,
  created_at timestamptz not null default now(),
  verified_at_creation boolean not null default false
);
create table if not exists private.test_service_orders (
  id uuid primary key default gen_random_uuid(),
  ref text not null unique check (ref ~ '^TEST-S-[0-9]{4,}$'),
  user_id uuid not null references private.test_accounts (user_id) on delete cascade,
  request_key uuid not null unique,
  description text not null check (char_length(btrim(description)) between 3 and 200),
  price_minor bigint not null check (price_minor > 0 and price_minor <= 100000000000),
  method text check (method in ('cash', 'card', 'fawran')),
  created_at timestamptz not null default now(),
  completed_at timestamptz,
  check ((completed_at is null) = (method is null))
);
alter table private.test_accounts enable row level security;
alter table private.test_service_orders enable row level security;
revoke all on table private.test_accounts, private.test_service_orders from public, anon, authenticated, service_role;

create or replace function private.refuse_test_account()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if exists (select 1 from private.test_accounts t where t.user_id = new.user_id) then
    raise exception 'a test account cannot be linked to a customer record or given staff access' using errcode = '42501';
  end if;
  return new;
end;
$$;
revoke all on function private.refuse_test_account() from public;
create or replace trigger customer_accounts_refuse_test before insert or update on public.customer_accounts for each row execute function private.refuse_test_account();
create or replace trigger staff_members_refuse_test before insert or update on private.staff_members for each row execute function private.refuse_test_account();

-- Before the auth service is asked to create the login: the address must not belong to anyone already.
create or replace function admin.test_account_precheck(p_email text)
returns boolean
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  e text := lower(btrim(coalesce(p_email, '')));
begin
  perform private.require_permission('testing.manage');
  if e !~ '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$' or char_length(e) > 254 then
    raise exception 'enter a valid email address you control' using errcode = '22023';
  end if;
  if exists (select 1 from auth.users u where lower(u.email) = e) then
    raise exception 'that email already has a website or staff account; it was not changed' using errcode = '55000';
  end if;
  if exists (select 1 from public.customers c where lower(c.email) = e) then
    raise exception 'that email is on a customer record; use an address that is not a customer''s' using errcode = '55000';
  end if;
  return true;
end;
$$;

-- After the auth service created it: flag it as a test account (only a login created moments ago, never used and linked to nothing) and, when asked, mark its email verified.
create or replace function admin.test_account_register(p_user_id uuid, p_email text, p_verify boolean)
returns text
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  u auth.users%rowtype;
  c text;
begin
  perform private.require_permission('testing.manage');
  select * into u from auth.users where id = p_user_id for update;
  if not found or lower(u.email) is distinct from lower(btrim(p_email)) or u.created_at < now() - interval '10 minutes' or u.last_sign_in_at is not null
     or exists (select 1 from public.customer_accounts ca where ca.user_id = u.id)
     or exists (select 1 from private.staff_members s where s.user_id = u.id)
     or exists (select 1 from public.customers cu where lower(cu.email) = lower(u.email)) then
    raise exception 'that login cannot be made a test account; nothing was changed' using errcode = '55000';
  end if;
  c := 'TEST-' || private.ref_seq(nextval('private.test_account_seq'), 4);
  insert into private.test_accounts (user_id, code, created_by, verified_at_creation) values (u.id, c, (select auth.uid()), coalesce(p_verify, false));
  if coalesce(p_verify, false) then
    update auth.users set email_confirmed_at = coalesce(email_confirmed_at, now()) where id = u.id;
  end if;
  perform private.audit('test_account.created', 'test_account', u.id::text, jsonb_build_object('code', c, 'email_masked', private.record_mask_email(u.email), 'verified', coalesce(p_verify, false)));
  return c;
end;
$$;

create or replace function admin.test_account_list()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  perform private.require_permission('testing.manage');
  return coalesce((
    select jsonb_agg(jsonb_build_object('user_id', t.user_id, 'code', t.code, 'email', u.email, 'verified', u.email_confirmed_at is not null, 'created_at', t.created_at, 'last_sign_in_at', u.last_sign_in_at,
      'orders', coalesce((select jsonb_agg(jsonb_build_object('ref', o.ref, 'description', o.description, 'price_minor', o.price_minor, 'completed_at', o.completed_at) order by o.created_at desc)
                          from private.test_service_orders o where o.user_id = t.user_id), '[]'::jsonb)) order by t.created_at desc)
    from private.test_accounts t join auth.users u on u.id = t.user_id), '[]'::jsonb);
end;
$$;

create or replace function admin.test_account_delete(p_user_id uuid)
returns text
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  c text;
begin
  perform private.require_permission('testing.manage');
  select code into c from private.test_accounts where user_id = p_user_id for update;
  if not found then
    raise exception 'test account not found' using errcode = 'P0002';
  end if;
  if exists (select 1 from public.customer_accounts where user_id = p_user_id) or exists (select 1 from private.staff_members where user_id = p_user_id) then
    raise exception 'this login is linked to a customer or staff record and is not deleted here' using errcode = '55000';
  end if;
  delete from auth.users where id = p_user_id;
  perform private.audit('test_account.deleted', 'test_account', p_user_id::text, jsonb_build_object('code', c));
  return c;
end;
$$;

-- A test service order: what a test account sees in place of a real order. It is not an order: no order number, payment, points or finance figure exists for it.
create or replace function admin.test_service_order_create(p_user_id uuid, p_description text, p_price_minor bigint, p_request_key uuid, p_complete boolean, p_method text default null)
returns text
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  r text;
begin
  perform private.require_permission('testing.manage');
  if not exists (select 1 from private.test_accounts where user_id = p_user_id) then
    raise exception 'test account not found' using errcode = 'P0002';
  end if;
  if coalesce(p_complete, false) and (p_method is null or p_method not in ('cash', 'card', 'fawran')) then
    raise exception 'choose how the test payment was received: cash, card or Fawran' using errcode = '22023';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('m1.test_order:' || p_request_key::text, 0));
  select ref into r from private.test_service_orders where request_key = p_request_key;
  if found then
    return r;
  end if;
  r := 'TEST-S-' || private.ref_seq(nextval('private.test_order_seq'), 4);
  insert into private.test_service_orders (ref, user_id, request_key, description, price_minor, method, completed_at)
  values (r, p_user_id, p_request_key, btrim(p_description), p_price_minor, case when p_complete then p_method end, case when p_complete then now() end);
  perform private.audit('test_account.service_order', 'test_account', p_user_id::text, jsonb_build_object('ref', r));
  return r;
end;
$$;

-- The signed-in account's own test record, or null for everyone else.
create or replace function public.my_test_account()
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select jsonb_build_object('code', t.code, 'orders', coalesce((
      select jsonb_agg(jsonb_build_object('ref', o.ref, 'description', o.description, 'price_minor', o.price_minor, 'created_at', o.created_at, 'completed_at', o.completed_at) order by o.created_at desc)
      from private.test_service_orders o where o.user_id = t.user_id), '[]'::jsonb))
  from private.test_accounts t where t.user_id = (select auth.uid())
$$;
revoke all on function public.my_test_account() from public, anon;
grant execute on function public.my_test_account() to authenticated;

-- Test accounts are managed on their own page, never offered in the list of logins without a customer.
create or replace function admin.list_unlinked_accounts(p_search text default null, p_limit integer default 50)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
  s text := nullif(btrim(coalesce(p_search, '')), '');
begin
  perform private.record_cleanup_guard();
  return jsonb_build_object('accounts', coalesce((
    select jsonb_agg(jsonb_build_object('user_id', u.id, 'email_masked', private.record_mask_email(u.email), 'created_at', u.created_at, 'last_sign_in_at', u.last_sign_in_at,
                                        'confirmed', u.email_confirmed_at is not null) order by u.created_at desc, u.id)
    from (select * from auth.users x
           where not exists (select 1 from public.customer_accounts ca where ca.user_id = x.id)
             and not exists (select 1 from private.staff_members sm where sm.user_id = x.id)
             and not exists (select 1 from private.test_accounts ta where ta.user_id = x.id)
             and (s is null or lower(x.email) = lower(s))
           order by x.created_at desc, x.id limit least(greatest(coalesce(p_limit, 50), 1), 200)) u), '[]'::jsonb),
    'search_exact', s is not null);
end;
$$;

-- ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
-- 3. Numbering safeguard
-- ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
create or replace function public.create_my_customer_profile(
  p_full_name text,
  p_phone text default null,
  p_email text default null,
  p_preferred_language text default 'en'
)
returns uuid
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  uid uuid := (select auth.uid());
  new_id uuid;
begin
  perform private.require_customer_session();
  if uid is null then
    raise exception 'sign in first' using errcode = '28000';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('m1.profile:' || uid::text, 0));
  if exists (select 1 from public.customer_accounts where user_id = uid) then
    raise exception 'this account already has a customer profile' using errcode = '23505';
  end if;
  -- PLAT-0031: neither a staff login nor a test login is a new customer, and neither may use up a customer number
  if exists (select 1 from private.staff_members s where s.user_id = uid and s.is_active) or exists (select 1 from private.test_accounts t where t.user_id = uid) then
    raise exception 'this account does not get a customer profile' using errcode = '42501';
  end if;
  insert into public.customers (full_name, phone, email, preferred_language, source)
  values (p_full_name, p_phone, p_email, coalesce(p_preferred_language, 'en'), 'website')
  returning id into new_id;
  insert into public.customer_accounts (user_id, customer_id, linked_via) values (uid, new_id, 'self_signup');
  perform private.audit('customer.self_signup', 'customer', new_id::text, '{}'::jsonb);
  return new_id;
end;
$$;

do $grants$
declare
  f text;
begin
  foreach f in array array[
    'admin.service_orders_among(uuid[])', 'admin.create_service_order(uuid,text,bigint,text,boolean,text,text)', 'admin.complete_service_order(uuid,text,bigint,boolean,text)',
    'admin.test_account_precheck(text)', 'admin.test_account_register(uuid,text,boolean)', 'admin.test_account_list()', 'admin.test_account_delete(uuid)',
    'admin.test_service_order_create(uuid,text,bigint,uuid,boolean,text)'] loop
    execute format('revoke all on function %s from public, anon, service_role', f);
    execute format('grant execute on function %s to authenticated, m1_staff_gateway', f);
  end loop;
end
$grants$;
