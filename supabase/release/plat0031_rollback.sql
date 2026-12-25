-- PLAT-0031 rollback (an OPERATOR script, one transaction): puts the replaced functions back and switches the new triggers and functions off. It deletes NO data: service orders, test accounts,
-- the number history and the columns stay. Deploy the previous website first. Existing service orders remain readable as ordinary orders; review them before changing their status.
--   begin;  <this file>  commit;
do $back$
declare
  r record;
  t record;
  f text;
begin
  for r in select signature, def from private.release_function_backups where signature like 'plat0031:%' loop
    execute r.def;
  end loop;
  for t in select * from (values ('public.orders', 'orders_guard_service'), ('public.order_packages', 'order_packages_refuse_service'),
                                 ('public.order_tracking_events', 'order_tracking_events_refuse_service')) v (tbl, trg) loop
    execute format('alter table %s disable trigger %I', t.tbl, t.trg);
  end loop;
  -- the new staff functions can no longer be called; the test-account refusal triggers stay, so a test login can never become a customer
  foreach f in array array['admin.create_service_order(uuid,text,bigint,text,boolean,text,text)', 'admin.complete_service_order(uuid,text,bigint,boolean,text)',
    'admin.test_account_precheck(text)', 'admin.test_account_register(uuid,text,boolean)', 'admin.test_service_order_create(uuid,text,bigint,uuid,boolean,text)'] loop
    execute format('revoke execute on function %s from authenticated, m1_staff_gateway', f);
  end loop;
end
$back$;
