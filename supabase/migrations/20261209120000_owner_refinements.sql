-- Owner refinements (PLAT-0014). ADDITIVE ONLY: no existing column, table, record or accounting rule is removed or rewritten.
--   * private.order_cashback        Cashback RECEIVED on an order: a separate positive credit (never a negative expense, never part of the customer's payments or the order's
--                                   revenue). Only active, received entries exist; there is no "expected" cashback. An entry is voided, never deleted, and keeps its history.
--   * private.order_cost_rollup()   the ONE place that totals an order's direct cost now subtracts received cashback from the ACTUAL purchase cost, so the order profit, the
--                                   monthly report, the orders list and the refund-recovery headroom all use net direct cost. Same signature, same columns, same meaning for
--                                   every order without cashback (every existing order): its rows are identical to before.
--   * public.order_package_events.location   the place a package update reports (optional), as the earlier order tracking had.
--   * admin.update_order_package (6 args)    the same update with a location; the 5-argument form stays and calls it without one.
--   * admin.create_simple_order (10 args)    the simplified order with the existing discount and loyalty-points arguments of admin.create_order; the 7-argument form stays.
--   * admin.add_order_cashback, void_order_cashback, order_cashback
-- Each new function checks its permission itself.

-- ---------------------------------------------------------------------------------------------------------------------------------
-- Cashback received
-- ---------------------------------------------------------------------------------------------------------------------------------
create table if not exists private.order_cashback (
  id uuid primary key,
  order_id uuid not null references public.orders (id) on delete cascade,
  vendor text not null check (vendor in ('Store974', 'ABBASMA Store', 'PCbuilder Qatar', 'Amazon US', 'Amazon Qatar', 'Best Buy', 'Aramex')),
  description text not null check (char_length(btrim(description)) between 1 and 200),
  amount_minor bigint not null check (amount_minor > 0 and amount_minor <= 100000000000),
  status text not null default 'active' check (status in ('active', 'voided')),
  version integer not null default 1,
  created_by uuid,
  created_at timestamptz not null default now(),
  voided_by uuid,
  voided_at timestamptz
);
create index if not exists order_cashback_order_idx on private.order_cashback (order_id, created_at);
alter table private.order_cashback enable row level security;
revoke all on table private.order_cashback from public, anon, authenticated, service_role;
create or replace trigger order_cashback_write_guard before insert or update or delete on private.order_cashback for each row execute function private.require_write_ctx();
create or replace trigger order_cashback_no_truncate before truncate on private.order_cashback for each statement execute function private.forbid_mutation();

-- Net direct cost: the ACTUAL purchase cost less the cashback actually received (estimated entries are never reduced, and cashback that was only expected is not recorded at all).
-- The result never goes below zero; the cashback functions refuse cashback above the purchase cost, and the order page warns if a later change to a purchase cost would leave it above.
create or replace function private.order_cost_rollup()
returns table (order_id uuid, actual_minor bigint, estimated_minor bigint, entries integer, estimated_entries integer, costs_complete boolean, cost_state text)
language sql
stable
security definer
set search_path = ''
as $$
  select c.order_id,
         greatest(coalesce(sum(c.amount_minor) filter (where c.cost_kind = 'actual'), 0) - coalesce(k.received, 0), 0)::bigint,
         coalesce(sum(c.amount_minor) filter (where c.cost_kind = 'estimated'), 0)::bigint,
         count(*)::integer,
         (count(*) filter (where c.cost_kind = 'estimated'))::integer,
         coalesce(s.costs_complete, false),
         case when coalesce(s.costs_complete, false) and count(*) filter (where c.cost_kind = 'estimated') = 0 then 'complete' else 'incomplete' end
  from private.order_costs c
  left join private.order_cost_state s on s.order_id = c.order_id
  left join (select k.order_id, sum(k.amount_minor) as received from private.order_cashback k where k.status = 'active' group by k.order_id) k on k.order_id = c.order_id
  where c.status = 'active'
  group by c.order_id, s.costs_complete, k.received
$$;

create or replace function admin.add_order_cashback(p_order_id uuid, p_entry_id uuid, p_vendor text, p_description text, p_amount_minor bigint)
returns uuid
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  o public.orders%rowtype;
  existing private.order_cashback%rowtype;
  new_id uuid := coalesce(p_entry_id, gen_random_uuid());
  d text := btrim(coalesce(p_description, ''));
  purchase bigint;
  received bigint;
begin
  perform private.require_permission('finance.manage');
  if p_entry_id is null and private.via_gateway() then
    raise exception 'the cashback entry needs the id the screen chose; reload the page and try again' using errcode = '22023';
  end if;
  if p_vendor is null or p_vendor not in ('Store974', 'ABBASMA Store', 'PCbuilder Qatar', 'Amazon US', 'Amazon Qatar', 'Best Buy', 'Aramex') then
    raise exception 'choose the vendor that paid the cashback' using errcode = '22023';
  end if;
  if char_length(d) not between 1 and 200 or d ~ '[\r\n]' then
    raise exception 'describe the cashback in a few words (200 characters at most)' using errcode = '22023';
  end if;
  if p_amount_minor is null or p_amount_minor <= 0 or p_amount_minor > 100000000000 then
    raise exception 'enter the cashback received in QAR (more than zero)' using errcode = '22023';
  end if;
  select * into o from public.orders where id = p_order_id for update;
  if not found then
    raise exception 'order not found' using errcode = 'P0002';
  end if;
  -- A retry of the same form (same entry id, same content) returns the entry that was already saved and saves nothing.
  select * into existing from private.order_cashback where id = new_id;
  if found then
    if existing.order_id = o.id and existing.vendor = p_vendor and existing.description = d and existing.amount_minor = p_amount_minor then
      perform set_config('m1.replayed', 'true', true);
      return existing.id;
    end if;
    raise exception 'this cashback entry id was already used for a different entry; nothing was changed' using errcode = 'M1K01';
  end if;
  perform set_config('m1.replayed', 'false', true);
  select coalesce(sum(c.amount_minor) filter (where c.cost_kind = 'actual'), 0) into purchase from private.order_costs c where c.order_id = o.id and c.status = 'active';
  select coalesce(sum(k.amount_minor), 0) into received from private.order_cashback k where k.order_id = o.id and k.status = 'active';
  if received + p_amount_minor > purchase then
    raise exception 'the cashback received (QAR %) would be more than the purchase costs recorded on this order (QAR %). Record the purchase first, or check the amount.',
      to_char((received + p_amount_minor) / 100.0, 'FM999999999999990.00'), to_char(purchase / 100.0, 'FM999999999999990.00') using errcode = '55000';
  end if;
  perform private.set_write_ctx(true);
  insert into private.order_cashback (id, order_id, vendor, description, amount_minor, created_by) values (new_id, o.id, p_vendor, d, p_amount_minor, (select auth.uid()));
  insert into private.order_cost_state (order_id, costs_complete) values (o.id, false) on conflict (order_id) do nothing;
  perform private.clear_costs_complete(o.id, 'a cashback entry was added after the costs were marked complete');
  perform private.audit('order.cashback_added', 'order', o.id::text, jsonb_build_object('cashback_id', new_id, 'vendor', p_vendor, 'amount_minor', p_amount_minor));
  perform private.set_write_ctx(false);
  return new_id;
end;
$$;

create or replace function admin.void_order_cashback(p_cashback_id uuid, p_expected_version integer, p_reason text)
returns integer
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  k private.order_cashback%rowtype;
  ord_id uuid;
  reason text := btrim(coalesce(p_reason, ''));
begin
  perform private.require_permission('finance.manage');
  if char_length(reason) < 3 then
    raise exception 'say why the cashback entry is being removed (at least 3 characters); the reason is kept in the history' using errcode = '22023';
  end if;
  if p_expected_version is null or p_expected_version < 1 then
    raise exception 'the version of the entry the screen showed must be supplied; reload the page and try again' using errcode = '22023';
  end if;
  select order_id into ord_id from private.order_cashback where id = p_cashback_id;
  if not found then
    raise exception 'cashback entry not found' using errcode = 'P0002';
  end if;
  perform 1 from public.orders where id = ord_id for update;
  select * into k from private.order_cashback where id = p_cashback_id for update;
  if k.status = 'voided' then
    perform set_config('m1.replayed', 'true', true);
    return k.version;
  end if;
  perform set_config('m1.replayed', 'false', true);
  if k.version <> p_expected_version then
    raise exception 'this cashback entry was changed by someone else while you were working on it; nothing was saved. Reload the page to see the current entry' using errcode = 'M1K03';
  end if;
  perform private.set_write_ctx(true);
  update private.order_cashback set status = 'voided', version = k.version + 1, voided_by = (select auth.uid()), voided_at = now() where id = k.id returning * into k;
  perform private.clear_costs_complete(k.order_id, 'a cashback entry was removed after the costs were marked complete');
  perform private.audit('order.cashback_voided', 'order', k.order_id::text, jsonb_build_object('cashback_id', k.id, 'reason', left(reason, 500)));
  perform private.set_write_ctx(false);
  return k.version;
end;
$$;

-- The cost breakdown the order page shows: purchase costs, cashback received, net direct cost. Staff with finance access only.
create or replace function admin.order_cashback(p_order_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  actual bigint;
  estimated bigint;
  received bigint;
begin
  perform private.require_permission('finance.read');
  select coalesce(sum(c.amount_minor) filter (where c.cost_kind = 'actual'), 0), coalesce(sum(c.amount_minor) filter (where c.cost_kind = 'estimated'), 0)
    into actual, estimated from private.order_costs c where c.order_id = p_order_id and c.status = 'active';
  select coalesce(sum(k.amount_minor), 0) into received from private.order_cashback k where k.order_id = p_order_id and k.status = 'active';
  return jsonb_build_object(
    'purchase_minor', actual + estimated, 'cashback_minor', received, 'net_minor', greatest(actual - received, 0) + estimated, 'exceeds', received > actual,
    'can_edit', private.has_permission('finance.manage'),
    'entries', coalesce((select jsonb_agg(jsonb_build_object('id', k.id, 'vendor', k.vendor, 'description', k.description, 'amount_minor', k.amount_minor, 'status', k.status,
                 'version', k.version, 'created_at', k.created_at, 'by', sm.display_name, 'voided_at', k.voided_at, 'voided_by', vm.display_name) order by k.created_at, k.id)
               from private.order_cashback k left join private.staff_members sm on sm.user_id = k.created_by left join private.staff_members vm on vm.user_id = k.voided_by
               where k.order_id = p_order_id), '[]'::jsonb));
end;
$$;

-- ---------------------------------------------------------------------------------------------------------------------------------
-- Package updates with a location
-- ---------------------------------------------------------------------------------------------------------------------------------
alter table public.order_package_events add column if not exists location text check (location is null or char_length(btrim(location)) between 1 and 120);

create or replace function admin.update_order_package(p_package_id uuid, p_tracking_number text, p_carrier text, p_status text, p_message text, p_location text)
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
  loc text := nullif(btrim(coalesce(p_location, '')), '');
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
  if loc is not null and char_length(loc) > 120 then
    raise exception 'the location is too long (120 characters at most)' using errcode = '22023';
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
  if not changed and msg is null and loc is null then
    return jsonb_build_object('package_id', pk.id, 'changed', false);
  end if;
  perform private.set_write_ctx(true);
  update public.order_packages set tracking_number = tn, carrier = ca, status = p_status where id = pk.id;
  insert into public.order_package_events (package_id, status, message, location) values (pk.id, p_status, msg, loc) returning id into eid;
  insert into private.order_package_event_authors (event_id, user_id) values (eid, (select auth.uid()));
  perform private.audit('order.package_updated', 'order', pk.order_id::text, jsonb_build_object('package_id', pk.id, 'status', p_status));
  perform private.set_write_ctx(false);
  return jsonb_build_object('package_id', pk.id, 'changed', true);
end;
$$;

-- The 5-argument form of the first release stays and now simply calls the new one without a location.
create or replace function admin.update_order_package(p_package_id uuid, p_tracking_number text, p_carrier text, p_status text, p_message text)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
begin
  perform private.require_permission('tracking.publish');
  return admin.update_order_package(p_package_id, p_tracking_number, p_carrier, p_status, p_message, null::text);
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
             'events', coalesce((select jsonb_agg(jsonb_build_object('id', e.id, 'status', e.status, 'message', e.message, 'location', e.location, 'created_at', e.created_at, 'by', sm.display_name)
                                 order by e.created_at desc, e.id desc)
                                 from public.order_package_events e left join private.order_package_event_authors au on au.event_id = e.id left join private.staff_members sm on sm.user_id = au.user_id where e.package_id = p.id), '[]'::jsonb))
           order by p.position)
    from public.order_packages p where p.order_id = p_order_id), '[]'::jsonb));
end;
$$;

-- ---------------------------------------------------------------------------------------------------------------------------------
-- The simplified order with the existing pricing: the discount (owner only, with a reason), the loyalty points, the expected figures. admin.create_order does every check,
-- applies the discount and the points in the same transaction and fixes the deposit on the GROSS total; this only adds the order type and the packages around it.
-- ---------------------------------------------------------------------------------------------------------------------------------
create or replace function admin.create_simple_order(
  p_customer_id uuid, p_order_type text, p_description text, p_packages integer, p_gross_minor bigint, p_idempotency_key text,
  p_discount jsonb, p_redeem_points bigint, p_expected_net_minor bigint, p_expected_deposit_minor bigint)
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
  if p_gross_minor is null or p_gross_minor <= 0 or p_gross_minor > 100000000000 then
    raise exception 'enter the gross selling price in QAR (more than zero)' using errcode = '22023';
  end if;
  oid := admin.create_order(p_customer_id, jsonb_build_array(jsonb_build_object('kind', 'component', 'description', d, 'quantity', 1, 'unit_price_minor', p_gross_minor)),
                            null::uuid, 'admin', null, null, p_idempotency_key, p_discount, coalesce(p_redeem_points, 0)::bigint, p_expected_net_minor, p_expected_deposit_minor, null::jsonb);
  perform private.set_write_ctx(true);
  update public.orders set order_type = p_order_type where id = oid and order_type is null;
  insert into public.order_packages (order_id, position) select oid, g from generate_series(1, p_packages) g on conflict (order_id, position) do nothing;
  select count(*) into n from public.order_packages where order_id = oid;
  perform private.audit('order.simple_created', 'order', oid::text, jsonb_build_object('order_type', p_order_type, 'packages', n));
  perform private.set_write_ctx(false);
  return oid;
end;
$$;

do $grants$
declare
  f text;
begin
  foreach f in array array[
    'admin.add_order_cashback(uuid, uuid, text, text, bigint)', 'admin.void_order_cashback(uuid, integer, text)', 'admin.order_cashback(uuid)',
    'admin.update_order_package(uuid, text, text, text, text, text)',
    'admin.create_simple_order(uuid, text, text, integer, bigint, text, jsonb, bigint, bigint, bigint)'] loop
    execute format('revoke all on function %s from public, anon, service_role', f);
    execute format('grant execute on function %s to authenticated, m1_staff_gateway', f);
  end loop;
end
$grants$;

-- ---------------------------------------------------------------------------------------------------------------------------------
-- The deletion registry (records.delete) learns the cashback table, so a preview counts it and a delete removes it before the order.
-- ---------------------------------------------------------------------------------------------------------------------------------
do $reg$
declare
  fid oid;
  def text;
begin
  select p.oid into strict fid from pg_proc p where p.pronamespace = 'private'::regnamespace and p.proname = 'record_registry';
  def := pg_get_functiondef(fid);
  if position($r$    (60, 'private.loyalty_entry_reasons',$r$ in def) = 0 then
    raise exception 'record_registry anchor missing';
  end if;
  if position($r$'private.order_cashback'$r$ in def) = 0 then
    def := replace(def, $r$    (60, 'private.loyalty_entry_reasons',$r$,
      $r$    (57, 'private.order_cashback',                'Cashback entries', 'order_id = any($2)'),
    (60, 'private.loyalty_entry_reasons',$r$);
    execute def;
  end if;
end
$reg$;
