-- PLAT-0019 reconciliation of eight imported orders with their official numbers (an OPERATOR script, run AFTER 20261215120000_flexible_order_numbering.sql and a verified snapshot; run it in one
-- transaction: psql -1 -f ...). IDEMPOTENT: an order that already holds its official number is skipped; running it twice changes nothing the second time.
-- It changes ONLY orders.order_ref (the previous H- reference moves to legacy_ref, so the old reference still finds the order) and consumes the owner-held reservation of each number. It touches no
-- total, cost, payment, discount, cashback, point, balance, status, date, refund, receipt, customer link or historical-import record, and it creates nothing. It refuses (changing nothing) when any
-- order is not in the state the owner confirmed (stable internal id, current reference, total), when a target number is already used by another order, or when ANY financial figure or any monthly
-- financial report (revenue by completion month, cash by payment month, net of refunds) differs after the change from what it was before.
do $reconcile$
declare
  m record;
  o public.orders%rowtype;
  before_fin text;
  after_fin text;
  before_rep text;
  after_rep text;
  changed integer := 0;
  skipped integer := 0;
begin
  if to_regprocedure('private.issue_order_ref()') is null then
    raise exception 'the flexible order numbering migration is not applied: nothing changed' using errcode = '55000';
  end if;
  -- everything that carries money, dates, customers and statuses, WITHOUT the references (those are what changes)
  select md5(coalesce(string_agg(row_to_json(x)::text, '|' order by x.id), '')) into before_fin
  from (select id, customer_id, status, total_minor, net_payable_minor, discount_minor, loyalty_credit_minor, amount_paid_minor, balance_due_minor, deposit_required_minor, created_at, completed_at, origin, workflow_version
        from public.orders) x;
  select md5(coalesce(string_agg(r, '|' order by y, mo), '')) into before_rep
  from (select y, mo, private.financial_report_data(y, mo)::text r from generate_series(2024, 2027) y, generate_series(1, 12) mo) q;

  for m in select * from (values
      ('c0b67c06-ae63-4266-a6b4-37ceeccc0176'::uuid, 'H-2610-00020', '261003', 660000::bigint),
      ('55f4d835-1d56-4e0b-961c-fe93c2ca1b38'::uuid, 'H-2610-00021', '261001', 335000::bigint),
      ('f8f864a3-93b2-4609-8e15-55e65c6b50eb'::uuid, 'H-2610-00022', '261004', 335000::bigint),
      ('5e0d9b2a-4f16-4ee2-aa39-995e9f35bc7f'::uuid, 'H-2610-00023', '261002', 1483000::bigint),
      ('60652938-5887-4715-ba3c-ec6822aa47de'::uuid, 'H-2611-00024', '261005', 97900::bigint),
      ('ed3edbaf-76a4-43a5-80e7-4cf09aec5eff'::uuid, 'H-2611-00025', '261006', 500000::bigint),
      ('261eb70b-4f28-4b06-bd28-8ea2a1b64109'::uuid, 'H-2611-00026', '261007', 339000::bigint),
      ('330d3d14-8730-42ba-957b-51ffbfbc6ace'::uuid, 'H-2612-00027', '261009', 78000::bigint)
    ) v (id, current_ref, official_ref, total_minor) order by v.official_ref
  loop
    select * into o from public.orders where id = m.id for update;
    if not found then
      raise exception 'order % does not exist: nothing changed', m.id using errcode = '55000';
    end if;
    if o.origin <> 'historical_import' or o.total_minor <> m.total_minor then
      raise exception 'order % is not the imported order the owner confirmed (origin %, total %): nothing changed', m.id, o.origin, o.total_minor using errcode = '55000';
    end if;
    if o.order_ref = m.official_ref then
      skipped := skipped + 1;
      continue;
    end if;
    if o.order_ref <> m.current_ref then
      raise exception 'order % has the reference %, not the confirmed %: nothing changed', m.id, o.order_ref, m.current_ref using errcode = '55000';
    end if;
    if exists (select 1 from public.orders x where (x.order_ref = m.official_ref or x.legacy_ref = m.official_ref) and x.id <> o.id) then
      raise exception 'the number % is already used by another order: nothing changed', m.official_ref using errcode = '55000';
    end if;
    if not exists (select 1 from private.order_ref_reservations r where r.ref = m.official_ref and r.reason = 'owner_held') then
      raise exception 'the number % is not one the owner holds (no owner-held reservation): nothing changed', m.official_ref using errcode = '55000';
    end if;
    perform private.set_write_ctx(true);
    update public.orders set legacy_ref = coalesce(legacy_ref, order_ref), order_ref = m.official_ref where id = o.id;
    perform private.audit('order.reference_assigned', 'order', o.id::text, jsonb_build_object('from', o.order_ref, 'to', m.official_ref, 'reconciliation', 'PLAT-0019'));
    perform private.set_write_ctx(false);
    changed := changed + 1;
  end loop;

  select md5(coalesce(string_agg(row_to_json(x)::text, '|' order by x.id), '')) into after_fin
  from (select id, customer_id, status, total_minor, net_payable_minor, discount_minor, loyalty_credit_minor, amount_paid_minor, balance_due_minor, deposit_required_minor, created_at, completed_at, origin, workflow_version
        from public.orders) x;
  select md5(coalesce(string_agg(r, '|' order by y, mo), '')) into after_rep
  from (select y, mo, private.financial_report_data(y, mo)::text r from generate_series(2024, 2027) y, generate_series(1, 12) mo) q;
  if before_fin is distinct from after_fin or before_rep is distinct from after_rep then
    raise exception 'a financial figure or a monthly report changed (orders % -> %, reports % -> %): the whole run is undone', before_fin, after_fin, before_rep, after_rep using errcode = '55000';
  end if;
  raise notice 'reconciliation done: % order(s) renumbered, % already had their number; financial figures and monthly reports identical', changed, skipped;
end
$reconcile$;
