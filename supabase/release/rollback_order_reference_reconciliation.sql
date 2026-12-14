-- PLAT-0019 rollback of the reconciliation of eight imported orders (an OPERATOR script; run in one transaction: psql -1 -f ...). Each of the eight orders gets its previous H- reference back
-- (the legacy reference the reconciliation kept), its official number is returned to the owner's reservations, and its ledger entry is removed. IDEMPOTENT: an order that does not hold its official
-- number is skipped. It changes ONLY orders.order_ref / legacy_ref and the numbering bookkeeping; it refuses (changing nothing) when any financial figure or monthly report would change.
do $undo$
declare
  m record;
  o public.orders%rowtype;
  before_fin text;
  after_fin text;
  undone integer := 0;
begin
  if to_regprocedure('private.issue_order_ref()') is null then
    raise exception 'the flexible order numbering migration is not applied: nothing changed' using errcode = '55000';
  end if;
  select md5(coalesce(string_agg(row_to_json(x)::text, '|' order by x.id), '')) into before_fin
    from (select id, customer_id, status, total_minor, net_payable_minor, amount_paid_minor, balance_due_minor, created_at, completed_at from public.orders) x;
  for m in select * from (values
      ('c0b67c06-ae63-4266-a6b4-37ceeccc0176'::uuid, 'H-2610-00020', '261003'), ('55f4d835-1d56-4e0b-961c-fe93c2ca1b38', 'H-2610-00021', '261001'),
      ('f8f864a3-93b2-4609-8e15-55e65c6b50eb', 'H-2610-00022', '261004'), ('5e0d9b2a-4f16-4ee2-aa39-995e9f35bc7f', 'H-2610-00023', '261002'),
      ('60652938-5887-4715-ba3c-ec6822aa47de', 'H-2611-00024', '261005'), ('ed3edbaf-76a4-43a5-80e7-4cf09aec5eff', 'H-2611-00025', '261006'),
      ('261eb70b-4f28-4b06-bd28-8ea2a1b64109', 'H-2611-00026', '261007'), ('330d3d14-8730-42ba-957b-51ffbfbc6ace', 'H-2612-00027', '261009')
    ) v (id, previous_ref, official_ref)
  loop
    select * into o from public.orders where id = m.id for update;
    if not found or o.order_ref <> m.official_ref then
      continue;
    end if;
    if o.legacy_ref is distinct from m.previous_ref then
      raise exception 'order % does not hold the legacy reference % the reconciliation kept: nothing changed', m.id, m.previous_ref using errcode = '55000';
    end if;
    perform private.set_write_ctx(true);
    update public.orders set order_ref = m.previous_ref, legacy_ref = null where id = o.id;
    delete from private.order_ref_ledger where ref = m.official_ref and order_id = o.id;
    insert into private.order_ref_reservations (ref, reason, note) values (m.official_ref, 'owner_held', 'restored by the reconciliation rollback') on conflict (ref) do nothing;
    perform private.audit('order.reference_assigned', 'order', o.id::text, jsonb_build_object('from', m.official_ref, 'to', m.previous_ref, 'reconciliation_rollback', 'PLAT-0019'));
    perform private.set_write_ctx(false);
    undone := undone + 1;
  end loop;
  select md5(coalesce(string_agg(row_to_json(x)::text, '|' order by x.id), '')) into after_fin
    from (select id, customer_id, status, total_minor, net_payable_minor, amount_paid_minor, balance_due_minor, created_at, completed_at from public.orders) x;
  if before_fin is distinct from after_fin then
    raise exception 'a financial figure changed: the whole run is undone' using errcode = '55000';
  end if;
  raise notice 'reconciliation rollback done: % order(s) restored to their previous reference', undone;
end
$undo$;
