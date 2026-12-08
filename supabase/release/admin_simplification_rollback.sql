-- PLAT-0013 rollback (an OPERATOR script, not a migration). It puts the database back exactly as it was before 20261208120000_admin_simplification.sql:
--   * drops the eight admin.* functions and the four tables the migration created, and the two columns it added (orders.order_type, order_costs.vendor);
--   * restores the deletion registry (private.record_registry) to its earlier definition.
-- It changes NO existing record. It REFUSES to run while any of the data the new workflow created exists (a package, a package update, a PayLater approval, an order type, a
-- cost vendor), because dropping it would destroy that data; to discard it on purpose, first read what exists, then run:  set m1.confirm_phase3_rollback = 'discard-new-data';
-- Run it in one transaction (psql -1 -f ..., or the SQL Editor), after the website that uses the new workflow is no longer deployed.
do $rb$
declare
  fid oid;
  def text;
  n bigint;
  confirmed boolean := coalesce(current_setting('m1.confirm_phase3_rollback', true) = 'discard-new-data', false);
begin
  if to_regclass('public.order_packages') is null then
    raise exception 'the simplified-workflow migration is not applied: nothing to roll back' using errcode = '55000';
  end if;
  select (select count(*) from public.order_packages) + (select count(*) from public.order_package_events) + (select count(*) from private.order_paylater)
       + (select count(*) from public.orders where order_type is not null) + (select count(*) from private.order_costs where vendor is not null) into n;
  if n > 0 and not confirmed then
    raise exception 'the new workflow has created % record(s) (packages, package updates, PayLater approvals, order types, cost vendors); rolling back would destroy them. Nothing was changed. To discard them on purpose: set m1.confirm_phase3_rollback = ''discard-new-data'';', n using errcode = '55000';
  end if;

  select p.oid into strict fid from pg_proc p where p.pronamespace = 'private'::regnamespace and p.proname = 'record_registry';
  def := pg_get_functiondef(fid);
  def := replace(def, $r$    (49, 'private.order_paylater',                'PayLater approvals', 'order_id = any($2)'),
$r$, '');
  def := replace(def, $r$    (54, 'private.order_package_event_authors',    'Package author records', 'event_id in (select id from public.order_package_events where package_id in (select id from public.order_packages where order_id = any($2)))'),
    (55, 'public.order_package_events',            'Package tracking updates', 'package_id in (select id from public.order_packages where order_id = any($2))'),
    (56, 'public.order_packages',                  'Packages', 'order_id = any($2)'),
$r$, '');
  if position('order_package' in def) > 0 or position('order_paylater' in def) > 0 then
    raise exception 'the deletion registry could not be restored; nothing was changed' using errcode = '55000';
  end if;
  execute def;

  drop function if exists admin.create_simple_order(uuid, text, text, integer, bigint, text, bigint);
  drop function if exists admin.add_order_package(uuid);
  drop function if exists admin.update_order_package(uuid, text, text, text, text);
  drop function if exists admin.order_packages(uuid);
  drop function if exists admin.add_order_cost_simple(uuid, uuid, text, text, bigint);
  drop function if exists admin.order_cost_vendors(uuid);
  drop function if exists admin.record_paylater(uuid, text, bigint);
  drop function if exists admin.order_paylater(uuid);
  drop table if exists private.order_package_event_authors;
  drop table if exists public.order_package_events;
  drop table if exists public.order_packages;
  drop table if exists private.order_paylater;
  alter table public.orders drop column if exists order_type;
  alter table private.order_costs drop column if exists vendor;
end
$rb$;
