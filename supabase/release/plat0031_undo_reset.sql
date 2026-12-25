-- PLAT-0031 rollback of the one-time reset (an OPERATOR script, ONE transaction). Possible ONLY while no customer number was issued since the reset; otherwise it refuses, and nothing is lost by
-- leaving the reset in place. Restores the counter, the retired numbers and, from the backup taken before the reset, the removed test profile and its link.
--   begin;
--   create temporary table undo_input (scope text, reset_to bigint, restore_last bigint, test_customer uuid, backup_schema text) on commit drop;
--   insert into undo_input values ('26', ..., ..., '<test profile>', 'backup_vNN');
--   <this file>
--   commit;
do $undo$
declare
  i record;
  r record;
  n bigint;
begin
  select * into i from undo_input;
  lock table public.customers in share row exclusive mode;
  select last_value into n from private.reference_counters where kind = 'C' and scope = i.scope for update;
  if n is distinct from i.reset_to then
    raise exception 'customer numbers were issued since the reset: it stays' using errcode = '55000';
  end if;
  perform private.set_write_ctx(true);
  perform set_config('m1.assign_reference', 'on', true);
  for r in select id, customer_code from public.customers where customer_code like 'RETIRED-C' || i.scope || '%' loop
    update public.customers set customer_code = substr(r.customer_code, 9) where id = r.id;
  end loop;
  perform set_config('m1.assign_reference', '', true);
  execute format('insert into public.customers select * from %I.customers where id = %L', i.backup_schema, i.test_customer);
  execute format('insert into public.customer_accounts select * from %I.customer_accounts where customer_id = %L', i.backup_schema, i.test_customer);
  update private.reference_counters set last_value = i.restore_last where kind = 'C' and scope = i.scope;
  perform private.audit('customer.numbering_reset_undone', 'customer', i.test_customer::text, jsonb_build_object('scope', i.scope, 'to', i.restore_last));
  perform private.set_write_ctx(false);
end
$undo$;
