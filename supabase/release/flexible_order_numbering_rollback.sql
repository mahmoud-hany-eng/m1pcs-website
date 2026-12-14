-- PLAT-0019 rollback (an OPERATOR script, not a migration). Puts the official order numbering back to the strictly increasing counter: restores the earlier counter guard, private.next_code and
-- admin.assign_order_reference from the copies the migration kept, drops the new functions, triggers and the two tables (reservations, ledger), and moves each year's order counter up to the
-- highest official number that exists, so the earlier rule never issues a number that is already used. It changes no order, reference, payment, report or customer. Orders renumbered by the
-- reconciliation keep their official numbers (use the reconciliation's own record in the audit log to undo those, if ever needed). Run in one transaction (psql -1 -f ...).
do $rb$
declare
  rec record;
  n integer := 0;
begin
  if to_regprocedure('private.issue_order_ref()') is null then
    raise exception 'the flexible order numbering migration is not applied: nothing to roll back' using errcode = '55000';
  end if;
  for rec in select signature, def from private.release_function_backups where signature like 'plat0019:%' loop
    execute rec.def;
    n := n + 1;
  end loop;
  if n <> 3 then
    raise exception 'the saved earlier definitions are missing: nothing rolled back' using errcode = '55000';
  end if;
end
$rb$;
drop trigger if exists orders_order_ref_ledger on public.orders;
drop trigger if exists order_receipts_ref_ledger on private.order_receipts;
drop function if exists admin.next_order_ref_preview();
drop function if exists admin.check_order_ref(text);
drop function if exists private.issue_order_ref();
drop function if exists private.suggest_order_ref(text);
drop function if exists private.order_ref_problem(text);
drop function if exists private.order_ref_taken(text);
drop function if exists private.order_ref_ledger_sync();
drop function if exists private.order_ref_ledger_receipt();
-- the earlier rule counts up from the counter: it must never be behind a number that exists
do $counter$
declare
  r record;
begin
  perform set_config('m1.order_cursor', 'on', true);
  for r in
    select substr(o.order_ref, 1, 2) as sc, max(substr(o.order_ref, 4)::bigint) as mx
    from public.orders o where o.order_ref ~ '^[0-9]{2}1[0-9]{3,}$' group by 1
  loop
    insert into private.reference_counters as c (kind, scope, last_value) values ('O', r.sc, r.mx)
    on conflict (kind, scope) do update set last_value = greatest(c.last_value, excluded.last_value);
  end loop;
end
$counter$;
drop table if exists private.order_ref_ledger;
drop table if exists private.order_ref_reservations;
