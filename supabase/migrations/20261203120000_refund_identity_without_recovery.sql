-- Refund duplicate detection no longer depends on the recovered cost.
-- A refund's identity is who, when, how much and the reference (rf1), numbered by occurrence. Adding or changing a recovered cost on a refund that was
-- already imported therefore never creates a second refund: the row is skipped as already imported and, when the file's recovery differs from the recorded one
-- (or the refund has no reference, so the match is ambiguous), a warning tells the owner. Legitimate separate refunds stay separate (occurrence numbering).
-- Only three functions are replaced; no table, column, constraint or data changes. Hosted refund rows of the earlier rf2 identity: none exist.
create or replace function private.hist_signatures(p_rows jsonb)
returns table (rn integer, kind text, occ integer, fingerprint text, sig text)
language sql
immutable
set search_path = ''
as $$
  with src as (
    select (e ->> 'row_number')::integer as rn, e ->> 'kind' as kind, coalesce(e ->> 'name_key', '') as name_key, coalesce(e ->> 'phone_key', '') as phone_key,
           e ->> 'happened_on' as happened_on, e ->> 'revenue_minor' as revenue, e ->> 'cost_minor' as cost,
           e ->> 'refund_minor' as refund, coalesce(nullif(btrim(e ->> 'refund_reference'), ''), '-') as refund_ref, e ->> 'recovery_minor' as recovery
    from jsonb_array_elements(p_rows) e
  ), base as (
    select s.*,
           case when s.kind = 'purchase' then concat_ws('|', 'v1', s.name_key, s.phone_key, s.happened_on, s.revenue, coalesce(s.cost, '-'))
                when s.kind = 'refund' then concat_ws('|', 'rf1', s.name_key, s.phone_key, s.happened_on, s.refund, s.refund_ref)
                when s.kind = 'ad_expense' then concat_ws('|', 'ad', s.happened_on, coalesce(s.cost, '-'))
                else concat_ws('|', 'x', s.kind, s.name_key, coalesce(s.happened_on, ''), coalesce(s.revenue, ''), coalesce(s.cost, '')) end as base
    from src s
  ), numbered as (
    select b.*, (row_number() over (partition by b.base order by b.rn))::integer as occ from base b
  )
  select n.rn, n.kind, n.occ,
         case when n.kind in ('purchase', 'refund') then encode(sha256(convert_to(n.base || '|' || n.occ::text, 'UTF8')), 'hex') end,
         n.base || '|' || n.occ::text
  from numbered n
$$;
create or replace function private.hist_flags(p_batch uuid)
returns table (flag_key text, kind text, severity text, row_id uuid, group_id uuid, other_group_id uuid, existing_customer_id uuid, message text, resolved boolean, resolution text)
language sql
stable
security definer
set search_path = ''
as $$
  with g as (
    -- the customers (groups that have not been merged into another) that have at least one purchase to import
    select eg.* from private.historical_import_groups eg
    where eg.batch_id = p_batch and eg.merged_into is null
      and exists (select 1 from private.historical_import_rows r join private.historical_import_groups rg on rg.id = r.group_id
                  where r.batch_id = p_batch and r.kind = 'purchase' and r.decision = 'import' and r.status <> 'skipped' and coalesce(rg.merged_into, rg.id) = eg.id)
  ), res as (
    select x.flag_key, x.resolution from private.historical_import_resolutions x where x.batch_id = p_batch
  ), rp as materialized (
    select * from private.hist_refund_plan(p_batch)
  ), rc as materialized (
    select c.rrow, count(*)::integer as n from private.hist_refund_candidates(p_batch) c group by c.rrow
  ), oc as materialized (
    -- every order a row of this import could be a second copy of: any order that is not cancelled (a website order, or one imported earlier), with the facts
    -- the comparison needs worked out once per order. A historical order is dated by its completion day only (its created_at is the day it was imported);
    -- a website order spans the days from when it was placed to when it was completed.
    select o.id as order_id, o.order_ref, o.origin, c.customer_code, o.net_payable_minor as net_minor,
           coalesce(private.hist_phone_key(c.phone), '') as phone_key,
           private.hist_name_fold(c.full_name) as name_fold,
           ir.phone_key as src_phone_key,
           ir.name_key as src_name_key,
           ho.cost_minor as src_cost_minor,
           (case when o.origin = 'historical_import' then (o.completed_at at time zone 'Asia/Qatar')::date else (o.created_at at time zone 'Asia/Qatar')::date end) as day_a,
           ((coalesce(o.completed_at, o.created_at)) at time zone 'Asia/Qatar')::date as day_b
    from public.orders o
    join public.customers c on c.id = o.customer_id
    left join private.historical_orders ho on ho.order_id = o.id
    left join private.historical_import_rows ir on ir.id = ho.row_id
    where o.status <> 'cancelled'
  ), m as (
    -- The same purchase uploaded again with one value corrected has a NEW fingerprint (the fingerprint includes the values), and a purchase that was
    -- already agreed on the website may be written down with another phone, another spelling or another date. So a purchase is compared with every order on
    -- five signals, each independent of the others: the phone, the name, the amount actually paid, the date (within three days of the order's own days) and
    -- the direct cost (only for an order that was imported, the only kind that has a cost from a file).
    select r.id as row_id, x.order_id, x.order_ref, x.origin, x.customer_code, s.s_phone, s.s_name, s.s_amount, s.s_date, s.s_cost
    from private.historical_import_rows r
    join oc x on true
    cross join lateral (
      select
        -- every signal is a plain true or false, never null (a missing value must count as "does not match", not wipe out the whole sum)
        coalesce(r.phone_key <> '' and (x.phone_key = r.phone_key or coalesce(x.src_phone_key = r.phone_key, false)), false) as s_phone,
        coalesce((x.name_fold <> '' and x.name_fold = private.hist_name_fold(r.customer_name)) or coalesce(x.src_name_key = r.name_key, false), false) as s_name,
        coalesce(x.net_minor = r.revenue_minor, false) as s_amount,
        coalesce(r.happened_on between (least(x.day_a, x.day_b) - 3) and (greatest(x.day_a, x.day_b) + 3), false) as s_date,
        coalesce(x.src_cost_minor is not null and r.cost_minor is not null and x.src_cost_minor = r.cost_minor, false) as s_cost,
        coalesce(r.happened_on in (x.day_a, x.day_b), false) as s_day
    ) s
    where r.batch_id = p_batch and r.kind = 'purchase' and r.decision = 'import' and r.status = 'staged'
      and (
        -- somebody it could be (the same phone or the same name) and at least three of the five signals agree: one corrected value, or two, still leaves three
        ((s.s_phone or s.s_name) and (s.s_phone::int + s.s_name::int + s.s_amount::int + s.s_date::int + s.s_cost::int) >= 3)
        -- nobody it could be, but the amount, the day and the direct cost are all the same: a customer whose name AND phone were both corrected looks exactly like this
        or (s.s_amount and s.s_day and s.s_cost)
      )
  )
  -- a row that cannot be imported as it is: correct it or skip it
  select 'row_invalid:' || r.id::text, 'row_invalid'::text, 'error'::text, r.id, null::uuid, null::uuid, null::uuid,
         coalesce((select i ->> 'message' from jsonb_array_elements(r.issues) i where i ->> 'severity' = 'error' limit 1), 'This row cannot be imported as it is.'),
         false, null::text
  from private.historical_import_rows r where r.batch_id = p_batch and r.kind = 'invalid' and r.decision = 'import'
  union all
  -- the same purchase was imported before (any batch): skipped automatically, never imported or rewarded twice
  select 'already_imported:' || r.id::text, 'already_imported', 'info', r.id, null, null, null,
         'This purchase was already imported earlier and is skipped; it will not be imported or rewarded again.', true, null
  from private.historical_import_rows r where r.batch_id = p_batch and r.kind = 'purchase' and r.decision = 'skip' and r.skip_reason like 'already imported%'
  union all
  -- a purchase that may be a second copy of an order that already exists (imported earlier, or agreed on the website): the owner decides, per order it resembles.
  -- Skipping it is "it is the same purchase"; "import anyway" is "it is a different one". The decision is asked again at the moment of confirming, so an
  -- order that appeared after the review (another import, a website order) is a new question, never an answer already given.
  select 'possible_duplicate:' || m.row_id::text || ':' || m.order_id::text, 'possible_duplicate', 'error', m.row_id, null, null, null,
         'This purchase looks like ' || case when m.origin = 'historical_import' then 'one that was already imported' else 'an order that is already on the website' end
         || ' (' || m.order_ref || ', customer ' || m.customer_code || '): '
         || case when m.s_phone or m.s_name
                 then concat_ws(', ', case when m.s_phone then 'the same phone number' end, case when m.s_name then 'the same name' end,
                                case when m.s_amount then 'the same amount' end, case when m.s_date then 'a date within three days' end,
                                case when m.s_cost then 'the same direct cost' end)
                 else 'no customer detail matches, but the amount, the day and the direct cost are all the same' end
         || '. If it is the same purchase, skip it: importing it again would count it, and reward it, a second time (to correct an order that exists, use its cost editor or a loyalty adjustment). If it is a different purchase, confirm that.',
         rs.resolution is not null, rs.resolution
  from m
  left join res rs on rs.flag_key = 'possible_duplicate:' || m.row_id::text || ':' || m.order_id::text
  union all
  -- identical rows inside one file: two purchases (a customer can buy two of the same thing on one day), never merged and never dropped, but worth a look
  select 'identical_rows:' || md5(concat_ws('|', r.name_key, r.phone_key, r.happened_on::text, r.revenue_minor::text, coalesce(r.cost_minor::text, '-'))),
         'identical_rows', 'warning', (array_agg(r.id order by r.row_number))[1], null, null, null,
         count(*)::text || ' rows of the file are identical (the same customer, date, revenue and cost). They are imported as ' || count(*)::text
         || ' separate purchases, each with its own points. If one of them is a copy made by mistake, skip it.',
         true, null
  from private.historical_import_rows r
  where r.batch_id = p_batch and r.kind = 'purchase' and r.decision = 'import' and r.status = 'staged'
  group by r.name_key, r.phone_key, r.happened_on, r.revenue_minor, r.cost_minor
  having count(*) > 1
  union all
  -- different names, one phone number: one person spelled two ways, or two people sharing a phone?
  select 'shared_phone:' || a.phone_key, 'shared_phone', 'error', null, (array_agg(a.id order by a.group_no))[1], (array_agg(b.id order by b.group_no))[1], null,
         'Different names share one phone number. They may be one person written two ways, or different people (a family, a shared phone). A phone number alone is not proof of who someone is. Merge them or keep them separate.',
         rs.resolution is not null, rs.resolution
  from g a join g b on a.phone_key <> '' and a.phone_key = b.phone_key and a.name_key <> b.name_key and a.group_no < b.group_no
  left join res rs on rs.flag_key = 'shared_phone:' || a.phone_key
  group by a.phone_key, rs.resolution
  union all
  -- one name, several phone numbers (or with and without one)
  select 'same_name:' || a.name_key, 'same_name_other_phone', 'error', null, (array_agg(a.id order by a.group_no))[1], (array_agg(b.id order by b.group_no))[1], null,
         'The same name appears with different phone numbers (or with and without one). They may be one customer with two numbers, or two people. Merge them or keep them separate.',
         rs.resolution is not null, rs.resolution
  from g a join g b on a.name_key = b.name_key and a.group_no < b.group_no and a.phone_key <> b.phone_key
  left join res rs on rs.flag_key = 'same_name:' || a.name_key
  group by a.name_key, rs.resolution
  union all
  select 'missing_phone:' || a.id::text, 'missing_phone', 'warning', null, a.id, null, null,
         'There is no phone number for this customer, so they cannot be matched with another record; a separate profile is created.', true, null
  from g a where a.phone_key = ''
  union all
  -- a customer already exists with the same phone number. Never linked automatically: the owner chooses a NEW profile or that EXISTING one.
  select 'existing_customer:' || a.id::text || ':' || c.id::text, case when hc.customer_id is not null then 'previous_import' else 'existing_customer' end,
         case when a.customer_choice is not null or (hc.customer_id is not null and not exists (select 1 from public.customer_accounts ca where ca.customer_id = c.id)) then 'info' else 'error' end,
         null, a.id, null, c.id,
         case when hc.customer_id is not null then 'This customer was created by an earlier import (' || c.customer_code || ').'
              else 'A customer with the same phone number already exists (' || c.customer_code || '). Knowing a phone number is not proof of ownership: create a NEW profile, or explicitly attach these orders to that EXISTING customer.' end,
         a.customer_choice is not null or (hc.customer_id is not null and not exists (select 1 from public.customer_accounts ca where ca.customer_id = c.id)),
         a.customer_choice
  from g a
  join public.customers c on a.phone_key <> '' and private.hist_phone_key(c.phone) = a.phone_key
  left join private.historical_customers hc on hc.customer_id = c.id and hc.name_key = a.name_key and hc.phone_key = a.phone_key
  union all
  -- the same refund was imported before (any batch): skipped automatically, never recorded twice
  select 'already_imported:' || r.id::text, 'already_imported', 'info', r.id, null, null, null,
         'This refund was already imported earlier and is skipped; it will not be recorded again.', true, null
  from private.historical_import_rows r where r.batch_id = p_batch and r.kind = 'refund' and r.decision = 'skip' and r.skip_reason like 'already imported%'
  union all
  -- the file states a recovered cost that differs from what is recorded on the refund that was imported earlier: nothing is changed, the owner is told
  select 'already_imported_recovery:' || r.id::text, 'already_imported', 'warning', r.id, null, null, null,
         'This refund was already imported earlier and is skipped; it is not recorded again. The file states a recovered cost of ' || private.qar_text(r.refund_recovery_file_minor)
         || ' but the recorded recovery is ' || coalesce(private.qar_text(c.amount_minor), 'not stated') || '. Nothing is changed here; use "Record recovery" on that refund if the file is right.', true, null
  from private.historical_import_rows r
  join private.refund_import_provenance h on h.source_fingerprint = r.fingerprint
  left join private.refund_cost_recoveries c on c.refund_id = h.refund_id
  where r.batch_id = p_batch and r.kind = 'refund' and r.decision = 'skip' and r.skip_reason like 'already imported%'
    and r.refund_recovery_file_minor is not null and c.amount_minor is distinct from r.refund_recovery_file_minor
  union all
  -- ambiguous: no reference, so the match rests on customer, date and amount alone
  select 'already_imported_noref:' || r.id::text, 'already_imported', 'warning', r.id, null, null, null,
         'This refund has no reference. It matches an earlier import by customer, date and amount and is skipped. If it is a separate refund of the same amount on the same day, give it a reference in the file and upload again.', true, null
  from private.historical_import_rows r
  where r.batch_id = p_batch and r.kind = 'refund' and r.decision = 'skip' and r.skip_reason like 'already imported%'
    and coalesce(nullif(btrim(r.refund_reference), ''), '-') = '-'
  union all
  -- where a refund belongs: the owner chooses. Two or more possible sales and no decision blocks; a refund that cannot be recorded where it is linked blocks.
  select 'refund_link:' || r.id::text, 'refund_link',
         case when pl.problem is not null or (pl.target = 'none' and coalesce(rc.n, 0) >= 2 and rs.resolution is null) then 'error'
              when pl.target = 'none' and coalesce(rc.n, 0) = 1 and rs.resolution is null then 'warning' else 'info' end,
         r.id, null, null, null,
         case when pl.problem is not null then pl.problem
              when pl.target = 'row' then 'Recorded against the sale in row ' || pl.t_rn || ' of this file.'
              when pl.target = 'order' then 'Recorded against order ' || coalesce(pl.t_ref, '') || ' (' || pl.scope || ' refund).'
              when coalesce(rc.n, 0) >= 2 and rs.resolution is null then 'This refund could belong to ' || rc.n || ' sales and nothing in the file says which. A name alone is not proof. Choose the sale, or leave it unallocated.'
              when coalesce(rc.n, 0) = 1 and rs.resolution is null then 'One possible original sale exists, but nothing in the file says this refund belongs to it, so it is NOT linked. Link it yourself, or leave it as an unallocated historical refund.'
              when rs.resolution is not null then 'Left unallocated by the owner: a confirmed historical refund that belongs to no order. It is counted in the reports and changes no customer, points or payment balance.'
              else 'No original sale was found. It is recorded as an unallocated historical refund: counted in the reports, tied to no order or customer, and it changes no points or payment balance.' end,
         pl.problem is null and (pl.target <> 'none' or coalesce(rc.n, 0) < 2 or rs.resolution is not null), rs.resolution
  from private.historical_import_rows r
  left join rp pl on pl.rrow = r.id
  left join rc on rc.rrow = r.id
  left join res rs on rs.flag_key = 'refund_link:' || r.id::text
  where r.batch_id = p_batch and r.kind = 'refund' and r.decision = 'import' and r.status = 'staged'
  union all
  -- a refund that looks like one already recorded (same amount, a date within three days, the same person): the owner decides, like a possible duplicate sale
  select 'possible_duplicate_refund:' || r.id::text || ':' || x.id::text, 'possible_duplicate_refund', 'error', r.id, null, null, null,
         'This refund looks like one already recorded (' || x.refund_ref || ', ' || x.status || ', ' || to_char(x.refund_date, 'YYYY-MM-DD')
         || '): the same amount, a date within three days and the same customer. If it is the same refund, skip this row: importing it would count it twice. If it is a different refund, confirm that.',
         rs.resolution is not null, rs.resolution
  from private.historical_import_rows r
  join public.order_refunds x on x.status in ('pending', 'confirmed') and x.amount_minor = r.refund_minor and x.refund_date between r.happened_on - 3 and r.happened_on + 3
  left join public.customers cu on cu.id = x.customer_id
  left join private.refund_import_provenance pv on pv.refund_id = x.id
  left join private.historical_import_rows pr on pr.id = pv.row_id
  left join res rs on rs.flag_key = 'possible_duplicate_refund:' || r.id::text || ':' || x.id::text
  where r.batch_id = p_batch and r.kind = 'refund' and r.decision = 'import' and r.status = 'staged'
    and ((r.phone_key <> '' and (private.hist_phone_key(cu.phone) = r.phone_key or pr.phone_key = r.phone_key))
         or (private.hist_name_fold(r.customer_name) <> '' and (private.hist_name_fold(cu.full_name) = private.hist_name_fold(r.customer_name) or pr.name_key = r.name_key)))
  union all
  select 'identical_refunds:' || md5(concat_ws('|', r.name_key, r.phone_key, r.happened_on::text, r.refund_minor::text, coalesce(r.refund_reference, '-'))),
         'identical_rows', 'warning', (array_agg(r.id order by r.row_number))[1], null, null, null,
         count(*)::text || ' refund rows of the file are identical (the same customer, date, amount and reference). They are recorded as ' || count(*)::text
         || ' separate refunds. If one of them is a copy made by mistake, skip it.',
         true, null
  from private.historical_import_rows r
  where r.batch_id = p_batch and r.kind = 'refund' and r.decision = 'import' and r.status = 'staged'
  group by r.name_key, r.phone_key, r.happened_on, r.refund_minor, r.refund_reference
  having count(*) > 1
  union all
  -- what product cost, if any, was recovered with this refund: the owner states it (an amount, 0, or "not stated"); the file's own column counts as stated
  select 'refund_recovery:' || r.id::text, 'refund_recovery',
         case when rv.problem is not null or not r.refund_recovery_decided then 'error' else 'info' end, r.id, null, null, null,
         case when rv.problem is not null then rv.problem
              when not r.refund_recovery_decided then 'Say what product cost was recovered with this refund: an amount, 0 if nothing was recovered (a free product, nothing returned, or no value left), or leave it not stated. Nothing is assumed.'
              when r.refund_recovery_minor is null then 'The recovered cost is not stated: no cost is credited. You can record it later on the refund page.'
              when r.refund_recovery_minor = 0 then 'Recovered cost: ' || private.qar_text(0) || ' (nothing recovered).'
              else 'Recovered cost: ' || private.qar_text(r.refund_recovery_minor) || case when r.refund_recovery_file_minor is not null then ' (from the file).' else ' (entered by you).' end end,
         rv.problem is null and r.refund_recovery_decided, null
  from private.historical_import_rows r left join private.hist_recovery_plan(p_batch) rv on rv.rrow = r.id
  where r.batch_id = p_batch and r.kind = 'refund' and r.decision = 'import' and r.status = 'staged'
  union all
  -- a recovered cost on an UNALLOCATED refund: nothing in the file shows which recognised cost it reverses, so it is credited only if the owner says so
  select 'unallocated_recovery:' || r.id::text, 'unallocated_recovery',
         case when rs.resolution = 'verify_unallocated_recovery' and rs.note = r.refund_recovery_minor::text then 'info' else 'error' end, r.id, null, null, null,
         case when rs.resolution = 'verify_unallocated_recovery' and rs.note = r.refund_recovery_minor::text
              then 'You verified that ' || private.qar_text(r.refund_recovery_minor) || ' reverses a direct cost that is recognised in the reports. It is credited once, in the month of the refund.'
              else 'This refund belongs to no order, so nothing shows which recognised cost its ' || private.qar_text(r.refund_recovery_minor) || ' recovery reverses. Verify that it reverses a cost that is in your reports, or change the recovery to 0 or not stated. Until then it is not credited.' end,
         coalesce(rs.resolution = 'verify_unallocated_recovery' and rs.note = r.refund_recovery_minor::text, false), rs.resolution
  from private.hist_recovery_plan(p_batch) rv join private.historical_import_rows r on r.id = rv.rrow
  left join private.historical_import_resolutions rs on rs.batch_id = p_batch and rs.flag_key = 'unallocated_recovery:' || r.id::text
  where rv.needs_verify
$$;
create or replace function private.hist_refresh(p_batch uuid)
returns void
language plpgsql
volatile
set search_path = ''
as $$
declare
  rate integer;
begin
  select b.qar_per_point_minor into rate from private.historical_import_batches b where b.id = p_batch;
  with calc as (
    select r.id, r.row_number,
           concat_ws('|', 'v1', r.name_key, r.phone_key, to_char(r.happened_on, 'YYYY-MM-DD'), r.revenue_minor::text, coalesce(r.cost_minor::text, '-')) as base
    from private.historical_import_rows r where r.batch_id = p_batch and r.kind = 'purchase'
  ), numbered as (
    select c.*, (row_number() over (partition by c.base order by c.row_number))::integer as occ from calc c
  )
  update private.historical_import_rows r
     set occurrence = n.occ,
         fingerprint = encode(sha256(convert_to(n.base || '|' || n.occ::text, 'UTF8')), 'hex'),
         points = (r.revenue_minor / rate)::integer
    from numbered n where n.id = r.id;
  with calc as (
    select r.id, r.row_number,
           concat_ws('|', 'rf1', r.name_key, r.phone_key, to_char(r.happened_on, 'YYYY-MM-DD'), r.refund_minor::text, coalesce(nullif(btrim(r.refund_reference), ''), '-')) as base
    from private.historical_import_rows r where r.batch_id = p_batch and r.kind = 'refund'
  ), numbered as (
    select c.*, (row_number() over (partition by c.base order by c.row_number))::integer as occ from calc c
  )
  update private.historical_import_rows r
     set occurrence = n.occ, fingerprint = encode(sha256(convert_to(n.base || '|' || n.occ::text, 'UTF8')), 'hex'), points = 0
    from numbered n where n.id = r.id;
  update private.historical_import_rows r set occurrence = null, fingerprint = null, points = 0
   where r.batch_id = p_batch and r.kind not in ('purchase', 'refund') and (r.fingerprint is not null or r.occurrence is not null or r.points <> 0);
  -- a refund row that is not a refund (any more) keeps no link
  update private.historical_import_rows r set refund_minor = null, refund_source = null, refund_reference = null, refund_note = null, refund_link_row = null, refund_link_order = null,
       refund_recovery_file_minor = null, refund_recovery_minor = null, refund_recovery_decided = false
   where r.batch_id = p_batch and r.kind <> 'refund' and (r.refund_minor is not null or r.refund_link_row is not null or r.refund_link_order is not null
         or r.refund_recovery_file_minor is not null or r.refund_recovery_minor is not null or r.refund_recovery_decided);

  update private.historical_import_rows r
     set decision = 'skip', status = 'skipped', skip_reason = 'already imported in an earlier batch'
   where r.batch_id = p_batch and r.kind = 'purchase' and r.status = 'staged' and r.decision = 'import'
     and exists (select 1 from private.historical_orders h where h.source_fingerprint = r.fingerprint);
  update private.historical_import_rows r
     set decision = 'import', status = 'staged', skip_reason = null
   where r.batch_id = p_batch and r.kind = 'purchase' and r.status = 'skipped' and r.skip_reason like 'already imported%'
     and not exists (select 1 from private.historical_orders h where h.source_fingerprint = r.fingerprint);

  update private.historical_import_rows r
     set decision = 'skip', status = 'skipped', skip_reason = 'already imported in an earlier batch'
   where r.batch_id = p_batch and r.kind = 'refund' and r.status = 'staged' and r.decision = 'import'
     and exists (select 1 from private.refund_import_provenance h where h.source_fingerprint = r.fingerprint);
  update private.historical_import_rows r
     set decision = 'import', status = 'staged', skip_reason = null
   where r.batch_id = p_batch and r.kind = 'refund' and r.status = 'skipped' and r.skip_reason like 'already imported%'
     and not exists (select 1 from private.refund_import_provenance h where h.source_fingerprint = r.fingerprint);
  -- An unambiguous reference in the file (the refund's reference IS an existing order's reference) links it, once, unless the owner chose otherwise.
  -- Nothing else links a refund: not the customer's name, not a similar amount, not a date.
  update private.historical_import_rows r set refund_link_order = o.id
    from public.orders o
   where r.batch_id = p_batch and r.kind = 'refund' and r.status = 'staged' and r.refund_link_row is null and r.refund_link_order is null
     and r.refund_reference is not null and upper(btrim(r.refund_reference)) = upper(o.order_ref)
     and not exists (select 1 from private.historical_import_resolutions z where z.batch_id = p_batch and z.flag_key = 'refund_link:' || r.id::text);

  update private.historical_import_groups g
     set customer_choice = 'existing', existing_customer_id = hc.customer_id
    from private.historical_customers hc
   where g.batch_id = p_batch and g.merged_into is null and g.customer_choice is null and g.phone_key <> ''
     and hc.name_key = g.name_key and hc.phone_key = g.phone_key
     and not exists (select 1 from public.customer_accounts ca where ca.customer_id = hc.customer_id);
end;
$$;
