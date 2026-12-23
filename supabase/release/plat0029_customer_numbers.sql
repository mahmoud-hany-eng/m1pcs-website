-- PLAT-0029 customer-number correction (an OPERATOR script). NOT APPLIED to any hosted database. It holds NO mapping: the approved mapping is real business data and stays in a private file.
-- Run order, in ONE transaction, after supabase/release/plat0029_backup.sql:
--   begin;
--   create temporary table numbering_map (current_code text primary key, new_code text not null unique) on commit drop;
--   create temporary table numbering_expected (scope text primary key, last_value bigint not null) on commit drop;   -- the 'C' counters seen when the mapping was made
--   insert into numbering_map values (...);  insert into numbering_expected values ('26', ...);
--   <this file>
--   commit;
-- It changes customer codes only: the old code stays in customers.legacy_code (searchable); ids, links, orders, money, receipts, refunds, loyalty, tracking and past audit entries are untouched.
-- All or nothing. It REFUSES (changing nothing) when the live data no longer matches the mapping. Running it again after it succeeded does nothing.
do $fix$
declare
  m record;
begin
  if to_regclass('pg_temp.numbering_map') is null or to_regclass('pg_temp.numbering_expected') is null or not exists (select 1 from numbering_map) then
    raise exception 'provide the temporary tables numbering_map and numbering_expected first (see the top of this file)' using errcode = '55000';
  end if;
  lock table public.customers in share row exclusive mode;
  if not exists (select 1 from numbering_map x where not exists (select 1 from public.customers c where c.customer_code = x.new_code and c.legacy_code = x.current_code)) then
    raise notice 'the mapping is already applied';
    return;
  end if;
  if exists (select c.customer_code from public.customers c where c.customer_code !~ '^C[0-9]{2}[0-9]{5,}$' except select current_code from numbering_map)
     or exists (select 1 from numbering_map x where not exists (select 1 from public.customers c where c.customer_code = x.current_code)) then
    raise exception 'the old-format customers are not exactly the mapped ones: rebuild the mapping' using errcode = '55000';
  end if;
  if exists (select 1 from numbering_map x where x.new_code !~ '^C[0-9]{7,}$' or exists (select 1 from public.customers c where x.new_code in (c.customer_code, c.legacy_code))) then
    raise exception 'a proposed number is malformed or already used: rebuild the mapping' using errcode = '55000';
  end if;
  -- every 'C' counter must be what it was when the mapping was made (a missing counter is zero), and every new number must lie beyond it
  if exists (select 1
               from (select k.scope from private.reference_counters k where k.kind = 'C' union select substr(x.new_code, 2, 2) from numbering_map x union select e.scope from numbering_expected e) s
              where coalesce((select k.last_value from private.reference_counters k where k.kind = 'C' and k.scope = s.scope), 0) <> coalesce((select e.last_value from numbering_expected e where e.scope = s.scope), 0)) then
    raise exception 'a customer number counter has changed since the mapping was made: rebuild the mapping' using errcode = '55000';
  end if;
  if exists (select 1 from numbering_map x where substr(x.new_code, 4)::bigint <= coalesce((select e.last_value from numbering_expected e where e.scope = substr(x.new_code, 2, 2)), 0)) then
    raise exception 'a proposed number was already issued: rebuild the mapping' using errcode = '55000';
  end if;
  -- the year in each new number must still be the year of the earliest recorded purchase (else of the record itself)
  if exists (select 1 from numbering_map x join public.customers c on c.customer_code = x.current_code
              where substr(x.new_code, 2, 2) <> to_char(coalesce((select min((o.completed_at at time zone 'Asia/Qatar')::date) from public.orders o where o.customer_id = c.id and o.origin = 'historical_import'),
                                                                 (c.created_at at time zone 'Asia/Qatar')::date), 'YY')) then
    raise exception 'an earliest purchase date no longer matches the year of its proposed number: rebuild the mapping' using errcode = '55000';
  end if;
  perform set_config('m1.assign_reference', 'on', true);
  perform private.set_write_ctx(true);
  for m in select c.id, x.current_code, x.new_code from public.customers c join numbering_map x on x.current_code = c.customer_code order by x.new_code loop
    update public.customers set legacy_code = coalesce(legacy_code, m.current_code), customer_code = m.new_code where id = m.id;
    perform private.audit('customer.reference_assigned', 'customer', m.id::text, jsonb_build_object('from', m.current_code, 'to', m.new_code));
  end loop;
  insert into private.reference_counters as k (kind, scope, last_value)
  select 'C', substr(x.new_code, 2, 2), max(substr(x.new_code, 4)::bigint) from numbering_map x group by 2
  on conflict (kind, scope) do update set last_value = greatest(k.last_value, excluded.last_value);
  perform private.set_write_ctx(false);
  perform set_config('m1.assign_reference', '', true);
end
$fix$;
