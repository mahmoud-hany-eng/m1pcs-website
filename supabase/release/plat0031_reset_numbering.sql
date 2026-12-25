-- PLAT-0031 ONE-TIME reset of the 2026 customer sequence (an OPERATOR script, ONE transaction, after a verified backup and the PLAT-0031 migration). It holds NO record: the ids are private.
--   begin;
--   create temporary table reset_input (scope text, expected_last bigint, new_last bigint, test_customer uuid, test_user uuid, archived uuid[]) on commit drop;
--   insert into reset_input values ('26', ..., ..., '<test profile>', '<its login>', '{<archived profiles holding a number above new_last>}');
--   <this file>
--   commit;
-- It removes ONE test profile (the website LOGIN is kept), moves each listed archived (merged) profile's number out of the sequence as 'RETIRED-<number>', and sets the counter to new_last, so the
-- next customers get new_last + 1, + 2 and so on. Old numbers stay in private.customer_code_history, so a search for one says who held it. All or nothing; it REFUSES when anything differs.
do $reset$
declare
  i record;
  t record;
  r record;
  n bigint;
begin
  if to_regclass('pg_temp.reset_input') is null or (select count(*) from reset_input) <> 1 then
    raise exception 'provide the temporary table reset_input first (see the top of this file)' using errcode = '55000';
  end if;
  select * into i from reset_input;
  -- the same order as customer creation (customers, then the counter), so a sign-up or a staff create simply waits
  lock table public.customers in share row exclusive mode;
  select last_value into n from private.reference_counters where kind = 'C' and scope = i.scope for update;
  if n = i.new_last and not exists (select 1 from public.customers where id = i.test_customer) then
    raise notice 'the reset is already applied';
    return;
  end if;
  if n is distinct from i.expected_last then
    raise exception 'the counter has changed since the check was made: look again' using errcode = '55000';
  end if;
  select * into t from public.customers where id = i.test_customer;
  if not found or t.merged_into is not null then
    raise exception 'the test profile is gone or was merged' using errcode = '55000';
  end if;
  if exists (select 1 from public.orders where customer_id = t.id) or exists (select 1 from public.loyalty_ledger where customer_id = t.id)
     or exists (select 1 from public.quotations where customer_id = t.id) or exists (select 1 from public.order_refunds where customer_id = t.id)
     or exists (select 1 from private.customer_notes where customer_id = t.id) or exists (select 1 from private.customer_claim_codes where customer_id = t.id)
     or exists (select 1 from private.historical_customers where customer_id = t.id) or exists (select 1 from public.customers where merged_into = t.id)
     or exists (select 1 from private.customer_merges m where m.primary_customer_id = t.id or m.source_customer_id = t.id) then
    raise exception 'the test profile has business records: it is not removed' using errcode = '55000';
  end if;
  if exists (select 1 from public.customer_accounts where customer_id = t.id and user_id is distinct from i.test_user) then
    raise exception 'the test profile is linked to another login: check before removing it' using errcode = '55000';
  end if;
  if exists (select 1 from unnest(i.archived) a(id) where not exists (select 1 from public.customers c where c.id = a.id and c.merged_into is not null)
                or exists (select 1 from public.orders o where o.customer_id = a.id) or exists (select 1 from public.customer_accounts ca where ca.customer_id = a.id)) then
    raise exception 'a listed archived profile is not an empty merged record' using errcode = '55000';
  end if;
  -- after the two removals, no record may hold a number of this year above new_last
  if exists (select 1 from public.customers c, lateral (values (c.customer_code), (c.legacy_code)) v(code)
              where v.code ~ ('^C' || i.scope || '[0-9]{5,}$') and substr(v.code, 4)::bigint > i.new_last and c.id <> t.id and c.id <> all (i.archived)) then
    raise exception 'another record holds a number that would be issued again: the reset is not safe' using errcode = '55000';
  end if;

  perform private.set_write_ctx(true);
  for r in select c.id, c.customer_code from public.customers c where c.id = any (i.archived) and c.customer_code ~ ('^C' || i.scope) and substr(c.customer_code, 4)::bigint > i.new_last loop
    insert into private.customer_code_history (code, customer_id, reason) values (r.customer_code, r.id, 'resequenced');
    perform set_config('m1.assign_reference', 'on', true);
    update public.customers set customer_code = 'RETIRED-' || r.customer_code where id = r.id;
    perform set_config('m1.assign_reference', '', true);
    perform private.audit('customer.reference_retired', 'customer', r.id::text, jsonb_build_object('from', r.customer_code));
    perform private.set_write_ctx(true);
  end loop;
  delete from public.customer_accounts where customer_id = t.id;
  insert into private.customer_code_history (code, customer_id, reason) values (t.customer_code, t.id, 'deleted');
  delete from public.customers where id = t.id;
  alter table private.reference_counters disable trigger reference_counters_guard;
  update private.reference_counters set last_value = i.new_last where kind = 'C' and scope = i.scope;
  alter table private.reference_counters enable trigger reference_counters_guard;
  perform private.audit('customer.numbering_reset', 'customer', t.id::text, jsonb_build_object('scope', i.scope, 'from', i.expected_last, 'to', i.new_last, 'removed_code', t.customer_code));
  perform private.set_write_ctx(false);
end
$reset$;
