-- Admin simplification (PLAT-0013). ADDITIVE ONLY: no existing column, table, record or function body is removed or rewritten; every existing reference, price, payment,
-- cost, refund, tracking event and audit row stays exactly as it is.
--   * orders.order_type            Whole PC order / Individual component order / Bundle deal (null on every earlier order: they are not guessed).
--   * order_packages + events      one tracking record and history PER PACKAGE. An earlier order has no package rows: its existing order-level tracking is shown as it was
--                                  (nothing is distributed over packages). A package that has a history is never removed.
--   * order_costs.vendor           the vendor of a new direct cost. An earlier cost keeps its original category and has no vendor (shown honestly as "not recorded").
--   * order_paylater               a PayLater approval: informational, NOT cash received and never part of the paid amount or the balance. When the provider settles,
--                                  the owner records a Finalized Payment (the existing, supported settlement). No settlement workflow is invented.
--   * admin.create_simple_order, add_order_package, update_order_package, order_packages, add_order_cost_simple, order_cost_vendors, record_paylater, order_paylater
-- Each new function checks its permission itself. The deletion registry (records.delete) is told about the new tables so a preview counts them.

alter table public.orders add column if not exists order_type text check (order_type is null or order_type in ('whole_pc', 'component', 'bundle'));

-- ---------------------------------------------------------------------------------------------------------------------------------
-- Packages
-- ---------------------------------------------------------------------------------------------------------------------------------
create table if not exists public.order_packages (
  id uuid primary key default gen_random_uuid(),
  order_id uuid not null references public.orders (id) on delete cascade,
  position integer not null check (position between 1 and 50),
  tracking_number text check (tracking_number is null or char_length(btrim(tracking_number)) between 1 and 80),
  carrier text check (carrier is null or char_length(btrim(carrier)) between 1 and 200),
  status text not null default 'not_ordered' check (status in ('not_ordered', 'ordered', 'shipped', 'in_transit', 'arrived_in_qatar', 'out_for_delivery', 'delivered', 'issue')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (order_id, position)
);
create table if not exists public.order_package_events (
  id uuid primary key default gen_random_uuid(),
  package_id uuid not null references public.order_packages (id) on delete cascade,
  status text not null check (status in ('not_ordered', 'ordered', 'shipped', 'in_transit', 'arrived_in_qatar', 'out_for_delivery', 'delivered', 'issue')),
  message text check (message is null or char_length(message) <= 500),
  created_at timestamptz not null default now()
);
-- who wrote an update: private, never part of what a customer can read
create table if not exists private.order_package_event_authors (
  event_id uuid primary key references public.order_package_events (id) on delete cascade,
  user_id uuid
);
alter table private.order_package_event_authors enable row level security;
revoke all on table private.order_package_event_authors from public, anon, authenticated, service_role;
create or replace trigger order_package_event_authors_write_guard before insert or update or delete on private.order_package_event_authors for each row execute function private.require_write_ctx();
create index if not exists order_package_events_package_idx on public.order_package_events (package_id, created_at);
alter table public.order_packages enable row level security;
alter table public.order_package_events enable row level security;
revoke all on public.order_packages, public.order_package_events from public, anon, authenticated, service_role;
grant select on public.order_packages, public.order_package_events to authenticated;
drop policy if exists order_packages_select_staff on public.order_packages;
create policy order_packages_select_staff on public.order_packages for select to authenticated using (private.has_permission('orders.read'));
drop policy if exists order_packages_select_own on public.order_packages;
create policy order_packages_select_own on public.order_packages for select to authenticated using (private.owns_order(order_id));
drop policy if exists order_package_events_select_staff on public.order_package_events;
create policy order_package_events_select_staff on public.order_package_events for select to authenticated using (private.has_permission('orders.read'));
drop policy if exists order_package_events_select_own on public.order_package_events;
create policy order_package_events_select_own on public.order_package_events for select to authenticated
  using (exists (select 1 from public.order_packages p where p.id = package_id and private.owns_order(p.order_id)));
create or replace trigger order_packages_write_guard before insert or update or delete on public.order_packages for each row execute function private.require_write_ctx();
create or replace trigger order_package_events_write_guard before insert or update or delete on public.order_package_events for each row execute function private.require_write_ctx();
create or replace trigger order_packages_touch before update on public.order_packages for each row execute function private.touch_updated_at();
create or replace trigger order_packages_no_truncate before truncate on public.order_packages for each statement execute function private.forbid_mutation();
create or replace trigger order_package_events_no_truncate before truncate on public.order_package_events for each statement execute function private.forbid_mutation();

-- ---------------------------------------------------------------------------------------------------------------------------------
-- Direct cost vendor, PayLater approvals
-- ---------------------------------------------------------------------------------------------------------------------------------
alter table private.order_costs add column if not exists vendor text check (vendor is null or vendor in ('Store974', 'ABBASMA Store', 'PCbuilder Qatar', 'Amazon US', 'Amazon Qatar', 'Best Buy', 'Aramex'));

create table if not exists private.order_paylater (
  id uuid primary key default gen_random_uuid(),
  order_id uuid not null references public.orders (id) on delete cascade,
  method text not null check (method in ('cash', 'card', 'fawran')),
  amount_minor bigint not null check (amount_minor > 0 and amount_minor <= 100000000000),
  recorded_by uuid,
  created_at timestamptz not null default now()
);
alter table private.order_paylater enable row level security;
revoke all on table private.order_paylater from public, anon, authenticated, service_role;
create or replace trigger order_paylater_write_guard before insert or update or delete on private.order_paylater for each row execute function private.require_write_ctx();
create or replace trigger order_paylater_no_truncate before truncate on private.order_paylater for each statement execute function private.forbid_mutation();

-- ---------------------------------------------------------------------------------------------------------------------------------
-- The simplified order: the existing create_order (same checks, same idempotency, same audit), plus its type and its packages, in ONE transaction.
-- ---------------------------------------------------------------------------------------------------------------------------------
create or replace function admin.create_simple_order(
  p_customer_id uuid, p_order_type text, p_description text, p_packages integer, p_total_minor bigint, p_idempotency_key text, p_expected_deposit_minor bigint)
returns uuid
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  oid uuid;
  d text := btrim(coalesce(p_description, ''));
  n integer;
begin
  perform private.require_permission('orders.create');
  if p_order_type is null or p_order_type not in ('whole_pc', 'component', 'bundle') then
    raise exception 'choose the order type: Whole PC, Individual component or Bundle deal' using errcode = '22023';
  end if;
  if char_length(d) not between 3 and 200 or d ~ '[\r\n]' then
    raise exception 'describe the order in one line (3 to 200 characters)' using errcode = '22023';
  end if;
  if p_packages is null or p_packages not between 1 and 20 then
    raise exception 'the number of packages must be between 1 and 20' using errcode = '22023';
  end if;
  if p_total_minor is null or p_total_minor <= 0 or p_total_minor > 100000000000 then
    raise exception 'enter the total selling price in QAR (more than zero)' using errcode = '22023';
  end if;
  oid := admin.create_order(p_customer_id, jsonb_build_array(jsonb_build_object('kind', 'component', 'description', d, 'quantity', 1, 'unit_price_minor', p_total_minor)),
                            null::uuid, 'admin', null, null, p_idempotency_key, null::jsonb, 0::bigint, p_total_minor, p_expected_deposit_minor, null::jsonb);
  perform private.set_write_ctx(true);
  update public.orders set order_type = p_order_type where id = oid and order_type is null;
  insert into public.order_packages (order_id, position) select oid, g from generate_series(1, p_packages) g on conflict (order_id, position) do nothing;
  select count(*) into n from public.order_packages where order_id = oid;
  perform private.audit('order.simple_created', 'order', oid::text, jsonb_build_object('order_type', p_order_type, 'packages', n));
  perform private.set_write_ctx(false);
  return oid;
end;
$$;

create or replace function admin.add_order_package(p_order_id uuid)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  o public.orders%rowtype;
  next_pos integer;
  pid uuid;
begin
  perform private.require_permission('tracking.publish');
  select * into o from public.orders where id = p_order_id for update;
  if not found then
    raise exception 'order not found' using errcode = 'P0002';
  end if;
  if o.status = 'cancelled' then
    raise exception 'a cancelled order cannot receive a package' using errcode = '55000';
  end if;
  select coalesce(max(position), 0) + 1 into next_pos from public.order_packages where order_id = o.id;
  if next_pos > 50 then
    raise exception 'an order can have at most 50 packages' using errcode = '55000';
  end if;
  perform private.set_write_ctx(true);
  insert into public.order_packages (order_id, position) values (o.id, next_pos) returning id into pid;
  perform private.audit('order.package_added', 'order', o.id::text, jsonb_build_object('package_id', pid, 'position', next_pos));
  perform private.set_write_ctx(false);
  return jsonb_build_object('package_id', pid, 'position', next_pos);
end;
$$;

-- One call updates the package's tracking number, carrier or link and status, and adds ONE history entry (when anything changed or a message was given).
create or replace function admin.update_order_package(p_package_id uuid, p_tracking_number text, p_carrier text, p_status text, p_message text)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  pk public.order_packages%rowtype;
  tn text := nullif(btrim(coalesce(p_tracking_number, '')), '');
  ca text := nullif(btrim(coalesce(p_carrier, '')), '');
  msg text := nullif(btrim(coalesce(p_message, '')), '');
  changed boolean;
  eid uuid;
begin
  perform private.require_permission('tracking.publish');
  if p_status is null or p_status not in ('not_ordered', 'ordered', 'shipped', 'in_transit', 'arrived_in_qatar', 'out_for_delivery', 'delivered', 'issue') then
    raise exception 'choose the tracking status' using errcode = '22023';
  end if;
  if tn is not null and char_length(tn) > 80 then
    raise exception 'the tracking number is too long (80 characters at most)' using errcode = '22023';
  end if;
  if ca is not null and char_length(ca) > 200 then
    raise exception 'the carrier or link is too long (200 characters at most)' using errcode = '22023';
  end if;
  if msg is not null and char_length(msg) > 500 then
    raise exception 'the update is too long (500 characters at most)' using errcode = '22023';
  end if;
  select * into pk from public.order_packages where id = p_package_id for update;
  if not found then
    raise exception 'package not found' using errcode = 'P0002';
  end if;
  perform 1 from public.orders where id = pk.order_id and status <> 'cancelled';
  if not found then
    raise exception 'a cancelled order cannot be tracked' using errcode = '55000';
  end if;
  changed := pk.tracking_number is distinct from tn or pk.carrier is distinct from ca or pk.status <> p_status;
  if not changed and msg is null then
    return jsonb_build_object('package_id', pk.id, 'changed', false);
  end if;
  perform private.set_write_ctx(true);
  update public.order_packages set tracking_number = tn, carrier = ca, status = p_status where id = pk.id;
  insert into public.order_package_events (package_id, status, message) values (pk.id, p_status, msg) returning id into eid;
  insert into private.order_package_event_authors (event_id, user_id) values (eid, (select auth.uid()));
  perform private.audit('order.package_updated', 'order', pk.order_id::text, jsonb_build_object('package_id', pk.id, 'status', p_status));
  perform private.set_write_ctx(false);
  return jsonb_build_object('package_id', pk.id, 'changed', true);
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
    select jsonb_agg(jsonb_build_object('id', p.id, 'position', p.position, 'tracking_number', p.tracking_number, 'carrier', p.carrier, 'status', p.status,
             'updated_at', p.updated_at,
             'events', coalesce((select jsonb_agg(jsonb_build_object('id', e.id, 'status', e.status, 'message', e.message, 'created_at', e.created_at, 'by', sm.display_name)
                                 order by e.created_at desc, e.id desc)
                                 from public.order_package_events e left join private.order_package_event_authors au on au.event_id = e.id left join private.staff_members sm on sm.user_id = au.user_id where e.package_id = p.id), '[]'::jsonb))
           order by p.position)
    from public.order_packages p where p.order_id = p_order_id), '[]'::jsonb));
end;
$$;

-- ---------------------------------------------------------------------------------------------------------------------------------
-- Direct cost with a vendor: the existing add_order_cost (category "other", an actual cost, dated by the server), and the vendor recorded with it.
-- ---------------------------------------------------------------------------------------------------------------------------------
create or replace function admin.add_order_cost_simple(p_order_id uuid, p_entry_id uuid, p_vendor text, p_description text, p_amount_minor bigint)
returns uuid
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  cid uuid;
begin
  perform private.require_permission('finance.manage');
  if p_vendor is null or p_vendor not in ('Store974', 'ABBASMA Store', 'PCbuilder Qatar', 'Amazon US', 'Amazon Qatar', 'Best Buy', 'Aramex') then
    raise exception 'choose the vendor' using errcode = '22023';
  end if;
  cid := admin.add_order_cost(p_order_id, p_entry_id, 'other', p_description, p_amount_minor, 'actual', null, null, null);
  perform private.set_write_ctx(true);
  update private.order_costs set vendor = p_vendor where id = cid and vendor is null;
  perform private.set_write_ctx(false);
  return cid;
end;
$$;

create or replace function admin.order_cost_vendors(p_order_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  perform private.require_permission('finance.read');
  return coalesce((select jsonb_object_agg(c.id::text, c.vendor) from private.order_costs c where c.order_id = p_order_id and c.vendor is not null), '{}'::jsonb);
end;
$$;

-- ---------------------------------------------------------------------------------------------------------------------------------
-- PayLater: an approval by the provider is recorded, NOT counted as received. It never changes the paid amount, the balance, the deposit or any report.
-- ---------------------------------------------------------------------------------------------------------------------------------
create or replace function admin.record_paylater(p_order_id uuid, p_method text, p_amount_minor bigint)
returns uuid
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  o public.orders%rowtype;
  rid uuid;
begin
  perform private.require_permission('payments.record');
  if p_method is null or p_method not in ('cash', 'card', 'fawran') then
    raise exception 'choose the payment method' using errcode = '22023';
  end if;
  if p_amount_minor is null or p_amount_minor <= 0 then
    raise exception 'a PayLater amount must be greater than zero' using errcode = '22023';
  end if;
  select * into o from public.orders where id = p_order_id for update;
  if not found then
    raise exception 'order not found' using errcode = 'P0002';
  end if;
  if o.status = 'cancelled' then
    raise exception 'a cancelled order cannot receive a payment' using errcode = '55000';
  end if;
  if o.amount_paid_minor + p_amount_minor + coalesce((select sum(amount_minor) from private.order_paylater where order_id = o.id), 0) > o.net_payable_minor then
    raise exception 'the PayLater amounts and the payments together would exceed the amount payable on this order' using errcode = '55000';
  end if;
  if exists (select 1 from private.order_paylater where order_id = o.id and method = p_method and amount_minor = p_amount_minor and created_at > now() - interval '60 seconds') then
    raise exception 'this PayLater approval was just recorded; nothing was added twice' using errcode = '55000';
  end if;
  perform private.set_write_ctx(true);
  insert into private.order_paylater (order_id, method, amount_minor, recorded_by) values (o.id, p_method, p_amount_minor, (select auth.uid())) returning id into rid;
  perform private.audit('order.paylater_recorded', 'order', o.id::text, jsonb_build_object('paylater_id', rid, 'method', p_method, 'amount_minor', p_amount_minor));
  perform private.set_write_ctx(false);
  return rid;
end;
$$;

create or replace function admin.order_paylater(p_order_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  perform private.require_permission('payments.read');
  return coalesce((select jsonb_agg(jsonb_build_object('id', l.id, 'method', l.method, 'amount_minor', l.amount_minor, 'created_at', l.created_at) order by l.created_at, l.id)
                   from private.order_paylater l where l.order_id = p_order_id), '[]'::jsonb);
end;
$$;

do $grants$
declare
  f text;
begin
  foreach f in array array[
    'admin.create_simple_order(uuid, text, text, integer, bigint, text, bigint)', 'admin.add_order_package(uuid)', 'admin.update_order_package(uuid, text, text, text, text)',
    'admin.order_packages(uuid)', 'admin.add_order_cost_simple(uuid, uuid, text, text, bigint)', 'admin.order_cost_vendors(uuid)',
    'admin.record_paylater(uuid, text, bigint)', 'admin.order_paylater(uuid)'] loop
    execute format('revoke all on function %s from public, anon, service_role', f);
    execute format('grant execute on function %s to authenticated, m1_staff_gateway', f);
  end loop;
end
$grants$;

-- ---------------------------------------------------------------------------------------------------------------------------------
-- The deletion registry (records.delete) learns the new tables, so a preview counts them and a delete removes them before the order.
-- ---------------------------------------------------------------------------------------------------------------------------------
do $reg$
declare
  fid oid;
  def text;
begin
  select p.oid into strict fid from pg_proc p where p.pronamespace = 'private'::regnamespace and p.proname = 'record_registry';
  def := pg_get_functiondef(fid);
  if position($r$    (53, 'public.order_tracking_events',$r$ in def) = 0 then
    raise exception 'record_registry anchor missing';
  end if;
  def := replace(def, $r$    (53, 'public.order_tracking_events',$r$,
    $r$    (49, 'private.order_paylater',                'PayLater approvals', 'order_id = any($2)'),
    (54, 'private.order_package_event_authors',    'Package update authors', 'event_id in (select id from public.order_package_events where package_id in (select id from public.order_packages where order_id = any($2)))'),
    (55, 'public.order_package_events',            'Package tracking updates', 'package_id in (select id from public.order_packages where order_id = any($2))'),
    (56, 'public.order_packages',                  'Packages', 'order_id = any($2)'),
    (53, 'public.order_tracking_events',$r$);
  execute def;
end
$reg$;
