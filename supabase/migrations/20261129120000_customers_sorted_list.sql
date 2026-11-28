-- PLAT-0007-a7, the Customers page: sorted and paged by the database.
--
-- What the owner asked for: a compact "Sort by" menu on the Customers page with seven choices, historical customers first by default, and a sort that works
-- across ALL matching customers, not across the rows that happen to be on screen. This migration adds the page's one query and the helper that orders names.
--
-- ADDITIVE ONLY. Two new functions; nothing existing is replaced, no table, column, index, constraint, trigger or policy is touched, and no data is read
-- for writing. admin.search_customers (which the order form's customer picker and the earlier website still call) is left exactly as it is.
--
-- The rules (docs/project-memory/architecture/CUSTOMERS_LIST.md):
--   * A customer is HISTORICAL when they have at least one imported historical order (orders.origin = 'historical_import'). That never changes: a later
--     website account, a later website order, a linked sign-in, none of it makes them a website customer again.
--   * "Customer since" is, for a historical customer, the completion date of their EARLIEST historical order (not the day it was imported), and for every other
--     customer the day their profile was created. customers.created_at is never changed or back-dated; the effective date is only worked out here.
--   * Total spent is the sum of the customers' FINAL NET order prices (orders.net_payable_minor: the price less discount and redeemed loyalty credit), historical
--     and website orders alike, cancelled orders excluded. What a customer PAID is not revenue and is never added. No orders means 0.
--   * Search first (the same rules as admin.search_customers), then sort ALL matches, then cut the page. Every sort ends in the customer's id, so two
--     requests for the same page always answer the same rows, and no customer can appear twice or be skipped between pages.
--   * Total spent reveals the size of orders, so, like the Orders page's profit sort, it needs the permission to read orders: without orders.read the sort is
--     refused and the key is absent from every row. No cost or profit is ever in this answer.

-- ---------------------------------------------------------------------------------------------------------------
-- 1. A name as it is sorted: folded so that English and Arabic names order the same way on every database.
-- ---------------------------------------------------------------------------------------------------------------
-- Plain ASCII capitals become lower case (done with translate, not lower(), so the result never depends on a database's locale). The Arabic alef forms
-- (U+0622, U+0623, U+0625, U+0671) become the bare alef U+0627, the alef maksura U+0649 becomes ya U+064A and the ta marbuta U+0629 becomes ha U+0647, so
-- "Ahmed" spelled with any alef sorts together; vowel marks (U+064B to U+065F, U+0670) and the stretching tatweel U+0640 are dropped; runs of spaces become one.
-- The caller compares the result with the "C" collation (code point order): that is the same everywhere, puts the Latin names first (A to Z, case does not
-- matter), then the Arabic names in alphabetical order, and never changes with the database's language settings.
create or replace function private.customer_name_key(p_name text)
returns text
language sql
immutable
set search_path = ''
as $$
  select btrim(
    regexp_replace(
      regexp_replace(
        translate(
          coalesce(p_name, ''),
          'ABCDEFGHIJKLMNOPQRSTUVWXYZ' || chr(1570) || chr(1571) || chr(1573) || chr(1649) || chr(1609) || chr(1577),
          'abcdefghijklmnopqrstuvwxyz' || chr(1575) || chr(1575) || chr(1575) || chr(1575) || chr(1610) || chr(1607)
        ),
        '[' || chr(1611) || '-' || chr(1631) || chr(1648) || chr(1600) || ']', '', 'g'
      ),
      '[[:space:]]+', ' ', 'g'
    )
  )
$$;
revoke all on function private.customer_name_key(text) from public;

-- ---------------------------------------------------------------------------------------------------------------
-- 2. The Customers page's query.
-- ---------------------------------------------------------------------------------------------------------------
-- p_sort: historical_first (the default) | oldest | newest | name_asc | name_desc | spent_desc | spent_asc
--   historical_first  historical customers, then the rest; each group oldest "customer since" first
--   oldest / newest   everyone in one list by "customer since"
--   name_asc / _desc  everyone in one list by name (see private.customer_name_key)
--   spent_desc / _asc everyone in one list by total spent (needs orders.read)
-- Equal values are ordered by customer since, then the day the profile was created, then the folded name, then the id.
create or replace function admin.list_customers_page(
  p_search text default null,
  p_sort text default 'historical_first',
  p_page integer default 1,
  p_page_size integer default 50
)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  q text := btrim(coalesce(p_search, ''));
  pattern text;
  digits text;
  sort_key text := coalesce(nullif(btrim(coalesce(p_sort, '')), ''), 'historical_first');
  size integer := least(greatest(coalesce(p_page_size, 50), 1), 100);
  page integer;
  pages integer;
  total bigint;
  spend boolean;
  rows jsonb;
begin
  perform private.require_permission('customers.read');
  if sort_key not in ('historical_first', 'oldest', 'newest', 'name_asc', 'name_desc', 'spent_desc', 'spent_asc') then
    raise exception 'sort must be historical_first, oldest, newest, name_asc, name_desc, spent_desc or spent_asc' using errcode = '22023';
  end if;
  -- Order prices are private to the people who may read orders. Sorting by total spent would reveal their size, so it needs the same permission as seeing them.
  spend := private.has_permission('orders.read');
  if sort_key in ('spent_desc', 'spent_asc') then
    perform private.require_permission('orders.read');
  end if;
  pattern := '%' || replace(replace(replace(q, '\', '\\'), '%', '\%'), '_', '\_') || '%';
  digits := regexp_replace(q, '[^0-9]', '', 'g');

  -- The search: exactly admin.search_customers' rules (name, code, email, a phone number by its digits, an order reference). It only finds.
  select count(*) into total
  from public.customers c
  where q = ''
     or c.full_name ilike pattern
     or c.customer_code ilike pattern
     or coalesce(c.email, '') ilike pattern
     or (char_length(digits) >= 3 and regexp_replace(coalesce(c.phone, ''), '[^0-9]', '', 'g') like '%' || digits || '%')
     or exists (select 1 from public.orders o where o.customer_id = c.id and o.order_ref ilike pattern);

  pages := greatest(1, ceil(total::numeric / size)::integer);
  page := least(greatest(coalesce(p_page, 1), 1), pages);

  with m as (
    select c.id, c.customer_code, c.full_name, c.phone, c.email, c.source, c.created_at
    from public.customers c
    where q = ''
       or c.full_name ilike pattern
       or c.customer_code ilike pattern
       or coalesce(c.email, '') ilike pattern
       or (char_length(digits) >= 3 and regexp_replace(coalesce(c.phone, ''), '[^0-9]', '', 'g') like '%' || digits || '%')
       or exists (select 1 from public.orders o where o.customer_id = c.id and o.order_ref ilike pattern)
  ),
  f as (
    select m.*,
           coalesce(a.order_count, 0) as order_count,
           coalesce(a.spent, 0)::bigint as spent,
           coalesce(a.hist_orders, 0) > 0 as is_historical,
           -- the effective "customer since": the earliest historical completion for a historical customer, the profile's creation for everyone else
           case when coalesce(a.hist_orders, 0) > 0 then a.hist_since else m.created_at end as since,
           (select count(*) from public.customer_accounts ca where ca.customer_id = m.id) as linked_accounts,
           private.customer_name_key(m.full_name) collate "C" as name_key
    from m
    left join (
      select o.customer_id,
             count(*) as order_count,
             sum(o.net_payable_minor) filter (where o.status <> 'cancelled') as spent,
             count(*) filter (where o.origin = 'historical_import') as hist_orders,
             min(o.completed_at) filter (where o.origin = 'historical_import') as hist_since
      from public.orders o
      where o.customer_id in (select id from m)
      group by o.customer_id
    ) a on a.customer_id = m.id
  ),
  ranked as (
    select f.*,
           row_number() over (
             order by
               case when sort_key = 'historical_first' then (case when f.is_historical then 0 else 1 end) end asc,
               case when sort_key = 'spent_desc' then f.spent end desc,
               case when sort_key = 'spent_asc' then f.spent end asc,
               case when sort_key = 'name_asc' then f.name_key end asc,
               case when sort_key = 'name_desc' then f.name_key end desc,
               case when sort_key = 'newest' then f.since end desc,
               f.since asc, f.created_at asc, f.name_key asc, f.id asc) as rn
    from f
  )
  select coalesce(jsonb_agg(
           jsonb_build_object(
             'id', x.id, 'customer_code', x.customer_code, 'full_name', x.full_name, 'phone', x.phone, 'email', x.email, 'source', x.source,
             'created_at', x.created_at, 'customer_since', x.since, 'is_historical', x.is_historical,
             'order_count', x.order_count, 'linked_accounts', x.linked_accounts)
           || case when spend then jsonb_build_object('total_spent_minor', x.spent) else '{}'::jsonb end
           order by x.rn), '[]'::jsonb)
    into rows
  from ranked x
  where x.rn > (page - 1) * size and x.rn <= page::bigint * size;

  return jsonb_build_object(
    'total', total, 'page', page, 'pages', pages, 'page_size', size,
    'first', case when total = 0 then 0 else (page - 1) * size + 1 end,
    'last', case when total = 0 then 0 else least(page::bigint * size, total) end,
    'sort', sort_key, 'search', q, 'can_see_spend', spend,
    'rows', rows);
end;
$$;
revoke all on function admin.list_customers_page(text, text, integer, integer) from public, anon, service_role;
grant execute on function admin.list_customers_page(text, text, integer, integer) to authenticated, m1_staff_gateway;

-- ---------------------------------------------------------------------------------------------------------------
-- 3. Self-checks: a mistake here fails the migration (one transaction), so nothing is left half-applied.
-- ---------------------------------------------------------------------------------------------------------------
do $$
declare
  p oid := 'admin.list_customers_page(text, text, integer, integer)'::regprocedure;
begin
  if has_function_privilege('anon', p, 'execute') or has_function_privilege('service_role', p, 'execute')
     or not has_function_privilege('m1_staff_gateway', p, 'execute') or not has_function_privilege('authenticated', p, 'execute') then
    raise exception 'admin.list_customers_page has the wrong privileges';
  end if;
  if not (select prosecdef from pg_proc where oid = p)
     or not exists (select 1 from pg_proc x, unnest(coalesce(x.proconfig, '{}'::text[])) cfg where x.oid = p and cfg like 'search_path=%') then
    raise exception 'admin.list_customers_page must be security definer with a pinned search path';
  end if;
  if has_function_privilege('anon', 'private.customer_name_key(text)'::regprocedure, 'execute')
     or has_function_privilege('authenticated', 'private.customer_name_key(text)'::regprocedure, 'execute')
     or has_function_privilege('service_role', 'private.customer_name_key(text)'::regprocedure, 'execute') then
    raise exception 'private.customer_name_key must not be callable by an API role';
  end if;
  -- the folding: Latin case, the alef forms and the vowel marks (written with chr(), so no file encoding can change them)
  if private.customer_name_key('  Ahmed   ALI ') <> 'ahmed ali'
     or private.customer_name_key(chr(1571) || chr(1581) || chr(1605) || chr(1583)) <> private.customer_name_key(chr(1575) || chr(1581) || chr(1605) || chr(1583))
     or private.customer_name_key(chr(1605) || chr(1615) || chr(1581) || chr(1614) || chr(1605) || chr(1618) || chr(1583)) <> private.customer_name_key(chr(1605) || chr(1581) || chr(1605) || chr(1583)) then
    raise exception 'private.customer_name_key does not fold names as designed';
  end if;
  if exists (select 1 from private.security_audit()) then
    raise exception 'security audit failed after the customers list migration: %', (select string_agg(check_name || ' ' || detail, '; ') from private.security_audit());
  end if;
end;
$$;
