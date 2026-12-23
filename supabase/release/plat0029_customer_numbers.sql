-- PLAT-0029 numbering correction (an OPERATOR script). NOT APPLIED. Run only after the owner approves this exact mapping, after supabase/release/plat0029_backup.sql.
-- Gives the 20 old-format customer codes (C-2612-000NN) their official C + year of earliest purchase + 5-digit numbers, in date order. The old code stays in customers.legacy_code
-- (still searchable). Nothing else changes: record ids, links, orders, money, receipts, loyalty, tracking, refunds and past audit entries are untouched. Orders and refunds keep their numbers.
-- All or nothing, and it REFUSES (changing nothing) when the live data no longer matches the report: a different set of old codes, a counter that moved, or a number already used.
-- Running it again after it succeeded does nothing.
do $fix$
declare
  m record;
  today_counter bigint;
begin
  lock table public.customers in share row exclusive mode;
  create temporary table plat0029_map (current_code text primary key, new_code text not null unique) on commit drop;
  insert into plat0029_map values
      ('C-2612-00060', 'C2400001'),
      ('C-2612-00059', 'C2500001'),
      ('C-2612-00051', 'C2500002'),
      ('C-2612-00058', 'C2500003'),
      ('C-2612-00057', 'C2500004'),
      ('C-2612-00055', 'C2600014'),
      ('C-2612-00056', 'C2600015'),
      ('C-2612-00054', 'C2600016'),
      ('C-2612-00053', 'C2600017'),
      ('C-2612-00050', 'C2600018'),
      ('C-2612-00045', 'C2600019'),
      ('C-2612-00052', 'C2600020'),
      ('C-2612-00048', 'C2600021'),
      ('C-2612-00049', 'C2600022'),
      ('C-2612-00047', 'C2600023'),
      ('C-2612-00044', 'C2600024'),
      ('C-2612-00046', 'C2600025'),
      ('C-2612-00042', 'C2600026'),
      ('C-2612-00041', 'C2600027'),
      ('C-2612-00043', 'C2600028');
  if (select count(*) from public.customers c join plat0029_map x on c.customer_code = x.new_code and c.legacy_code = x.current_code) = (select count(*) from plat0029_map) then
    raise notice 'the mapping is already applied';
    return;
  end if;
  if exists (select c.customer_code from public.customers c where c.customer_code !~ '^C[0-9]{2}[0-9]{5,}$' except select current_code from plat0029_map)
     or (select count(*) from public.customers c join plat0029_map x on x.current_code = c.customer_code) <> (select count(*) from plat0029_map) then
    raise exception 'the old-format customers are not exactly the reported ones: rebuild the mapping' using errcode = '55000';
  end if;
  if exists (select 1 from public.customers c join plat0029_map x on x.new_code in (c.customer_code, c.legacy_code)) then
    raise exception 'a proposed number is already used' using errcode = '55000';
  end if;
  today_counter := coalesce((select k.last_value from private.reference_counters k where k.kind = 'C' and k.scope = '26'), 0);
  if today_counter <> 13 then
    raise exception 'the 2026 customer counter is % (the report assumed 13): rebuild the mapping', today_counter using errcode = '55000';
  end if;
  if exists (select 1 from private.reference_counters k where k.kind = 'C' and k.scope in ('24', '25') and k.last_value <> 0) then
    raise exception 'a 2024 or 2025 customer number was already issued: rebuild the mapping' using errcode = '55000';
  end if;
  perform set_config('m1.assign_reference', 'on', true);
  perform private.set_write_ctx(true);
  for m in select c.id, x.current_code, x.new_code from public.customers c join plat0029_map x on x.current_code = c.customer_code order by x.new_code loop
    update public.customers set legacy_code = coalesce(legacy_code, m.current_code), customer_code = m.new_code where id = m.id;
    perform private.audit('customer.reference_assigned', 'customer', m.id::text, jsonb_build_object('from', m.current_code, 'to', m.new_code));
  end loop;
  insert into private.reference_counters as k (kind, scope, last_value)
  select 'C', substr(x.new_code, 2, 2), max(substr(x.new_code, 4)::bigint) from plat0029_map x group by 2
  on conflict (kind, scope) do update set last_value = greatest(k.last_value, excluded.last_value);
  perform private.set_write_ctx(false);
  perform set_config('m1.assign_reference', '', true);
end
$fix$;
