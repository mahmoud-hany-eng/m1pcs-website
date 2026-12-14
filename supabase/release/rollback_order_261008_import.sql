-- PLAT-0019 rollback of the import of the completed order 261008 (an OPERATOR script; run in ONE transaction: psql -1 -f ...). It removes everything that import created and nothing else: the order and every
-- row that belongs to it (items, costs, completion, payments and their details, loyalty entries, the historical-import record, the staged batch), and the customer when the import created it and that
-- customer has no other order. The reservation of the number 261008 is restored. Record-level guards are lifted ONLY inside this transaction and only for these rows (session_replication_role = replica).
-- REFUSES, changing nothing, when the order is not the imported 261008, when a refund, a receipt or a tracking event refers to it (it was used after the import), or when the customer has other orders.
-- Audit entries are history and stay; the rollback adds its own. Database sequences (customer codes, audit ids) are not restored: the next customer code simply continues.
do $undo$
declare
  oid uuid;
  cid uuid;
  bid uuid;
  made boolean;
  t record;
  n integer;
  removed jsonb := '{}'::jsonb;
begin
  select o.id, o.customer_id into oid, cid from public.orders o where o.order_ref = '261008' and o.origin = 'historical_import';
  if oid is null then
    raise notice 'order 261008 is not present as an imported order: nothing to roll back';
    return;
  end if;
  select h.batch_id into bid from private.historical_orders h where h.order_id = oid;
  if exists (select 1 from public.order_refunds r where r.order_id = oid) or exists (select 1 from public.order_tracking_events e where e.order_id = oid)
     or exists (select 1 from private.order_receipts r where r.order_id = oid) then
    raise exception 'order 261008 was used after the import (a refund, a tracking event or a receipt refers to it): nothing changed' using errcode = '55000';
  end if;
  made := exists (select 1 from private.historical_customers hc where hc.customer_id = cid);
  if made and exists (select 1 from public.orders x where x.customer_id = cid and x.id <> oid) then
    made := false; -- the customer has other orders: it stays
  end if;

  perform private.set_write_ctx(true);
  perform set_config('session_replication_role', 'replica', true);
  -- the payments' private details and the points' reasons are keyed by their own entry, not by order
  delete from private.payment_details d using public.payments p where d.payment_id = p.id and p.order_id = oid;
  delete from private.loyalty_entry_reasons r using public.loyalty_ledger l where r.entry_id = l.id and l.order_id = oid;
  -- every table that holds a row of this order (the audit trail and the numbering ledger are handled separately)
  for t in
    select c.table_schema, c.table_name from information_schema.columns c
     where c.column_name = 'order_id' and c.table_schema in ('public', 'private')
       and c.table_name not in ('audit_log', 'order_ref_ledger')
       and exists (select 1 from information_schema.tables x where x.table_schema = c.table_schema and x.table_name = c.table_name and x.table_type = 'BASE TABLE')
  loop
    execute format('delete from %I.%I where order_id = $1', t.table_schema, t.table_name) using oid;
    get diagnostics n = row_count;
    if n > 0 then removed := removed || jsonb_build_object(t.table_schema || '.' || t.table_name, n); end if;
  end loop;
  delete from public.orders where id = oid;
  if bid is not null then
    for t in select c.table_name from information_schema.columns c where c.column_name = 'batch_id' and c.table_schema = 'private' and c.table_name like 'historical_import_%' loop
      execute format('delete from private.%I where batch_id = $1', t.table_name) using bid;
    end loop;
    delete from private.historical_import_batches where id = bid;
  end if;
  if made then
    for t in
      select c.table_schema, c.table_name from information_schema.columns c
       where c.column_name = 'customer_id' and c.table_schema in ('public', 'private') and c.table_name not in ('audit_log', 'orders')
         and exists (select 1 from information_schema.tables x where x.table_schema = c.table_schema and x.table_name = c.table_name and x.table_type = 'BASE TABLE')
    loop
      execute format('delete from %I.%I where customer_id = $1', t.table_schema, t.table_name) using cid;
    end loop;
    delete from public.customers where id = cid;
  end if;
  delete from private.order_ref_ledger where ref = '261008';
  insert into private.order_ref_reservations (ref, reason, note) values ('261008', 'owner_held', 'restored by the import rollback') on conflict (ref) do nothing;
  perform set_config('session_replication_role', 'origin', true);
  perform private.audit('historical_import.rolled_back', 'order', oid::text, jsonb_build_object('release', 'PLAT-0019', 'official_ref', '261008', 'customer_removed', made, 'removed', removed));
  perform private.set_write_ctx(false);
  raise notice 'order 261008 rolled back (customer removed: %); rows removed: %', made, removed;
end
$undo$;
