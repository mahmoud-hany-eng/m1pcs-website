-- PLAT-0030 ONE duplicate profile: its records move to the customer's original profile and the duplicate is archived (an OPERATOR script). NOT APPLIED to any hosted database. It names no real record.
-- Uses the existing merge (private.merge_customers): the orders are re-assigned, never copied or recreated, so order ids, numbers, dates, amounts, payments, receipts, packages, costs and history stay.
-- Run order, in ONE transaction, after a verified backup:
--   begin;
--   create temporary table transfer_input (original_id uuid not null, duplicate_id uuid not null, order_refs text[] not null) on commit drop;   -- exactly the orders the duplicate holds
--   insert into transfer_input values (...);
--   <this file>
--   commit;
-- All or nothing; a second run does nothing. It can be undone from the customer's page (Reverse merge).
do $fix$
declare
  t record;
  o public.customers%rowtype;
  d public.customers%rowtype;
begin
  if to_regclass('pg_temp.transfer_input') is null or (select count(*) from transfer_input) <> 1 then
    raise exception 'provide the temporary table transfer_input with one row first (see the top of this file)' using errcode = '55000';
  end if;
  select * into t from transfer_input;
  lock table public.customers in share row exclusive mode;
  select * into o from public.customers where id = t.original_id;
  select * into d from public.customers where id = t.duplicate_id;
  if d.merged_into = o.id then
    raise notice 'already transferred';
    return;
  end if;
  if o.id is null or d.id is null or o.id = d.id or o.merged_into is not null or d.merged_into is not null then
    raise exception 'the two profiles are not as described: check again' using errcode = '55000';
  end if;
  if regexp_replace(coalesce(o.phone, ''), '[^0-9]', '', 'g') = '' or right(regexp_replace(coalesce(o.phone, ''), '[^0-9]', '', 'g'), 8) <> right(regexp_replace(coalesce(d.phone, ''), '[^0-9]', '', 'g'), 8) then
    raise exception 'the two profiles do not share a phone number: check again' using errcode = '55000';
  end if;
  if exists (select 1 from public.customer_accounts where customer_id = d.id) then
    raise exception 'the duplicate has a website login: it needs a decision first' using errcode = '55000';
  end if;
  if (select coalesce(array_agg(x.order_ref order by x.order_ref), '{}') from public.orders x where x.customer_id = d.id) <> (select coalesce(array_agg(r order by r), '{}') from unnest(t.order_refs) r) then
    raise exception 'the duplicate holds other orders than listed: check again' using errcode = '55000';
  end if;
  perform private.merge_customers(o.id, d.id, null, null, 'owner_reconciliation', false, null);
end
$fix$;
