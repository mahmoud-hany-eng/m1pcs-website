-- PLAT-0014 rollback (an OPERATOR script, not a migration). It puts the database back exactly as it was before 20261209120000_owner_refinements.sql:
--   * restores private.order_cost_rollup() to the earlier definition (the purchase costs, with no cashback subtracted);
--   * restores the 5-argument admin.update_order_package and admin.order_packages (no location) and drops the 6-argument form;
--   * drops admin.add_order_cashback, void_order_cashback, order_cashback and the 10-argument admin.create_simple_order;
--   * restores the deletion registry (private.record_registry) to its earlier definition;
--   * drops private.order_cashback and public.order_package_events.location.
-- It changes NO other record. It REFUSES to run while any cashback entry or any package-update location exists, because dropping them would destroy that data and would change the
-- direct cost (and so the profit) of the orders that have cashback; to discard them on purpose, first read what exists, then run:  set m1.confirm_phase4_rollback = 'discard-new-data';
-- Run it in one transaction (psql -1 -f ..., or the SQL Editor), after the website that uses cashback and locations is no longer deployed.
do $rb$
declare
  fid oid;
  def text;
  n bigint;
  confirmed boolean := coalesce(current_setting('m1.confirm_phase4_rollback', true) = 'discard-new-data', false);
begin
  if to_regclass('private.order_cashback') is null then
    raise exception 'the owner-refinements migration is not applied: nothing to roll back' using errcode = '55000';
  end if;
  select (select count(*) from private.order_cashback) + (select count(*) from public.order_package_events where location is not null) into n;
  if n > 0 and not confirmed then
    raise exception 'the refinements have created % record(s) (cashback entries, package-update locations); rolling back would destroy them and change the direct costs of the orders that have cashback. Nothing was changed. To discard them on purpose: set m1.confirm_phase4_rollback = ''discard-new-data'' and run this script again.', n using errcode = '55000';
  end if;

  select p.oid into strict fid from pg_proc p where p.pronamespace = 'private'::regnamespace and p.proname = 'record_registry';
  def := pg_get_functiondef(fid);
  def := replace(def, $r$    (57, 'private.order_cashback',                'Cashback entries', 'order_id = any($2)'),
$r$, '');
  if position('order_cashback' in def) > 0 then
    raise exception 'the deletion registry could not be restored; nothing was changed' using errcode = '55000';
  end if;
  execute def;
end
$rb$;

drop function if exists admin.create_simple_order(uuid, text, text, integer, bigint, text, jsonb, bigint, bigint, bigint);
drop function if exists admin.add_order_cashback(uuid, uuid, text, text, bigint);
drop function if exists admin.void_order_cashback(uuid, integer, text);
drop function if exists admin.order_cashback(uuid);
drop function if exists admin.update_order_package(uuid, text, text, text, text, text);

create or replace function private.order_cost_rollup()
returns table (order_id uuid, actual_minor bigint, estimated_minor bigint, entries integer, estimated_entries integer, costs_complete boolean, cost_state text)
language sql
stable
security definer
set search_path = ''
as $$
  select c.order_id,
         coalesce(sum(c.amount_minor) filter (where c.cost_kind = 'actual'), 0)::bigint,
         coalesce(sum(c.amount_minor) filter (where c.cost_kind = 'estimated'), 0)::bigint,
         count(*)::integer,
         (count(*) filter (where c.cost_kind = 'estimated'))::integer,
         coalesce(s.costs_complete, false),
         case when coalesce(s.costs_complete, false) and count(*) filter (where c.cost_kind = 'estimated') = 0 then 'complete' else 'incomplete' end
  from private.order_costs c
  left join private.order_cost_state s on s.order_id = c.order_id
  where c.status = 'active'
  group by c.order_id, s.costs_complete
$$;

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

drop table if exists private.order_cashback;
alter table public.order_package_events drop column if exists location;
