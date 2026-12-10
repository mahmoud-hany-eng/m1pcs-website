-- PLAT-0016 rollback (an OPERATOR script, not a migration). It puts the database back exactly as it was before 20261211120000_account_unlink_and_tracking_visibility.sql:
--   * drops admin.list_customer_accounts, admin.unlink_customer_account, admin.set_package_tracking_share and the 7-argument admin.update_order_package;
--   * restores admin.order_packages (without the visibility flag) and the customer's table-wide read of order_packages;
--   * drops the visibility columns and their trigger, and removes the permission customers.unlink.
-- It changes NO order, payment, customer or loyalty record. It does NOT re-create account links that were removed with "Unlink account" (those were deliberate; the audit log
-- records each one, and a new claim code links the account again).
-- It REFUSES to run while any package keeps its tracking number or carrier PRIVATE, because after the rollback the customer could read them again; to accept that on purpose, read what is
-- private first, then run:  set m1.confirm_visibility_rollback = 'expose-private-tracking';
-- Run it in one transaction (psql -1 -f ..., or the SQL Editor), after the website that uses the new functions is no longer deployed.
do $rb$
declare
  n bigint;
  confirmed boolean := coalesce(current_setting('m1.confirm_visibility_rollback', true) = 'expose-private-tracking', false);
begin
  if to_regprocedure('admin.unlink_customer_account(uuid, uuid)') is null then
    raise exception 'the account-unlink-and-tracking-visibility migration is not applied: nothing to roll back' using errcode = '55000';
  end if;
  select count(*) into n from public.order_packages where not share_tracking and (tracking_number is not null or carrier is not null);
  if n > 0 and not confirmed then
    raise exception '% package(s) keep their tracking number or carrier private; rolling back would make them readable by the customer again. Read them first; to accept that set m1.confirm_visibility_rollback = ''expose-private-tracking'' and run this again', n using errcode = '55000';
  end if;
end
$rb$;

drop function if exists admin.update_order_package(uuid, text, text, text, text, text, boolean);
drop function if exists admin.set_package_tracking_share(uuid, boolean);
drop function if exists admin.unlink_customer_account(uuid, uuid);
drop function if exists admin.list_customer_accounts(uuid);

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

grant select on public.order_packages to authenticated;
drop trigger if exists order_packages_sync_shared on public.order_packages;
drop function if exists private.sync_shared_tracking();
alter table public.order_packages drop column if exists shared_tracking_number;
alter table public.order_packages drop column if exists shared_carrier;
alter table public.order_packages drop column if exists share_tracking;
delete from private.role_permissions where permission_code = 'customers.unlink';
delete from private.permissions where code = 'customers.unlink';
