-- PLAT-0015 rollback (an OPERATOR script, not a migration). It puts the database back exactly as it was before 20261210120000_order_status_and_tracking.sql:
--   * restores the earlier definitions of admin.update_order_package (6 arguments), admin.order_packages, both admin.create_simple_order forms and private.record_plan_checked;
--   * drops the guard trigger on orders, admin.transition_order_override, admin.correct_package_update, admin.set_test_order, admin.order_test_mark, private.is_test_order,
--     private.test_deletion_enabled and private.test_order_marks (the owner's test-order designations);
--   * drops public.order_package_events.event_kind and private.order_package_event_authors.reason;
--   * restores the earlier customer wording of the five statuses that were re-worded.
-- It changes NO other record: no order, payment, status history or shipment event is touched, and no official number is released (the counters never move back).
-- Orders created while the new release was live keep the workflow they were given (version 2, with the branch of their type): rolling back does not rewrite them, and the earlier
-- functions handle a version-2 order exactly as they did before this release.
-- It REFUSES to run while any shipment-update correction, correction reason or test-order designation exists, because dropping them would destroy that data; to discard it on purpose, read it first, then run:
--   set m1.confirm_status_tracking_rollback = 'discard-new-data';
-- The audit entries written by the new functions (order.package_correction, order.package_guard_overridden) stay: the audit log is append-only.
-- The DEV-only test-record marker (supabase/dev-only/test-record-deletion), if it was installed, is independent; run its uninstall script separately.
-- Run it in one transaction (psql -1 -f ..., or the SQL Editor), after the website that uses the new functions is no longer deployed.
do $rb$
declare
  n bigint;
  confirmed boolean := coalesce(current_setting('m1.confirm_status_tracking_rollback', true) = 'discard-new-data', false);
begin
  if to_regprocedure('admin.correct_package_update(uuid, text, text, text, text, text, text)') is null then
    raise exception 'the order-status-and-tracking migration is not applied: nothing to roll back' using errcode = '55000';
  end if;
  select (select count(*) from public.order_package_events where event_kind <> 'update') + (select count(*) from private.order_package_event_authors where reason is not null)
         + coalesce((select count(*) from private.test_order_marks), 0) into n;
  if n > 0 and not confirmed then
    raise exception 'the release has created % correction or test-order record(s); rolling back would destroy them. Read them first; to discard them on purpose set m1.confirm_status_tracking_rollback = ''discard-new-data'' and run this again', n using errcode = '55000';
  end if;
end
$rb$;

drop trigger if exists orders_guard_packages on public.orders;
drop function if exists private.guard_packages_in_transit();
drop function if exists admin.transition_order_override(uuid, text, text, text);
drop function if exists admin.correct_package_update(uuid, text, text, text, text, text, text);
drop function if exists admin.set_test_order(uuid, boolean);
drop function if exists admin.order_test_mark(uuid);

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
  v_orders uuid[];
  v_users uuid[];
  r record;
  all_blockers jsonb;
begin
  base := private.record_plan_pick(p_customers, p_orders);
  v_orders := private.record_uuids(base, '{ids,orders}');
  v_users := private.record_uuids(base, '{ids,users}');
  for r in
    select o.order_ref, exists (select 1 from public.payments p where p.order_id = o.id) as paid
    from public.orders o
    where o.id = any (v_orders) and o.origin <> 'historical_import'
      and (o.status = 'delivered' or exists (select 1 from public.payments p where p.order_id = o.id))
    order by o.order_ref
  loop
    extra := extra || jsonb_build_array(jsonb_build_object('code', 'issued_financial_record', 'rows', 1,
      'message', 'Order ' || r.order_ref || case when r.paid then ' has recorded payments' else ' is delivered' end
                 || ', so its financial history is kept and it cannot be deleted. Cancel it or refund it instead.'));
  end loop;
  if coalesce(array_length(v_users, 1), 0) > 0 then
    extra := extra || jsonb_build_array(jsonb_build_object('code', 'registered_account', 'rows', array_length(v_users, 1),
      'message', 'A selected customer has a registered sign-in account. Deleting a customer who can sign in is not offered here.'));
  end if;
  all_blockers := (base -> 'blockers') || extra;
  return base || jsonb_build_object('needs_ack', false, 'confirm_phrase', replace(base ->> 'confirm_phrase', 'NON-SYNTHETIC ', ''),
                                    'blockers', all_blockers, 'can_execute', jsonb_array_length(all_blockers) = 0);
end;
$$;

drop function if exists private.is_test_order(uuid);
drop function if exists private.test_deletion_enabled();
drop table if exists private.test_order_marks;
alter table public.order_package_events drop column if exists event_kind;
alter table private.order_package_event_authors drop column if exists reason;

update public.order_statuses s
   set customer_label = v.label, customer_description = v.description
  from (values
    ('live_tracking', 'Live tracking', 'Your order is on its way. Follow each update from our team below.'),
    ('arrived_in_qatar', 'Order arrived in Qatar', 'Your order has arrived in Qatar.'),
    ('carrier_delivering', 'Carrier delivering order to M1', 'The carrier is delivering your order to M1.'),
    ('items_arrived', 'Items arrived at M1', 'Your items have arrived at M1.'),
    ('awaiting_scheduling', 'Awaiting scheduling for pickup or delivery', 'Your items are at M1. We will contact you to schedule pickup or delivery.')
  ) as v (code, label, description)
 where s.code = v.code;
