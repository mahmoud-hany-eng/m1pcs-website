-- Order status journey and nested Live Tracking (PLAT-0015). ADDITIVE: no column, table, record or history row is removed or rewritten.
--   * order_statuses wording       the five statuses the owner re-worded (codes unchanged, so every order, history row and transition is untouched)
--   * package updates              follow the order's Live Tracking phase exactly like the order-level updates: normal updates only while the order is in Live Tracking, an
--                                  owner correction (with a reason, audited) afterwards. Version-1 orders keep the earlier, permissive behaviour.
--   * guard on advancing           an order cannot leave Live Tracking for "arrived in Qatar" while one of its packages has not arrived, unless the owner overrides it with a reason
--                                  (admin.transition_order_override, audited). One package arriving never advances the order by itself.
--   * admin.create_simple_order    a new simplified order follows the current workflow (version 2) and its branch comes from its order type: Whole PC -> the PC build steps,
--                                  Individual component / Bundle deal -> the items-arrived steps. Existing orders are not touched.
--   * private.test_deletion_enabled / private.test_order_marks / private.record_plan_checked
--                                  the administrative deletion keeps blocking orders that carry payments, unless BOTH hold: the database says it is a verified DEV test database (a
--                                  table that only the DEV-only script creates, switched on) AND the owner has explicitly marked that one order as a test order
--                                  (admin.set_test_order; owner only; refused unless the marker is on; never an imported historical order). Everything else it protects is unchanged.

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 1. Wording
-- ---------------------------------------------------------------------------------------------------------------------------------
update public.order_statuses s
   set customer_label = v.label, customer_description = v.description
  from (values
    ('live_tracking', 'Live Tracking', 'Your order is on its way. Follow each shipment update from our team below.'),
    ('arrived_in_qatar', 'Order has arrived in Qatar', 'Your order has arrived in Qatar.'),
    ('carrier_delivering', 'Carrier is delivering the order to M1', 'The carrier is delivering your order to M1.'),
    ('items_arrived', 'Items have arrived at M1', 'Your items have arrived at M1.'),
    ('awaiting_scheduling', 'Awaiting pickup or delivery scheduling', 'Your items are at M1. We will contact you to schedule pickup or delivery.')
  ) as v (code, label, description)
 where s.code = v.code;

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 2. Package updates: a correction is marked (customers see the mark), its reason stays private
-- ---------------------------------------------------------------------------------------------------------------------------------
alter table public.order_package_events add column if not exists event_kind text not null default 'update' check (event_kind in ('update', 'correction'));
alter table private.order_package_event_authors add column if not exists reason text check (reason is null or char_length(btrim(reason)) between 3 and 500);

create or replace function admin.update_order_package(p_package_id uuid, p_tracking_number text, p_carrier text, p_status text, p_message text, p_location text)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  pk public.order_packages%rowtype;
  o public.orders%rowtype;
  phase text;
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
  select * into o from public.orders where id = pk.order_id;
  if o.status = 'cancelled' then
    raise exception 'a cancelled order cannot be tracked' using errcode = '55000';
  end if;
  -- An order on the current workflow takes shipment updates while it is in Live Tracking; before and after, the same rule as the order's own updates applies.
  phase := private.tracking_phase(o);
  if phase is not null and phase <> 'live' then
    raise exception '%', case phase
      when 'not_started' then 'Tracking updates open when the order reaches Live Tracking. None can be added before then.'
      when 'paused' then 'This order is on hold, so tracking updates wait until it returns to Live Tracking.'
      else 'Live Tracking has ended for this order, so its shipment history is read-only. Adding to it now is a correction, made by the owner with a reason.' end
      using errcode = '55000';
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

-- After Live Tracking: an entry in a package's shipment history is a CORRECTION: owner only, with a reason, marked for the customer, audited. It never edits or removes an earlier entry.
create or replace function admin.correct_package_update(p_package_id uuid, p_tracking_number text, p_carrier text, p_status text, p_message text, p_location text, p_reason text)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  pk public.order_packages%rowtype;
  o public.orders%rowtype;
  phase text;
  tn text := nullif(btrim(coalesce(p_tracking_number, '')), '');
  ca text := nullif(btrim(coalesce(p_carrier, '')), '');
  msg text := nullif(btrim(coalesce(p_message, '')), '');
  loc text := nullif(btrim(coalesce(p_location, '')), '');
  why text := btrim(coalesce(p_reason, ''));
  eid uuid;
begin
  perform private.require_permission('tracking.correct');
  if char_length(why) < 3 or char_length(why) > 500 then
    raise exception 'a reason is required to add a correction to the shipment history (3 to 500 characters)' using errcode = '22023';
  end if;
  if p_status is null or p_status not in ('not_ordered', 'ordered', 'shipped', 'in_transit', 'arrived_in_qatar', 'out_for_delivery', 'delivered', 'issue') then
    raise exception 'choose the tracking status' using errcode = '22023';
  end if;
  if (tn is not null and char_length(tn) > 80) or (ca is not null and char_length(ca) > 200) or (msg is not null and char_length(msg) > 500) or (loc is not null and char_length(loc) > 120) then
    raise exception 'a field is too long' using errcode = '22023';
  end if;
  select * into pk from public.order_packages where id = p_package_id for update;
  if not found then
    raise exception 'package not found' using errcode = 'P0002';
  end if;
  select * into o from public.orders where id = pk.order_id;
  phase := private.tracking_phase(o);
  if phase is null then
    raise exception 'this order is on the earlier workflow; shipment updates are added normally' using errcode = '55000';
  end if;
  if phase = 'live' then
    raise exception 'Live Tracking is open for this order; add a normal shipment update' using errcode = '55000';
  end if;
  if phase not in ('ended', 'paused') then
    raise exception 'a correction can only be added after Live Tracking has started' using errcode = '55000';
  end if;
  perform private.set_write_ctx(true);
  update public.order_packages set tracking_number = tn, carrier = ca, status = p_status where id = pk.id;
  insert into public.order_package_events (package_id, status, message, location, event_kind) values (pk.id, p_status, msg, loc, 'correction') returning id into eid;
  insert into private.order_package_event_authors (event_id, user_id, reason) values (eid, (select auth.uid()), why);
  perform private.audit('order.package_correction', 'order', pk.order_id::text, jsonb_build_object('package_id', pk.id, 'event_id', eid, 'status', p_status, 'reason', left(why, 500)));
  perform private.set_write_ctx(false);
  return jsonb_build_object('package_id', pk.id, 'event_id', eid);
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
             'events', coalesce((select jsonb_agg(jsonb_build_object('id', e.id, 'status', e.status, 'message', e.message, 'location', e.location, 'kind', e.event_kind, 'created_at', e.created_at, 'by', sm.display_name)
                                 order by e.created_at desc, e.id desc)
                                 from public.order_package_events e left join private.order_package_event_authors au on au.event_id = e.id left join private.staff_members sm on sm.user_id = au.user_id where e.package_id = p.id), '[]'::jsonb))
           order by p.position)
    from public.order_packages p where p.order_id = p_order_id), '[]'::jsonb));
end;
$$;

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 3. One package arriving never advances the order; leaving Live Tracking while a package has not arrived needs the owner's explicit override
-- ---------------------------------------------------------------------------------------------------------------------------------
create or replace function private.guard_packages_in_transit()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  n integer;
begin
  if old.workflow_version >= 2 and old.status = 'live_tracking' and new.status = 'arrived_in_qatar' then
    select count(*) into n from public.order_packages p where p.order_id = old.id and p.status not in ('arrived_in_qatar', 'out_for_delivery', 'delivered');
    if n > 0 and coalesce(current_setting('m1.package_override', true), '') <> 'on' then
      raise exception '% of this order''s packages have not arrived yet, so the order stays in Live Tracking. When every package has arrived it can move on; the owner can override this with a reason.', n using errcode = '55000';
    end if;
  end if;
  return new;
end;
$$;
revoke all on function private.guard_packages_in_transit() from public;
create or replace trigger orders_guard_packages before update of status on public.orders for each row execute function private.guard_packages_in_transit();

create or replace function admin.transition_order_override(p_order_id uuid, p_to_status text, p_reason text, p_override_reason text)
returns void
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  o public.orders%rowtype;
  n integer;
  why text := btrim(coalesce(p_override_reason, ''));
begin
  perform private.require_permission('tracking.correct');
  if char_length(why) < 3 or char_length(why) > 500 then
    raise exception 'say why the order moves on while a package is still in transit (3 to 500 characters)' using errcode = '22023';
  end if;
  select * into o from public.orders where id = p_order_id for update;
  if not found then
    raise exception 'order not found' using errcode = 'P0002';
  end if;
  select count(*) into n from public.order_packages p where p.order_id = o.id and p.status not in ('arrived_in_qatar', 'out_for_delivery', 'delivered');
  perform set_config('m1.package_override', 'on', true);
  perform admin.transition_order(p_order_id, p_to_status, coalesce(nullif(btrim(coalesce(p_reason, '')), ''), 'Owner override: ' || left(why, 400)));
  perform set_config('m1.package_override', '', true);
  perform private.audit('order.package_guard_overridden', 'order', o.id::text, jsonb_build_object('to', p_to_status, 'packages_not_arrived', n, 'reason', left(why, 500)));
end;
$$;

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 4. A new simplified order follows the current workflow; its branch comes from its type (the earlier forms keep working and now do the same)
-- ---------------------------------------------------------------------------------------------------------------------------------
create or replace function admin.create_simple_order(p_customer_id uuid, p_order_type text, p_description text, p_packages integer, p_total_minor bigint, p_idempotency_key text, p_expected_deposit_minor bigint)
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
  update public.orders set order_type = p_order_type, workflow_version = 2,
         fulfillment_type = case when p_order_type = 'whole_pc' then 'custom_pc_build' else 'parts_only' end
   where id = oid and order_type is null;
  insert into public.order_packages (order_id, position) select oid, g from generate_series(1, p_packages) g on conflict (order_id, position) do nothing;
  select count(*) into n from public.order_packages where order_id = oid;
  perform private.audit('order.simple_created', 'order', oid::text, jsonb_build_object('order_type', p_order_type, 'packages', n));
  perform private.set_write_ctx(false);
  return oid;
end;
$$;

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
  update public.orders set order_type = p_order_type, workflow_version = 2,
         fulfillment_type = case when p_order_type = 'whole_pc' then 'custom_pc_build' else 'parts_only' end
   where id = oid and order_type is null;
  insert into public.order_packages (order_id, position) select oid, g from generate_series(1, p_packages) g on conflict (order_id, position) do nothing;
  select count(*) into n from public.order_packages where order_id = oid;
  perform private.audit('order.simple_created', 'order', oid::text, jsonb_build_object('order_type', p_order_type, 'packages', n));
  perform private.set_write_ctx(false);
  return oid;
end;
$$;

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 5. Administrative deletion of TEST records that carry financial history
-- ---------------------------------------------------------------------------------------------------------------------------------
-- True only in a database where the DEV-only test-record script (an operator script, never a migration) created its marker table AND switched it on. Every other database (operations,
-- production, a fresh clone) has no such table, so the answer is false and the financial-history protection below is exactly what it was.
create or replace function private.test_deletion_enabled()
returns boolean
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if to_regclass('private.test_data_environment') is null then
    return false;
  end if;
  return coalesce((select e.enabled from private.test_data_environment e limit 1), false);
end;
$$;
revoke all on function private.test_deletion_enabled() from public;

-- The environment marker is not enough on its own: each order that may be deleted with its financial history is designated, one by one, by the owner. The table is empty and inert
-- everywhere the marker is absent (admin.set_test_order refuses to write without it). A row records which order (and its number, which stays reserved), who designated it and, if the
-- designation was withdrawn, when (rows are never deleted: the history of designations stays).
create table if not exists private.test_order_marks (
  order_id uuid primary key,
  order_ref text not null,
  marked_by uuid,
  marked_at timestamptz not null default now(),
  removed_at timestamptz
);
alter table private.test_order_marks enable row level security;
revoke all on table private.test_order_marks from public, anon, authenticated, service_role;

-- true only for an order that is explicitly designated AND is not an imported historical record, in a database whose DEV marker is on
create or replace function private.is_test_order(p_order_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select private.test_deletion_enabled()
     and exists (select 1 from private.test_order_marks m where m.order_id = p_order_id and m.removed_at is null)
     and exists (select 1 from public.orders o where o.id = p_order_id and o.origin <> 'historical_import')
$$;
revoke all on function private.is_test_order(uuid) from public;

-- What the order page needs: whether the owner can designate this order (marker on, owner permission, not an imported record) and whether it is designated.
create or replace function admin.order_test_mark(p_order_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  can_mark boolean;
begin
  perform private.require_permission('orders.read');
  can_mark := private.test_deletion_enabled()
              and private.has_permission('records.delete')
              and exists (select 1 from public.orders o where o.id = p_order_id and o.origin <> 'historical_import');
  return jsonb_build_object('available', can_mark, 'marked', private.is_test_order(p_order_id));
end;
$$;

-- The owner's designation of ONE order as a test order (or its removal). Only where the DEV marker is on; never an imported historical record; audited.
create or replace function admin.set_test_order(p_order_id uuid, p_is_test boolean)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  o public.orders%rowtype;
begin
  perform private.require_permission('records.delete');
  if not private.test_deletion_enabled() then
    raise exception 'Test orders can only be designated in the DEV test database, with the test-record marker switched on.' using errcode = '55000';
  end if;
  select * into o from public.orders where id = p_order_id for update;
  if not found then
    raise exception 'order not found' using errcode = 'P0002';
  end if;
  if o.origin = 'historical_import' then
    raise exception 'An imported historical order is never designated as a test order; it keeps its own protection.' using errcode = '55000';
  end if;
  if coalesce(p_is_test, false) then
    insert into private.test_order_marks (order_id, order_ref, marked_by) values (o.id, o.order_ref, (select auth.uid()))
      on conflict (order_id) do update set marked_by = case when private.test_order_marks.removed_at is null then private.test_order_marks.marked_by else excluded.marked_by end,
                                           marked_at = case when private.test_order_marks.removed_at is null then private.test_order_marks.marked_at else now() end, removed_at = null;
  else
    update private.test_order_marks set removed_at = now() where order_id = o.id and removed_at is null;
  end if;
  perform private.audit(case when coalesce(p_is_test, false) then 'order.test_marked' else 'order.test_unmarked' end, 'order', o.id::text, jsonb_build_object('order_ref', o.order_ref));
  return jsonb_build_object('order_id', o.id, 'marked', coalesce(p_is_test, false));
end;
$$;

create or replace function private.record_plan_checked(p_customers uuid[], p_orders uuid[])
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  base jsonb;
  extra jsonb := '[]'::jsonb;
  warns jsonb := '[]'::jsonb;
  v_orders uuid[];
  v_users uuid[];
  r record;
  all_blockers jsonb;
  test_mode boolean := private.test_deletion_enabled();
begin
  base := private.record_plan_pick(p_customers, p_orders);
  v_orders := private.record_uuids(base, '{ids,orders}');
  v_users := private.record_uuids(base, '{ids,users}');
  for r in
    select o.id, o.order_ref, o.status,
           (select count(*) from public.payments p where p.order_id = o.id) as n_pay,
           (select count(*) from private.order_costs c where c.order_id = o.id) as n_cost,
           (select count(*) from private.order_cashback k where k.order_id = o.id) as n_cashback,
           (select count(*) from public.order_refunds rf where rf.order_id = o.id) as n_refund,
           (select count(*) from public.loyalty_ledger l where l.order_id = o.id) as n_loyalty,
           (select count(*) from public.order_tracking_events e where e.order_id = o.id)
             + (select count(*) from public.order_package_events pe join public.order_packages pk on pk.id = pe.package_id where pk.order_id = o.id) as n_tracking
    from public.orders o
    where o.id = any (v_orders) and o.origin <> 'historical_import'
      and (o.status = 'delivered' or exists (select 1 from public.payments p where p.order_id = o.id))
    order by o.order_ref
  loop
    if test_mode and private.is_test_order(r.id) then
      -- A designated test order in a verified DEV test database: the financial history is deleted with the order, and the preview says exactly what that is.
      warns := warns || jsonb_build_array(jsonb_build_object('code', 'financial_history_deleted', 'order_ref', r.order_ref,
        'message', 'Order ' || r.order_ref || ' is marked as a test order with financial history (' || r.n_pay || ' payment entr' || case when r.n_pay = 1 then 'y' else 'ies' end || ', '
                   || r.n_cost || ' cost entr' || case when r.n_cost = 1 then 'y' else 'ies' end || ', ' || r.n_cashback || ' cashback, ' || r.n_refund || ' refund' || case when r.n_refund = 1 then '' else 's' end
                   || ', ' || r.n_loyalty || ' loyalty entr' || case when r.n_loyalty = 1 then 'y' else 'ies' end || ', ' || r.n_tracking || ' tracking update' || case when r.n_tracking = 1 then '' else 's' end
                   || '). It is deleted with them, and the totals and loyalty balances are recalculated. Its order number is never reused.'));
    else
      extra := extra || jsonb_build_array(jsonb_build_object('code', 'issued_financial_record', 'rows', 1,
        'message', 'Order ' || r.order_ref || case when r.n_pay > 0 then ' has recorded payments' else ' is delivered' end
                   || ', so its financial history is kept and it cannot be deleted.'
                   || case when test_mode then ' Only an order you have marked as a test order can be deleted with its financial history: mark it on its order page first, or cancel or refund it instead.'
                           else ' Cancel it or refund it instead.' end));
    end if;
  end loop;
  if coalesce(array_length(v_users, 1), 0) > 0 then
    extra := extra || jsonb_build_array(jsonb_build_object('code', 'registered_account', 'rows', array_length(v_users, 1),
      'message', 'A selected customer has a registered sign-in account. Deleting a customer who can sign in is not offered here.'));
  end if;
  all_blockers := (base -> 'blockers') || extra;
  return base || jsonb_build_object('needs_ack', false, 'confirm_phrase', replace(base ->> 'confirm_phrase', 'NON-SYNTHETIC ', ''),
                                    'blockers', all_blockers, 'can_execute', jsonb_array_length(all_blockers) = 0, 'warnings', coalesce(base -> 'warnings', '[]'::jsonb) || warns, 'test_mode', test_mode);
end;
$$;
revoke all on function private.record_plan_checked(uuid[], uuid[]) from public;

do $grants$
declare
  f text;
begin
  foreach f in array array['admin.correct_package_update(uuid, text, text, text, text, text, text)', 'admin.transition_order_override(uuid, text, text, text)', 'admin.order_test_mark(uuid)', 'admin.set_test_order(uuid, boolean)'] loop
    execute format('revoke all on function %s from public, anon, service_role', f);
    execute format('grant execute on function %s to authenticated, m1_staff_gateway', f);
  end loop;
end
$grants$;
