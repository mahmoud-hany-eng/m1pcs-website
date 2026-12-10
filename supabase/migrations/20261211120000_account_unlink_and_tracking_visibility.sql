-- Account unlinking and optional package-tracking visibility (PLAT-0016). ADDITIVE: no record, history row or existing column is removed or rewritten.
--   * customers.unlink                the permission to reverse an account link (owner only; every staff function also needs the second factor)
--   * admin.list_customer_accounts    the website accounts linked to one customer (email, date, method)
--   * admin.unlink_customer_account   removes ONE link (account <-> customer). Everything a customer can read is decided per request from public.customer_accounts, so the account loses
--                                     access to that customer's records at once, on every existing session and token. The customer's orders, payments, loyalty and history are untouched, the
--                                     auth account is untouched, the account's other links are untouched, the used claim code stays used, and every unused code of that customer is revoked.
--   * order_packages.share_tracking   per package: may the customer see the tracking number and the carrier or link? Existing packages keep exactly what they show today (shared);
--                                     a NEW package starts private. The customer-readable copies are separate columns (shared_*), and the customer role can read no other tracking column.
--   * admin.update_order_package (7 arguments) / admin.set_package_tracking_share   the owner's explicit choice, audited. An update that does not say leaves the visibility as it is.
insert into private.permissions (code, description) values ('customers.unlink', 'Unlink a website account from a customer record (owner only)') on conflict do nothing;
insert into private.role_permissions (role_code, permission_code) values ('owner', 'customers.unlink') on conflict do nothing;

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 1. Unlinking
-- ---------------------------------------------------------------------------------------------------------------------------------
create or replace function admin.list_customer_accounts(p_customer_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  perform private.require_permission('customers.manage');
  return coalesce((
    select jsonb_agg(jsonb_build_object('user_id', ca.user_id, 'email', u.email, 'linked_at', ca.linked_at, 'linked_via', ca.linked_via) order by ca.linked_at, ca.user_id)
    from public.customer_accounts ca left join auth.users u on u.id = ca.user_id
    where ca.customer_id = p_customer_id), '[]'::jsonb);
end;
$$;

create or replace function admin.unlink_customer_account(p_customer_id uuid, p_user_id uuid)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  link public.customer_accounts%rowtype;
  revoked integer;
begin
  perform private.require_permission('customers.unlink');
  -- Lock order: the customer's unused codes first (a claim locks its code first), then the customer row, then the link. A claim being redeemed at this moment either
  -- completes first (and is then removed with the rest of the link) or finds its code revoked.
  update private.customer_claim_codes
     set revoked_at = now(), revoked_by = (select auth.uid()), revoked_reason = 'Account unlinked from this customer'
   where customer_id = p_customer_id and used_at is null and revoked_at is null;
  get diagnostics revoked = row_count;
  perform 1 from public.customers where id = p_customer_id for update;
  if not found then
    raise exception 'customer not found' using errcode = 'P0002';
  end if;
  select * into link from public.customer_accounts where customer_id = p_customer_id and user_id = p_user_id for update;
  if not found then
    raise exception 'this account is not linked to this customer' using errcode = 'P0002';
  end if;
  delete from public.customer_accounts where customer_id = p_customer_id and user_id = p_user_id;
  perform private.audit('customer.account_unlinked', 'customer', p_customer_id::text,
    jsonb_build_object('user_id', p_user_id, 'linked_via', link.linked_via, 'linked_at', link.linked_at, 'codes_revoked', revoked));
  return jsonb_build_object('customer_id', p_customer_id, 'user_id', p_user_id, 'codes_revoked', revoked);
end;
$$;

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 2. Package tracking visibility
-- ---------------------------------------------------------------------------------------------------------------------------------
alter table public.order_packages add column if not exists share_tracking boolean not null default true;   -- every EXISTING package keeps showing what it shows today
alter table public.order_packages alter column share_tracking set default false;                          -- a NEW package starts private
alter table public.order_packages add column if not exists shared_tracking_number text;
alter table public.order_packages add column if not exists shared_carrier text;

create or replace function private.sync_shared_tracking()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.shared_tracking_number := case when new.share_tracking then new.tracking_number end;
  new.shared_carrier := case when new.share_tracking then new.carrier end;
  return new;
end;
$$;
revoke all on function private.sync_shared_tracking() from public;
create or replace trigger order_packages_sync_shared before insert or update of tracking_number, carrier, share_tracking on public.order_packages
  for each row execute function private.sync_shared_tracking();

-- fill the customer-readable copies for what already exists (the updated_at of the rows is not touched)
alter table public.order_packages disable trigger order_packages_touch;
select private.set_write_ctx(true);
update public.order_packages set share_tracking = share_tracking where shared_tracking_number is distinct from tracking_number or shared_carrier is distinct from carrier;
select private.set_write_ctx(false);
alter table public.order_packages enable trigger order_packages_touch;

-- the customer role (and any API role) reads only the shared copies; the private tracking number and carrier are never selectable by it
revoke select on public.order_packages from authenticated;
grant select (id, order_id, position, status, created_at, updated_at, shared_tracking_number, shared_carrier) on public.order_packages to authenticated;

create or replace function admin.set_package_tracking_share(p_package_id uuid, p_share boolean)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  pk public.order_packages%rowtype;
begin
  perform private.require_permission('tracking.publish');
  if p_share is null then
    raise exception 'choose whether the tracking details are shared with the customer' using errcode = '22023';
  end if;
  select * into pk from public.order_packages where id = p_package_id for update;
  if not found then
    raise exception 'package not found' using errcode = 'P0002';
  end if;
  if pk.share_tracking is distinct from p_share then
    perform private.set_write_ctx(true);
    update public.order_packages set share_tracking = p_share where id = pk.id;
    perform private.audit('order.package_tracking_visibility', 'order', pk.order_id::text, jsonb_build_object('package_id', pk.id, 'shared', p_share));
    perform private.set_write_ctx(false);
  end if;
  return jsonb_build_object('package_id', pk.id, 'shared', p_share);
end;
$$;

-- the shipment update with an explicit visibility choice (null = leave it as it is)
create or replace function admin.update_order_package(p_package_id uuid, p_tracking_number text, p_carrier text, p_status text, p_message text, p_location text, p_share boolean)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  r jsonb;
begin
  perform private.require_permission('tracking.publish');
  r := admin.update_order_package(p_package_id, p_tracking_number, p_carrier, p_status, p_message, p_location);
  if p_share is not null then
    perform admin.set_package_tracking_share(p_package_id, p_share);
  end if;
  return r || jsonb_build_object('shared', (select pk.share_tracking from public.order_packages pk where pk.id = p_package_id));
end;
$$;

create or replace function admin.order_packages(p_order_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  perform private.require_permission('orders.read');
  return jsonb_build_object('order_type', (select o.order_type from public.orders o where o.id = p_order_id), 'packages', coalesce((
    select jsonb_agg(jsonb_build_object('id', p.id, 'position', p.position, 'tracking_number', p.tracking_number, 'carrier', p.carrier, 'share_tracking', p.share_tracking, 'status', p.status,
             'updated_at', p.updated_at,
             'events', coalesce((select jsonb_agg(jsonb_build_object('id', e.id, 'status', e.status, 'message', e.message, 'location', e.location, 'kind', e.event_kind, 'created_at', e.created_at, 'by', sm.display_name)
                                 order by e.created_at desc, e.id desc)
                                 from public.order_package_events e left join private.order_package_event_authors au on au.event_id = e.id left join private.staff_members sm on sm.user_id = au.user_id where e.package_id = p.id), '[]'::jsonb))
           order by p.position)
    from public.order_packages p where p.order_id = p_order_id), '[]'::jsonb));
end;
$$;

do $grants$
declare
  f text;
begin
  foreach f in array array['admin.list_customer_accounts(uuid)', 'admin.unlink_customer_account(uuid, uuid)', 'admin.set_package_tracking_share(uuid, boolean)',
                           'admin.update_order_package(uuid, text, text, text, text, text, boolean)'] loop
    execute format('revoke all on function %s from public, anon, service_role', f);
    execute format('grant execute on function %s to authenticated, m1_staff_gateway', f);
  end loop;
end
$grants$;
