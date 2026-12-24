-- PLAT-0030 ONE-TIME chronological resequencing of customer numbers (an OPERATOR script). NOT APPLIED to any hosted database. It holds NO mapping: the approved mapping is private.
-- Run order, in ONE transaction, after a verified backup and the PLAT-0030 migration:
--   begin;
--   create temporary table resequence_map (customer_id uuid primary key, current_code text not null, new_code text not null unique) on commit drop;   -- EVERY profile that is not merged
--   create temporary table resequence_expected (scope text primary key, last_value bigint not null) on commit drop;                                    -- the 'C' counters seen when the mapping was made
--   create temporary table resequence_deleted (code text primary key) on commit drop;                                                                  -- numbers once held by deleted records
--   insert into ...;
--   <this file>
--   commit;
-- Changes customer codes only; ids, links, orders, money, receipts, loyalty, tracking and past audit entries are untouched; legacy_code is left as it is. Counters are never lowered, so every number
-- that was ever issued above the new range stays retired. All or nothing; it REFUSES when customers, codes or counters differ from the mapping. A second run does nothing.
do $fix$
declare
  r record;
begin
  if to_regclass('pg_temp.resequence_map') is null or to_regclass('pg_temp.resequence_expected') is null or to_regclass('pg_temp.resequence_deleted') is null or not exists (select 1 from resequence_map) then
    raise exception 'provide the temporary tables resequence_map, resequence_expected and resequence_deleted first (see the top of this file)' using errcode = '55000';
  end if;
  lock table public.customers in share row exclusive mode;
  if not exists (select 1 from resequence_map m where not exists (select 1 from public.customers c where c.id = m.customer_id and c.customer_code = m.new_code)) then
    raise notice 'the mapping is already applied';
    return;
  end if;
  if exists (select 1 from public.customers c where c.merged_into is null and c.id not in (select customer_id from resequence_map)) then
    raise exception 'a customer exists that the mapping does not cover: rebuild the mapping' using errcode = '55000';
  end if;
  -- an archived (merged) profile may be listed, to move its number out of the way of the live sequence
  if exists (select 1 from resequence_map m where not exists (select 1 from public.customers c where c.id = m.customer_id and c.customer_code = m.current_code)) then
    raise exception 'a mapped customer is gone or has another number: rebuild the mapping' using errcode = '55000';
  end if;
  if exists (select 1 from resequence_map m where m.new_code !~ '^C[0-9]{7,}$' or exists (select 1 from public.customers c where c.id not in (select customer_id from resequence_map) and m.new_code in (c.customer_code, c.legacy_code))
                  or exists (select 1 from public.customers c where c.id <> m.customer_id and c.legacy_code = m.new_code)) then
    raise exception 'a proposed number is malformed or belongs to a record outside the mapping: rebuild the mapping' using errcode = '55000';
  end if;
  if exists (select 1 from (select scope from private.reference_counters where kind = 'C' union select scope from resequence_expected) s
              where coalesce((select k.last_value from private.reference_counters k where k.kind = 'C' and k.scope = s.scope), 0) <> coalesce((select e.last_value from resequence_expected e where e.scope = s.scope), 0)) then
    raise exception 'a customer number counter has changed since the mapping was made: rebuild the mapping' using errcode = '55000';
  end if;
  if exists (select 1 from resequence_map m where substr(m.new_code, 4)::bigint > coalesce((select e.last_value from resequence_expected e where e.scope = substr(m.new_code, 2, 2)), 0)) then
    raise exception 'a proposed number is above the issued range: rebuild the mapping' using errcode = '55000';
  end if;
  perform set_config('m1.assign_reference', 'on', true);
  perform private.set_write_ctx(true);
  insert into private.customer_code_history (code, customer_id, reason) select m.current_code, m.customer_id, 'resequenced' from resequence_map m where m.current_code <> m.new_code;
  insert into private.customer_code_history (code, customer_id, reason) select d.code, null, 'deleted' from resequence_deleted d;
  -- two steps, because numbers move between records and each must stay unique at every moment
  update public.customers c set customer_code = 'RESEQ-' || c.id::text from resequence_map m where c.id = m.customer_id and m.current_code <> m.new_code;
  for r in select * from resequence_map m where m.current_code <> m.new_code order by m.new_code loop
    perform private.set_write_ctx(true);
    update public.customers set customer_code = r.new_code where id = r.customer_id;
    perform private.audit('customer.reference_resequenced', 'customer', r.customer_id::text, jsonb_build_object('from', r.current_code, 'to', r.new_code));
  end loop;
  perform private.set_write_ctx(false);
  perform set_config('m1.assign_reference', '', true);
end
$fix$;
