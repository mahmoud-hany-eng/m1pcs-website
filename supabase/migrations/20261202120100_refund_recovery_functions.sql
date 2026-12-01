-- PLAT-0011 (cost recovery): the functions half. Every function that existed keeps its name and its meaning; the ones restated here only gain the recovery.
--
-- The rules, in one place:
--   * A recovery is a separate record tied to a refund (private.refund_cost_recoveries). The order, its payments and its cost entries are never rewritten.
--   * amount NULL = not stated. 0 = nothing was recovered. The two are never confused, and 0 is always accepted.
--   * It counts only while its refund is CONFIRMED. A pending proposal reduces no cost; a cancelled, failed or corrected refund has none.
--   * It may be larger or smaller than the refund (a product may have been sold below its cost). It may NOT exceed the direct cost still recorded on the order
--     once the recoveries already made or reserved are taken off.
--   * Revenue reduction = the refund. Direct cost reduction = the recognised recovery. Profit reduction = refund - recovery. Nothing is counted as revenue,
--     and nothing is deducted a second time as an expense.
--   * Profit after refunds = profit - refunds + recoveries, for EVERY confirmed refund (allocated or not) whose revenue effect is real. (The earlier rule
--     that left unallocated refunds out of profit made a QAR 3,390 sale with QAR 370 of refunds look like a QAR 490 profit instead of QAR 120.)

-- ---------------------------------------------------------------------------------------------------------------
-- 1. Helpers
-- ---------------------------------------------------------------------------------------------------------------
-- What an order's recorded direct cost can still give back: the cost, what refunds have already recovered (confirmed) or reserved (pending), and what is left.
create or replace function private.recovery_headroom(p_order uuid, p_exclude uuid default null)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select jsonb_build_object(
    'cost_state', coalesce(ru.cost_state, 'missing'),
    'recorded_cost_minor', case when ru.order_id is null then null else ru.actual_minor + ru.estimated_minor end,
    'recovered_minor', coalesce(x.confirmed, 0),
    'reserved_minor', coalesce(x.pending, 0),
    'remaining_minor', case when ru.order_id is null then 0 else greatest(ru.actual_minor + ru.estimated_minor - coalesce(x.confirmed, 0) - coalesce(x.pending, 0), 0) end)
  from (select 1) d
  left join private.order_cost_rollup() ru on ru.order_id = p_order
  left join lateral (
    select coalesce(sum(c.amount_minor) filter (where r.status = 'confirmed'), 0)::bigint as confirmed,
           coalesce(sum(c.amount_minor) filter (where r.status = 'pending'), 0)::bigint as pending
    from private.refund_cost_recoveries c join public.order_refunds r on r.id = c.refund_id
    where r.order_id = p_order and r.status in ('pending', 'confirmed') and c.amount_minor is not null and c.refund_id is distinct from p_exclude) x on true
$$;
revoke all on function private.recovery_headroom(uuid, uuid) from public;

-- The one place that decides whether a recovery amount is acceptable. NULL (not stated) and 0 (nothing recovered) are always acceptable. Anything above
-- zero needs an order whose revenue is recognised, whose direct cost is recorded, and enough of that cost left.
create or replace function private.recovery_check(p_order uuid, p_amount bigint, p_exclude uuid, p_revenue_effect boolean)
returns void
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  h jsonb;
begin
  if p_amount is null then
    return;
  end if;
  if p_amount < 0 or p_amount > 10000000000 then
    raise exception 'the recoverable product cost must be an amount of QAR from 0 upward' using errcode = '22023';
  end if;
  if p_amount = 0 then
    return;
  end if;
  if p_order is null then
    raise exception 'a recoverable product cost needs the order whose recorded cost it reverses; an unallocated historical refund is verified by the owner at the import review' using errcode = '55000';
  end if;
  if not coalesce(p_revenue_effect, false) then
    raise exception 'no revenue was recognised on this order, so none of its cost is in the reports and a recoverable product cost cannot be recorded against it. Enter 0.' using errcode = '55000';
  end if;
  h := private.recovery_headroom(p_order, p_exclude);
  if h ->> 'cost_state' = 'missing' then
    raise exception 'this order has no recorded direct cost, so there is no cost to recover. Record the order''s costs first, or enter 0 (nothing recovered).' using errcode = '55000';
  end if;
  if p_amount > (h ->> 'remaining_minor')::bigint then
    raise exception 'the recoverable product cost (QAR %) is more than the direct cost still recoverable on this order: QAR % is recorded, QAR % is already recovered or reserved by other refunds, QAR % is left',
      to_char(p_amount / 100.0, 'FM999999999999990.00'), to_char((h ->> 'recorded_cost_minor')::bigint / 100.0, 'FM999999999999990.00'),
      to_char(((h ->> 'recovered_minor')::bigint + (h ->> 'reserved_minor')::bigint) / 100.0, 'FM999999999999990.00'),
      to_char((h ->> 'remaining_minor')::bigint / 100.0, 'FM999999999999990.00') using errcode = '55000';
  end if;
end;
$$;
revoke all on function private.recovery_check(uuid, bigint, uuid, boolean) from public;

-- Writes (or changes) the recovery of a refund and records the step in the refund's own history. The caller holds the write context and the order lock.
create or replace function private.recovery_store(p_refund uuid, p_order uuid, p_amount bigint, p_effective date, p_basis text, p_verified boolean, p_note text)
returns void
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  old private.refund_cost_recoveries%rowtype;
  uid uuid := (select auth.uid());
begin
  select * into old from private.refund_cost_recoveries where refund_id = p_refund for update;
  if not found then
    insert into private.refund_cost_recoveries (refund_id, order_id, amount_minor, effective_date, basis, verified, note, created_by, updated_by)
    values (p_refund, p_order, p_amount, p_effective, p_basis, coalesce(p_verified, false), left(p_note, 500), uid, uid);
    if p_amount is not null then
      perform private.refund_event(p_refund, 'cost_recovery', null, null, p_note,
        jsonb_build_object('action', 'recorded', 'amount_minor', p_amount, 'effective_date', p_effective, 'basis', p_basis));
    end if;
  elsif old.amount_minor is distinct from p_amount or old.effective_date is distinct from p_effective or old.order_id is distinct from p_order
        or old.verified is distinct from coalesce(p_verified, false) then
    update private.refund_cost_recoveries
       set order_id = p_order, amount_minor = p_amount, effective_date = p_effective, basis = p_basis, verified = coalesce(p_verified, false),
           note = coalesce(left(p_note, 500), note), revision = old.revision + 1, updated_by = uid, updated_at = now()
     where refund_id = p_refund;
    perform private.refund_event(p_refund, 'cost_recovery', null, null, p_note,
      jsonb_build_object('action', 'changed', 'from_minor', old.amount_minor, 'amount_minor', p_amount, 'stated', p_amount is not null,
                         'effective_date', p_effective, 'basis', p_basis, 'revision', old.revision + 1));
  end if;
end;
$$;
revoke all on function private.recovery_store(uuid, uuid, bigint, date, text, boolean, text) from public;

-- When a refund stops being a recognised refund (cancelled, failed, corrected) its recovery stops counting by itself, because the status is read from the
-- refund. This only leaves a line in the history so the release is visible.
create or replace function private.recovery_release_event(p_refund uuid, p_why text)
returns void
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  a bigint;
begin
  select c.amount_minor into a from private.refund_cost_recoveries c where c.refund_id = p_refund and c.amount_minor is not null;
  if found then
    perform private.refund_event(p_refund, 'cost_recovery', null, null, p_why, jsonb_build_object('action', 'released', 'amount_minor', a));
  end if;
end;
$$;
revoke all on function private.recovery_release_event(uuid, text) from public;

-- The financial picture of one order after its refunds and recoveries. Revenue is the recognised revenue; refunds are the confirmed revenue-reducing ones.
-- Costs are the order's recorded direct cost (actual + estimated, including any independent cost adjustment); recoveries are the confirmed ones. A figure
-- that cannot be known (no recorded cost) is null, never zero.
create or replace function private.order_refund_financials(p_order uuid)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  with c as (select * from private.order_completions where order_id = p_order),
       ru as (select * from private.order_cost_rollup() where order_id = p_order),
       rf as (select coalesce(sum(r.amount_minor) filter (where r.status = 'confirmed' and r.revenue_effect), 0)::bigint as confirmed,
                     coalesce(sum(r.amount_minor) filter (where r.status = 'pending' and r.revenue_effect), 0)::bigint as pending
              from public.order_refunds r where r.order_id = p_order),
       rv as (select coalesce(sum(x.amount_minor) filter (where r.status = 'confirmed'), 0)::bigint as recovered,
                     coalesce(sum(x.amount_minor) filter (where r.status = 'pending'), 0)::bigint as proposed,
                     (count(*) filter (where r.status = 'confirmed' and x.amount_minor is null))::integer as not_stated
              from public.order_refunds r left join private.refund_cost_recoveries x on x.refund_id = r.id
              where r.order_id = p_order and r.status in ('pending', 'confirmed') and r.revenue_effect),
       k as (select (select net_revenue_minor from c) as gross, (select actual_minor + estimated_minor from ru) as cost, (select cost_state from ru) as state)
  select jsonb_build_object(
    'recognised', exists (select 1 from c),
    'gross_revenue_minor', k.gross,
    'refunds_minor', rf.confirmed,
    'pending_refunds_minor', rf.pending,
    'net_revenue_minor', k.gross - rf.confirmed,
    'cost_state', coalesce(k.state, 'missing'),
    'original_costs_minor', k.cost,
    'recovered_costs_minor', rv.recovered,
    'proposed_recovery_minor', rv.proposed,
    'recoveries_not_stated', rv.not_stated,
    'adjusted_costs_minor', k.cost - rv.recovered,
    'original_profit_minor', k.gross - k.cost,
    'adjusted_profit_minor', (k.gross - rf.confirmed) - (k.cost - rv.recovered),
    'profit_reduction_minor', case when k.cost is not null then rf.confirmed - rv.recovered end,
    'recoverable_remaining_minor', case when k.cost is null then 0 else greatest(k.cost - rv.recovered - rv.proposed, 0) end)
  from k, rf, rv
$$;
revoke all on function private.order_refund_financials(uuid) from public;

-- ---------------------------------------------------------------------------------------------------------------
-- 2. Reports by EFFECTIVE date. A refund is reported in the month of its own date; a recovery in the month of its own effective date (the refund's date unless
--    the owner recorded another). Neither rewrites the month of the original sale.
--      profit_refunds_minor   the confirmed revenue-reducing refunds that count against PROFIT: every one whose order has a recorded cost, and every
--                             unallocated one (it has no order, and its revenue effect is real).
--      recovered_minor        the confirmed recoveries: on orders with a recorded cost, and unallocated ones the owner verified.
-- ---------------------------------------------------------------------------------------------------------------
create or replace function private.recovery_month_figures(p_year integer)
returns table (month integer, profit_refunds_minor bigint, recovered_minor bigint, recoveries_count integer, pending_recovery_minor bigint,
               pending_recovery_count integer, not_stated_count integer)
language sql
stable
security definer
set search_path = ''
as $$
  with costed as materialized (select order_id from private.order_cost_rollup()),
  pr as (
    select extract(month from r.refund_date)::integer as m, r.amount_minor
    from public.order_refunds r
    where r.status = 'confirmed' and r.revenue_effect and r.refund_date >= make_date(p_year, 1, 1) and r.refund_date < make_date(p_year + 1, 1, 1)
      and (r.allocation = 'unallocated' or r.order_id in (select order_id from costed))
  ), rec as (
    select extract(month from coalesce(c.effective_date, r.refund_date))::integer as m, c.amount_minor, r.status, r.revenue_effect
    from private.refund_cost_recoveries c join public.order_refunds r on r.id = c.refund_id
    where r.status in ('pending', 'confirmed') and r.revenue_effect
      and coalesce(c.effective_date, r.refund_date) >= make_date(p_year, 1, 1) and coalesce(c.effective_date, r.refund_date) < make_date(p_year + 1, 1, 1)
      and ((r.allocation = 'order' and (r.status = 'pending' or r.order_id in (select order_id from costed))) or (r.allocation = 'unallocated' and c.verified))
  )
  select g.m,
         coalesce((select sum(pr.amount_minor) from pr where pr.m = g.m), 0)::bigint,
         coalesce((select sum(rec.amount_minor) from rec where rec.m = g.m and rec.status = 'confirmed'), 0)::bigint,
         (select count(*) from rec where rec.m = g.m and rec.status = 'confirmed' and rec.amount_minor is not null)::integer,
         coalesce((select sum(rec.amount_minor) from rec where rec.m = g.m and rec.status = 'pending'), 0)::bigint,
         (select count(*) from rec where rec.m = g.m and rec.status = 'pending' and rec.amount_minor is not null)::integer,
         (select count(*) from rec where rec.m = g.m and rec.status = 'confirmed' and rec.amount_minor is null)::integer
  from generate_series(1, 12) g(m)
$$;
revoke all on function private.recovery_month_figures(integer) from public;

-- The refund figures merged into a month (or the period): the refunds, the recoveries, the adjusted direct costs, the adjusted profit and the profit reduction.
create or replace function private.refund_augment(e jsonb, f jsonb)
returns jsonb
language sql
immutable
set search_path = ''
as $$
  select e || jsonb_build_object(
    'sales_revenue_minor', (e ->> 'net_revenue_minor')::bigint,
    'refunds_minor', (f ->> 'refunds_minor')::bigint, 'refunds_count', (f ->> 'refunds_count')::integer,
    'refunds_unallocated_minor', (f ->> 'unallocated_minor')::bigint,
    'refunds_in_profit_minor', (f ->> 'profit_refunds_minor')::bigint,
    'cash_refunded_minor', (f ->> 'cash_refunded_minor')::bigint,
    'pending_refunds_minor', (f ->> 'pending_minor')::bigint, 'pending_refunds_count', (f ->> 'pending_count')::integer,
    'recovered_costs_minor', (f ->> 'recovered_minor')::bigint, 'recoveries_count', (f ->> 'recoveries_count')::integer,
    'pending_recovery_minor', (f ->> 'pending_recovery_minor')::bigint, 'recoveries_not_stated', (f ->> 'not_stated_count')::integer,
    'net_revenue_after_refunds_minor', (e ->> 'net_revenue_minor')::bigint - (f ->> 'refunds_minor')::bigint,
    'adjusted_direct_costs_minor', (e ->> 'recorded_cost_minor')::bigint - (f ->> 'recovered_minor')::bigint,
    'refund_rate_bps', case when (e ->> 'net_revenue_minor')::bigint > 0
                            then round((f ->> 'refunds_minor')::numeric * 10000.0 / (e ->> 'net_revenue_minor')::bigint)::integer end,
    'profit_after_refunds_minor', case when jsonb_typeof(e -> 'profit_minor') = 'number' or (f ->> 'profit_refunds_minor')::bigint <> 0 or (f ->> 'recovered_minor')::bigint <> 0
                                       then coalesce((e ->> 'profit_minor')::bigint, 0) - (f ->> 'profit_refunds_minor')::bigint + (f ->> 'recovered_minor')::bigint end,
    'profit_reduction_minor', (f ->> 'profit_refunds_minor')::bigint - (f ->> 'recovered_minor')::bigint,
    'margin_after_refunds_bps', case when (jsonb_typeof(e -> 'profit_minor') = 'number' or (f ->> 'profit_refunds_minor')::bigint <> 0 or (f ->> 'recovered_minor')::bigint <> 0)
                                      and coalesce((e ->> 'profit_basis_revenue_minor')::bigint, 0) - (f ->> 'profit_refunds_minor')::bigint > 0
                                     then round((coalesce((e ->> 'profit_minor')::bigint, 0) - (f ->> 'profit_refunds_minor')::bigint + (f ->> 'recovered_minor')::bigint) * 10000.0
                                                / (coalesce((e ->> 'profit_basis_revenue_minor')::bigint, 0) - (f ->> 'profit_refunds_minor')::bigint))::integer end)
$$;
revoke all on function private.refund_augment(jsonb, jsonb) from public;

create or replace function admin.financial_report_net(p_year integer default null, p_month integer default null)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  base jsonb;
  y integer;
  months jsonb := '[]'::jsonb;
  m jsonb;
  fj jsonb;
  period jsonb;
begin
  perform private.require_permission('finance.read');
  base := private.financial_report_data(p_year, p_month);
  y := (base ->> 'year')::integer;
  for m in select x from jsonb_array_elements(base -> 'months') x loop
    select to_jsonb(rf) || to_jsonb(rv) into fj
      from private.refund_month_figures(y) rf join private.recovery_month_figures(y) rv on rv.month = rf.month where rf.month = (m ->> 'month')::integer;
    months := months || jsonb_build_array(private.refund_augment(m, fj));
  end loop;
  select jsonb_build_object('refunds_minor', coalesce(sum(rf.refunds_minor), 0), 'refunds_count', coalesce(sum(rf.refunds_count), 0),
                            'unallocated_minor', coalesce(sum(rf.unallocated_minor), 0), 'profit_refunds_minor', coalesce(sum(rv.profit_refunds_minor), 0),
                            'cash_refunded_minor', coalesce(sum(rf.cash_refunded_minor), 0), 'pending_minor', coalesce(sum(rf.pending_minor), 0),
                            'pending_count', coalesce(sum(rf.pending_count), 0), 'recovered_minor', coalesce(sum(rv.recovered_minor), 0),
                            'recoveries_count', coalesce(sum(rv.recoveries_count), 0), 'pending_recovery_minor', coalesce(sum(rv.pending_recovery_minor), 0),
                            'not_stated_count', coalesce(sum(rv.not_stated_count), 0))
    into fj from private.refund_month_figures(y) rf join private.recovery_month_figures(y) rv on rv.month = rf.month where p_month is null or rf.month = p_month;
  period := private.refund_augment(base -> 'period', fj);
  return (base - 'months' - 'period') || jsonb_build_object('months', months, 'period', period);
end;
$$;

create or replace function admin.refund_overview(p_year integer default null)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  y integer := coalesce(p_year, extract(year from (now() at time zone 'Asia/Qatar'))::integer);
begin
  perform private.require_permission('refunds.read');
  if y < 2020 or y > 2100 then
    raise exception 'the year must be between 2020 and 2100' using errcode = '22023';
  end if;
  return (select jsonb_build_object('year', y,
      'refunds_minor', coalesce(sum(f.refunds_minor), 0), 'refunds_count', coalesce(sum(f.refunds_count), 0),
      'unallocated_minor', coalesce(sum(f.unallocated_minor), 0), 'cash_refunded_minor', coalesce(sum(f.cash_refunded_minor), 0),
      'pending_minor', coalesce(sum(f.pending_minor), 0), 'pending_count', coalesce(sum(f.pending_count), 0),
      'recovered_costs_minor', coalesce(sum(v.recovered_minor), 0), 'recoveries_count', coalesce(sum(v.recoveries_count), 0),
      'pending_recovery_minor', coalesce(sum(v.pending_recovery_minor), 0), 'recoveries_not_stated', coalesce(sum(v.not_stated_count), 0),
      'profit_reduction_minor', coalesce(sum(v.profit_refunds_minor), 0) - coalesce(sum(v.recovered_minor), 0),
      'sales_revenue_minor', coalesce((select sum(c.net_revenue_minor) from private.order_completions c
                                        where c.completed_at >= make_timestamptz(y, 1, 1, 0, 0, 0, 'Asia/Qatar') and c.completed_at < make_timestamptz(y + 1, 1, 1, 0, 0, 0, 'Asia/Qatar')), 0))
    from private.refund_month_figures(y) f join private.recovery_month_figures(y) v on v.month = f.month);
end;
$$;

-- ---------------------------------------------------------------------------------------------------------------
-- 3. Recording or correcting a recovery later (the product came back after the refund was confirmed, or the first figure was wrong). The owner states an
--    amount (0 is a statement too) and a note; the old figure stays in the refund's history. A pending refund only has a PROPOSAL, which counts for nothing
--    until the refund is confirmed. An unallocated historical refund's recovery is verified at the import review; here it can only be set to 0.
-- ---------------------------------------------------------------------------------------------------------------
create or replace function admin.record_refund_recovery(p_refund_id uuid, p_amount_minor bigint, p_effective_date date, p_note text, p_idempotency_key text)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  r public.order_refunds%rowtype;
  o public.orders%rowtype;
  replay uuid;
  today date := private.qatar_today();
  first_day date;
begin
  perform private.require_permission('refunds.manage');
  if p_amount_minor is null then
    raise exception 'enter the recoverable product cost in QAR, or 0 when nothing was recovered' using errcode = '22023';
  end if;
  if p_amount_minor < 0 or p_amount_minor > 10000000000 then
    raise exception 'the recoverable product cost must be an amount of QAR from 0 upward' using errcode = '22023';
  end if;
  if p_note is null or char_length(btrim(p_note)) not between 3 and 500 then
    raise exception 'say why (3 to 500 characters): for example that the product came back, or that the earlier figure was wrong' using errcode = '22023';
  end if;
  if p_effective_date is not null and p_effective_date > today then
    raise exception 'a recovery cannot be dated in the future' using errcode = '22023';
  end if;
  replay := private.idempotency_claim('refund.recovery', p_idempotency_key,
    jsonb_build_object('refund_id', p_refund_id, 'amount_minor', p_amount_minor, 'effective_date', p_effective_date, 'note', p_note), p_refund_id);
  if replay is not null then
    return (select jsonb_build_object('refund_id', x.id, 'refund_ref', x.refund_ref, 'status', x.status, 'replayed', true,
                                      'amount_minor', (select c.amount_minor from private.refund_cost_recoveries c where c.refund_id = x.id)) from public.order_refunds x where x.id = replay);
  end if;
  perform 1 from public.orders where id = (select order_id from public.order_refunds where id = p_refund_id) for update;
  select * into r from public.order_refunds where id = p_refund_id for update;
  if not found then
    raise exception 'refund not found' using errcode = 'P0002';
  end if;
  if r.status not in ('pending', 'confirmed') then
    raise exception 'a recovery can only be recorded on a pending or confirmed refund (this one is %)', r.status using errcode = '55000';
  end if;
  if r.allocation = 'unallocated' and p_amount_minor <> 0 then
    raise exception 'the recovery of an unallocated historical refund is verified at the import review; here it can only be set to 0. Tie the refund to an order first.' using errcode = '55000';
  end if;
  if p_effective_date is not null then
    if r.status <> 'confirmed' then
      raise exception 'a recovery date applies once the refund is confirmed; a pending refund only carries a proposal' using errcode = '22023';
    end if;
    if r.order_id is not null then
      select * into o from public.orders where id = r.order_id;
      first_day := ((coalesce(o.completed_at, o.created_at)) at time zone 'Asia/Qatar')::date;
      if p_effective_date < first_day then
        raise exception 'a recovery cannot be dated before the order was %', case when o.completed_at is not null then 'completed' else 'placed' end using errcode = '22023';
      end if;
    end if;
  end if;
  perform private.recovery_check(r.order_id, p_amount_minor, r.id, r.revenue_effect);
  perform private.set_write_ctx(true);
  perform private.recovery_store(r.id, r.order_id, p_amount_minor, p_effective_date, 'owner_entered', false, btrim(p_note));
  perform private.audit('refund.recovery', 'refund', r.id::text, jsonb_build_object('refund_ref', r.refund_ref, 'amount_minor', p_amount_minor, 'status', r.status));
  perform private.set_write_ctx(false);
  return jsonb_build_object('refund_id', r.id, 'refund_ref', r.refund_ref, 'status', r.status, 'amount_minor', p_amount_minor, 'replayed', false);
end;
$$;

-- ---------------------------------------------------------------------------------------------------------------
-- 4. The historical import: the recovery of each refund row.
-- ---------------------------------------------------------------------------------------------------------------
-- Where each refund row's recovery stands: what it is, whether it is decided, whether it can be recorded where the refund lands (never more than the cost of
-- the sale it reverses, counting earlier rows of the same file), and whether it still needs the owner's verification (an UNALLOCATED refund has no sale whose
-- cost it could be reversing, so a recovery above zero there is only credited once the owner says it reverses a cost that is recognised in the reports).
create or replace function private.hist_recovery_plan(p_batch uuid)
returns table (rrow uuid, rn integer, recovery bigint, decided boolean, target text, needs_verify boolean, verified boolean, recognised_minor bigint, problem text)
language sql
stable
security definer
set search_path = ''
as $$
  with rp as materialized (select * from private.hist_refund_plan(p_batch)),
  j as (
    select x.id, x.row_number as rn, x.happened_on, x.refund_recovery_minor as rec, x.refund_recovery_decided as dec, coalesce(p.target, 'none') as target,
           p.t_row, p.t_order, p.problem as link_problem, p.t_rn,
           (select y.note from private.historical_import_resolutions y where y.batch_id = p_batch and y.flag_key = 'unallocated_recovery:' || x.id::text
              and y.resolution = 'verify_unallocated_recovery') as verified_note
    from private.historical_import_rows x left join rp p on p.rrow = x.id
    where x.batch_id = p_batch and x.kind = 'refund' and x.decision = 'import' and x.status = 'staged'
  ), cum as (
    select j.*, (sum(coalesce(j.rec, 0)) over (partition by j.target, j.t_row, j.t_order order by j.happened_on, j.rn))::bigint as used_incl from j
  ), calc as (
    select c.*,
           case when c.target = 'row' then (select s.cost_minor from private.historical_import_rows s where s.id = c.t_row)
                when c.target = 'order' then (private.recovery_headroom(c.t_order, null) ->> 'recorded_cost_minor')::bigint end as cost_minor,
           case when c.target = 'order' then (private.recovery_headroom(c.t_order, null) ->> 'remaining_minor')::bigint
                when c.target = 'row' then (select s.cost_minor from private.historical_import_rows s where s.id = c.t_row) end as cap_minor
    from cum c
  )
  select k.id, k.rn, k.rec, k.dec, k.target,
         (k.target = 'none' and coalesce(k.rec, 0) > 0),
         (k.target = 'none' and coalesce(k.rec, 0) > 0 and k.verified_note = k.rec::text),
         case when k.rec is null then 0 when k.target <> 'none' then k.rec when k.verified_note = k.rec::text then k.rec else 0 end::bigint,
         case when k.link_problem is not null or coalesce(k.rec, 0) = 0 or k.target = 'none' then null
              when k.cap_minor is null then 'The sale this refund belongs to has no recorded cost, so there is no cost to recover. Enter 0, or leave the recovery not stated.'
              when k.used_incl > k.cap_minor then 'The recovered cost (' || private.qar_text(k.rec) || ') is more than the cost still recoverable on that sale ('
                   || private.qar_text(greatest(k.cap_minor - (k.used_incl - k.rec), 0)) || ' left of ' || private.qar_text(k.cost_minor) || ' recorded, counting earlier refunds).' end
  from calc k
$$;
revoke all on function private.hist_recovery_plan(uuid) from public;

-- The refund figures of a batch (for the review, and for the result of the commit): what is, or was, recorded, split into full, partial and unallocated,
-- with the net revenue, the direct costs and the profit after refunds. Every confirmed refund whose revenue effect is real reduces profit, EXCEPT one tied to a
-- sale that has no recorded cost (its revenue is not in the profit either). An unallocated refund has no sale to be missing a cost, so it always counts.
-- Recoveries are added back: adjusted costs = original costs - recoveries; profit after refunds = profit - refunds + recoveries.
create or replace function private.hist_refund_totals(p_batch uuid)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  with rv as materialized (select * from private.hist_recovery_plan(p_batch)),
  pl as (
    select p.amount, p.target, p.scope,
           case when p.target = 'row' then exists (select 1 from private.historical_import_rows s where s.id = p.t_row and s.cost_minor is not null)
                when p.target = 'order' then exists (select 1 from private.order_cost_rollup() c where c.order_id = p.t_order and c.cost_state <> 'missing') else true end as costed,
           coalesce(v.recognised_minor, 0) as recovery, (v.rrow is not null and v.decided and v.recovery is not null) as stated
    from private.hist_refund_plan(p_batch) p left join rv v on v.rrow = p.rrow
    union all
    select rf.amount_minor, case when rf.allocation = 'order' then 'order' else 'none' end, case when rf.allocation = 'order' then rf.scope end,
           rf.allocation = 'unallocated' or exists (select 1 from private.order_cost_rollup() c where c.order_id = rf.order_id and c.cost_state <> 'missing'),
           case when c.amount_minor is not null and (rf.allocation = 'order' or c.verified) then c.amount_minor else 0 end, c.amount_minor is not null
    from private.historical_import_rows r join public.order_refunds rf on rf.id = r.refund_id left join private.refund_cost_recoveries c on c.refund_id = rf.id
    where r.batch_id = p_batch and r.kind = 'refund' and r.status = 'imported' and rf.status = 'confirmed'
  ), sales as (
    select coalesce(sum(r.revenue_minor), 0)::bigint as revenue,
           coalesce(sum(r.cost_minor), 0)::bigint as cost,
           coalesce(sum(r.revenue_minor - r.cost_minor) filter (where r.cost_minor is not null), 0)::bigint as profit
    from private.historical_import_rows r where r.batch_id = p_batch and r.kind = 'purchase' and r.decision = 'import' and r.status <> 'skipped'
  )
  select jsonb_build_object(
    'refunds', (select count(*) from pl), 'refund_minor', (select coalesce(sum(amount), 0) from pl),
    'refunds_full', (select count(*) from pl where target <> 'none' and scope = 'full'), 'refunds_full_minor', (select coalesce(sum(amount), 0) from pl where target <> 'none' and scope = 'full'),
    'refunds_partial', (select count(*) from pl where target <> 'none' and scope = 'partial'), 'refunds_partial_minor', (select coalesce(sum(amount), 0) from pl where target <> 'none' and scope = 'partial'),
    'refunds_unallocated', (select count(*) from pl where target = 'none'), 'refunds_unallocated_minor', (select coalesce(sum(amount), 0) from pl where target = 'none'),
    'gross_revenue_minor', s.revenue, 'net_revenue_minor', s.revenue - (select coalesce(sum(amount), 0) from pl),
    'original_costs_minor', s.cost,
    'recovered_minor', (select coalesce(sum(recovery), 0) from pl),
    'recoveries_stated', (select count(*) from pl where stated), 'recoveries_not_stated', (select count(*) from pl where not stated),
    'adjusted_direct_costs_minor', s.cost - (select coalesce(sum(recovery), 0) from pl),
    'refunds_in_profit_minor', (select coalesce(sum(amount), 0) from pl where costed),
    'profit_after_refunds_minor', s.profit - (select coalesce(sum(amount), 0) from pl where costed) + (select coalesce(sum(recovery), 0) from pl),
    'profit_reduction_minor', (select coalesce(sum(amount), 0) from pl where costed) - (select coalesce(sum(recovery), 0) from pl))
  from sales s
$$;
revoke all on function private.hist_refund_totals(uuid) from public;

-- The owner's decision about a refund row's recovery on the review screen: an amount (0 included), or "not stated". The file's own value is kept beside it.
create or replace function admin.hist_set_refund_recovery(p_batch_id uuid, p_row_id uuid, p_choice text, p_amount_minor bigint default null)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  b private.historical_import_batches%rowtype;
  r private.historical_import_rows%rowtype;
begin
  perform private.require_permission('import.manage');
  perform pg_advisory_xact_lock(727001);
  b := private.hist_staged_batch(p_batch_id);
  select * into r from private.historical_import_rows where id = p_row_id and batch_id = b.id for update;
  if not found or r.kind <> 'refund' then
    raise exception 'refund row not found' using errcode = 'P0002';
  end if;
  if r.status <> 'staged' then
    raise exception 'this row has already been imported' using errcode = '55000';
  end if;
  if p_choice is null or p_choice not in ('amount', 'not_stated') then
    raise exception 'the choice is an amount (0 when nothing was recovered) or not stated' using errcode = '22023';
  end if;
  if p_choice = 'amount' and (p_amount_minor is null or p_amount_minor < 0 or p_amount_minor > 10000000000) then
    raise exception 'enter the recoverable product cost in QAR (0 when nothing was recovered)' using errcode = '22023';
  end if;
  perform private.set_write_ctx(true);
  update private.historical_import_rows
     set refund_recovery_minor = case when p_choice = 'amount' then p_amount_minor end, refund_recovery_decided = true
   where id = r.id;
  perform private.audit('historical_import.refund_recovery', 'import_batch', b.id::text,
                        jsonb_build_object('row_number', r.row_number, 'choice', p_choice, 'amount_minor', case when p_choice = 'amount' then p_amount_minor end));
  perform private.set_write_ctx(false);
  return jsonb_build_object('row_id', r.id, 'batch_id', b.id, 'choice', p_choice);
end;
$$;

create or replace function admin.create_refund(
  p_order_id uuid, p_scope text, p_items jsonb, p_amount_minor bigint, p_method text, p_refund_date date, p_reason text, p_notes text,
  p_reference text, p_issued boolean, p_loyalty text, p_idempotency_key text, p_expected_active_minor bigint, p_recovery_minor bigint)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  o public.orders%rowtype;
  el jsonb;
  res jsonb;
  rid uuid := gen_random_uuid();
  replay uuid;
  today date := private.qatar_today();
  rdate date;
  ref text;
  amt bigint;
  item jsonb;
  status_now text;
  eff boolean;
  loy text;
  first_day date;
begin
  perform private.require_permission('refunds.manage');
  if p_recovery_minor is not null and (p_recovery_minor < 0 or p_recovery_minor > 10000000000) then
    raise exception 'the recoverable product cost must be an amount of QAR from 0 upward (leave it empty if you have not decided)' using errcode = '22023';
  end if;
  if p_method is null or p_method not in ('cash', 'fawran', 'bank_transfer', 'card', 'other') then
    raise exception 'choose how the money is, or will be, returned' using errcode = '22023';
  end if;
  if p_reason is null or char_length(btrim(p_reason)) not between 3 and 500 then
    raise exception 'give a reason for the refund (3 to 500 characters)' using errcode = '22023';
  end if;
  if p_notes is not null and char_length(p_notes) > 1000 then
    raise exception 'the internal note is too long (1000 characters at most)' using errcode = '22023';
  end if;
  if p_reference is not null and char_length(btrim(p_reference)) > 120 then
    raise exception 'the transaction reference is too long (120 characters at most)' using errcode = '22023';
  end if;
  if coalesce(p_loyalty, 'leave') not in ('apply', 'leave') then
    raise exception 'the loyalty choice is apply or leave' using errcode = '22023';
  end if;
  if p_expected_active_minor is null and private.via_gateway() then
    raise exception 'the refunds already recorded on the order must be supplied; reload the page and try again' using errcode = '22023';
  end if;
  rdate := coalesce(p_refund_date, today);
  if rdate > today then
    raise exception 'a refund cannot be dated in the future' using errcode = '22023';
  end if;

  replay := private.idempotency_claim('refund.create', p_idempotency_key,
    jsonb_build_object('order_id', p_order_id, 'scope', p_scope, 'items', p_items, 'amount_minor', p_amount_minor, 'method', p_method, 'refund_date', p_refund_date,
                       'reason', p_reason, 'notes', p_notes, 'reference', p_reference, 'issued', p_issued, 'loyalty', p_loyalty, 'expected', p_expected_active_minor)
                       || case when p_recovery_minor is not null then jsonb_build_object('recovery_minor', p_recovery_minor) else '{}'::jsonb end, rid);
  if replay is not null then
    return (select jsonb_build_object('refund_id', r.id, 'refund_ref', r.refund_ref, 'status', r.status, 'replayed', true) from public.order_refunds r where r.id = replay);
  end if;

  select * into o from public.orders where id = p_order_id for update;
  if not found then
    raise exception 'order not found' using errcode = 'P0002';
  end if;
  el := private.refund_eligibility(o.id);
  if p_expected_active_minor is not null and (el ->> 'active_minor')::bigint <> p_expected_active_minor then
    raise exception 'the refunds on this order changed while you were working (you saw QAR %, it is now QAR %); nothing was recorded. Reload the page and check them before recording again',
      to_char(p_expected_active_minor / 100.0, 'FM999999999999990.00'), to_char((el ->> 'active_minor')::bigint / 100.0, 'FM999999999999990.00') using errcode = 'M1K03';
  end if;
  res := private.refund_resolve(o.id, p_scope, p_items, p_amount_minor);
  if not (res ->> 'ok')::boolean then
    raise exception '%', res ->> 'error' using errcode = '55000';
  end if;
  amt := (res ->> 'amount_minor')::bigint;
  eff := (el ->> 'revenue_effect')::boolean;
  perform private.recovery_check(o.id, p_recovery_minor, null, eff);
  first_day := ((coalesce(o.completed_at, o.created_at)) at time zone 'Asia/Qatar')::date;
  if rdate < first_day then
    raise exception 'a refund cannot be dated before the order was %', case when o.completed_at is not null then 'completed' else 'placed' end using errcode = '22023';
  end if;
  status_now := case when coalesce(p_issued, false) then 'confirmed' else 'pending' end;

  ref := private.next_refund_ref();
  perform private.set_write_ctx(true);
  insert into public.order_refunds (id, refund_ref, order_id, customer_id, allocation, source, status, scope, amount_minor, method, refund_date, revenue_effect, reference, confirmed_at)
  values (rid, ref, o.id, o.customer_id, 'order', 'staff', status_now, p_scope, amt, p_method, rdate, eff, nullif(btrim(coalesce(p_reference, '')), ''),
          case when status_now = 'confirmed' then now() end);
  insert into private.order_refund_details (refund_id, reason, internal_notes, requested_by, confirmed_by)
  values (rid, btrim(p_reason), nullif(btrim(coalesce(p_notes, '')), ''), (select auth.uid()), case when status_now = 'confirmed' then (select auth.uid()) end);
  for item in select x from jsonb_array_elements(res -> 'items') x loop
    insert into public.order_refund_items (refund_id, item_id, quantity, line_minor)
    values (rid, (item ->> 'item_id')::uuid, (item ->> 'quantity')::integer, (item ->> 'line_minor')::bigint);
  end loop;
  insert into private.refund_loyalty (refund_id, status, intent)
  values (rid, case when eff then 'pending_review' else 'not_applicable' end, case when eff then coalesce(p_loyalty, 'leave') end);
  perform private.recovery_store(rid, o.id, p_recovery_minor, null, 'owner_entered', false, case when p_recovery_minor is null then 'not stated when the refund was recorded' else 'proposed when the refund was recorded' end);
  perform private.refund_event(rid, 'requested', null, 'pending', p_reason, jsonb_build_object('amount_minor', amt, 'method', p_method, 'scope', p_scope));
  if status_now = 'confirmed' then
    perform private.refund_event(rid, 'issued_on_record', 'pending', 'confirmed', 'recorded as already returned', jsonb_build_object('refund_date', rdate));
    if eff then
      if coalesce(p_loyalty, 'leave') = 'apply' then
        loy := private.refund_apply_loyalty(rid, p_reason);
      else
        update private.refund_loyalty set status = 'waived', note = 'points left unchanged by the owner', decided_by = (select auth.uid()), decided_at = now() where refund_id = rid;
        perform private.refund_event(rid, 'loyalty_waived', 'confirmed', 'confirmed', 'points left unchanged by the owner');
      end if;
    end if;
  end if;
  perform private.audit('refund.recorded', 'refund', rid::text, jsonb_build_object('order_id', o.id, 'refund_ref', ref, 'amount_minor', amt, 'status', status_now, 'method', p_method, 'scope', p_scope));
  perform private.set_write_ctx(false);
  return jsonb_build_object('refund_id', rid, 'refund_ref', ref, 'status', status_now, 'replayed', false, 'recovery_minor', p_recovery_minor);
end;
$$;

-- The earlier 13-argument form: exactly as before, with the recovery left blank (not stated).
create or replace function admin.create_refund(
  p_order_id uuid, p_scope text, p_items jsonb, p_amount_minor bigint, p_method text, p_refund_date date, p_reason text, p_notes text,
  p_reference text, p_issued boolean, p_loyalty text, p_idempotency_key text, p_expected_active_minor bigint)
returns jsonb
language sql
volatile
security definer
set search_path = ''
as $$
  select admin.create_refund(p_order_id, p_scope, p_items, p_amount_minor, p_method, p_refund_date, p_reason, p_notes, p_reference, p_issued, p_loyalty,
                             p_idempotency_key, p_expected_active_minor, null::bigint)
$$;

create or replace function admin.confirm_refund(p_refund_id uuid, p_issued_on date, p_method text, p_reference text, p_loyalty text, p_recovery_minor bigint, p_recovery_set boolean, p_idempotency_key text)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  r public.order_refunds%rowtype;
  o public.orders%rowtype;
  l private.refund_loyalty%rowtype;
  replay uuid;
  today date := private.qatar_today();
  d date := coalesce(p_issued_on, private.qatar_today());
  m text;
  eff text;
begin
  perform private.require_permission('refunds.manage');
  if coalesce(p_recovery_set, false) and p_recovery_minor is not null and (p_recovery_minor < 0 or p_recovery_minor > 10000000000) then
    raise exception 'the recoverable product cost must be an amount of QAR from 0 upward (leave it empty if you have not decided)' using errcode = '22023';
  end if;
  if p_method is not null and p_method not in ('cash', 'fawran', 'bank_transfer', 'card', 'other') then
    raise exception 'unknown refund method' using errcode = '22023';
  end if;
  if p_reference is not null and char_length(btrim(p_reference)) > 120 then
    raise exception 'the transaction reference is too long (120 characters at most)' using errcode = '22023';
  end if;
  if d > today then
    raise exception 'a refund cannot be dated in the future' using errcode = '22023';
  end if;
  replay := private.idempotency_claim('refund.confirm', p_idempotency_key,
    jsonb_build_object('refund_id', p_refund_id, 'issued_on', p_issued_on, 'method', p_method, 'reference', p_reference, 'loyalty', p_loyalty)
                       || case when coalesce(p_recovery_set, false) then jsonb_build_object('recovery_minor', p_recovery_minor, 'recovery_set', true) else '{}'::jsonb end, p_refund_id);
  if replay is not null then
    return (select jsonb_build_object('refund_id', x.id, 'refund_ref', x.refund_ref, 'status', x.status, 'replayed', true) from public.order_refunds x where x.id = replay);
  end if;
  select * into r from public.order_refunds where id = p_refund_id;
  if not found then
    raise exception 'refund not found' using errcode = 'P0002';
  end if;
  if r.order_id is not null then
    select * into o from public.orders where id = r.order_id for update;
  end if;
  select * into r from public.order_refunds where id = p_refund_id for update;
  if r.status <> 'pending' then
    raise exception 'only a pending refund can be confirmed (this one is %)', r.status using errcode = '55000';
  end if;
  if o.id is not null and d < ((coalesce(o.completed_at, o.created_at)) at time zone 'Asia/Qatar')::date then
    raise exception 'a refund cannot be dated before the order was %', case when o.completed_at is not null then 'completed' else 'placed' end using errcode = '22023';
  end if;
  m := coalesce(p_method, r.method);
  -- the recovery: what the owner states now (an amount, 0, or empty = not stated), or the proposal made when the refund was recorded. Either way it is checked
  -- again against the cost that is still recoverable, with the order locked, so it cannot slip past a refund confirmed a moment earlier.
  perform private.recovery_check(r.order_id, case when coalesce(p_recovery_set, false) then p_recovery_minor
                                                  else (select c.amount_minor from private.refund_cost_recoveries c where c.refund_id = r.id) end, r.id, r.revenue_effect);
  perform private.set_write_ctx(true);
  if coalesce(p_recovery_set, false) then
    perform private.recovery_store(r.id, r.order_id, p_recovery_minor, null, 'owner_entered', false, 'stated when the refund was confirmed');
  end if;
  update public.order_refunds set status = 'confirmed', confirmed_at = now(), status_changed_at = now(), refund_date = d, method = m,
         reference = coalesce(nullif(btrim(coalesce(p_reference, '')), ''), reference)
   where id = r.id;
  perform private.refund_event(r.id, 'confirmed', 'pending', 'confirmed', null, jsonb_build_object('refund_date', d, 'method', m));
  select * into l from private.refund_loyalty where refund_id = r.id;
  if r.revenue_effect and l.refund_id is not null then
    eff := coalesce(p_loyalty, l.intent, 'leave');
    if eff = 'apply' then
      perform private.refund_apply_loyalty(r.id, 'applied when the refund was confirmed');
    else
      update private.refund_loyalty set status = 'waived', note = 'points left unchanged by the owner', decided_by = (select auth.uid()), decided_at = now() where refund_id = r.id;
      perform private.refund_event(r.id, 'loyalty_waived', 'confirmed', 'confirmed', 'points left unchanged by the owner');
    end if;
  end if;
  perform private.audit('refund.confirmed', 'refund', r.id::text, jsonb_build_object('refund_ref', r.refund_ref, 'amount_minor', r.amount_minor, 'method', m, 'refund_date', d));
  perform private.set_write_ctx(false);
  return jsonb_build_object('refund_id', r.id, 'refund_ref', r.refund_ref, 'status', 'confirmed', 'replayed', false);
end;
$$;

-- The earlier 6-argument form: exactly as before; the recovery proposed when the refund was recorded (if any) is kept as it is.
create or replace function admin.confirm_refund(p_refund_id uuid, p_issued_on date, p_method text, p_reference text, p_loyalty text, p_idempotency_key text)
returns jsonb
language sql
volatile
security definer
set search_path = ''
as $$
  select admin.confirm_refund(p_refund_id, p_issued_on, p_method, p_reference, p_loyalty, null::bigint, false, p_idempotency_key)
$$;

create or replace function admin.cancel_refund(p_refund_id uuid, p_reason text, p_failed boolean, p_idempotency_key text)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  r public.order_refunds%rowtype;
  replay uuid;
  to_status text := case when coalesce(p_failed, false) then 'failed' else 'cancelled' end;
begin
  perform private.require_permission('refunds.manage');
  if p_reason is null or char_length(btrim(p_reason)) not between 3 and 500 then
    raise exception 'give a reason (3 to 500 characters)' using errcode = '22023';
  end if;
  replay := private.idempotency_claim('refund.cancel', p_idempotency_key, jsonb_build_object('refund_id', p_refund_id, 'reason', p_reason, 'failed', p_failed), p_refund_id);
  if replay is not null then
    return (select jsonb_build_object('refund_id', x.id, 'refund_ref', x.refund_ref, 'status', x.status, 'replayed', true) from public.order_refunds x where x.id = replay);
  end if;
  perform 1 from public.orders where id = (select order_id from public.order_refunds where id = p_refund_id) for update;
  select * into r from public.order_refunds where id = p_refund_id for update;
  if not found then
    raise exception 'refund not found' using errcode = 'P0002';
  end if;
  if r.status <> 'pending' then
    raise exception 'only a pending refund can be cancelled (this one is %); a confirmed refund recorded in error is corrected instead', r.status using errcode = '55000';
  end if;
  perform private.set_write_ctx(true);
  update public.order_refunds set status = to_status, status_changed_at = now() where id = r.id;
  update private.refund_loyalty set status = 'not_applicable', note = 'the refund did not happen' where refund_id = r.id;
  perform private.recovery_release_event(r.id, 'the refund was ' || to_status || ': its proposed recovery counts for nothing');
  perform private.refund_event(r.id, to_status, 'pending', to_status, p_reason);
  perform private.audit('refund.' || to_status, 'refund', r.id::text, jsonb_build_object('refund_ref', r.refund_ref, 'amount_minor', r.amount_minor));
  perform private.set_write_ctx(false);
  return jsonb_build_object('refund_id', r.id, 'refund_ref', r.refund_ref, 'status', to_status, 'replayed', false);
end;
$$;
create or replace function admin.correct_refund(p_refund_id uuid, p_reason text, p_idempotency_key text)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  r public.order_refunds%rowtype;
  o public.orders%rowtype;
  l private.refund_loyalty%rowtype;
  replay uuid;
  eid uuid;
  uid uuid := (select auth.uid());
begin
  perform private.require_permission('refunds.manage');
  if p_reason is null or char_length(btrim(p_reason)) not between 3 and 500 then
    raise exception 'give the reason for the correction (3 to 500 characters)' using errcode = '22023';
  end if;
  replay := private.idempotency_claim('refund.correct', p_idempotency_key, jsonb_build_object('refund_id', p_refund_id, 'reason', p_reason), p_refund_id);
  if replay is not null then
    return (select jsonb_build_object('refund_id', x.id, 'refund_ref', x.refund_ref, 'status', x.status, 'replayed', true) from public.order_refunds x where x.id = replay);
  end if;
  perform 1 from public.orders where id = (select order_id from public.order_refunds where id = p_refund_id) for update;
  select * into r from public.order_refunds where id = p_refund_id for update;
  if not found then
    raise exception 'refund not found' using errcode = 'P0002';
  end if;
  if r.status <> 'confirmed' then
    raise exception 'only a confirmed refund can be corrected (this one is %)', r.status using errcode = '55000';
  end if;
  perform private.set_write_ctx(true);
  update public.order_refunds set status = 'corrected', status_changed_at = now() where id = r.id;
  select * into l from private.refund_loyalty where refund_id = r.id for update;
  if l.status = 'applied' then
    select * into o from public.orders where id = r.order_id;
    insert into public.loyalty_ledger (customer_id, order_id, entry_type, points, description)
    values (o.customer_id, o.id, 'adjustment', l.points_applied, 'Points restored after a refund on order ' || o.order_ref || ' was corrected') returning id into eid;
    insert into private.loyalty_entry_reasons (entry_id, reason, recorded_by) values (eid, left('Refund ' || r.refund_ref || ' corrected: ' || btrim(p_reason), 500), uid);
    update private.refund_loyalty set status = 'reversed', reversal_entry_id = eid, decided_by = uid, decided_at = now() where refund_id = r.id;
    perform private.refund_event(r.id, 'loyalty_reversed', 'confirmed', 'corrected', p_reason, jsonb_build_object('points', l.points_applied, 'ledger_entry', eid));
  elsif l.refund_id is not null then
    update private.refund_loyalty set status = 'not_applicable', note = 'the refund was corrected' where refund_id = r.id and status <> 'not_applicable';
  end if;
  perform private.recovery_release_event(r.id, 'the refund was corrected: its recovery no longer counts');
  perform private.refund_event(r.id, 'corrected', 'confirmed', 'corrected', p_reason);
  perform private.audit('refund.corrected', 'refund', r.id::text, jsonb_build_object('refund_ref', r.refund_ref, 'amount_minor', r.amount_minor));
  perform private.set_write_ctx(false);
  return jsonb_build_object('refund_id', r.id, 'refund_ref', r.refund_ref, 'status', 'corrected', 'replayed', false);
end;
$$;
create or replace function admin.allocate_historical_refund(p_refund_id uuid, p_order_id uuid, p_reason text)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  r public.order_refunds%rowtype;
  o public.orders%rowtype;
  el jsonb;
  has_award boolean;
begin
  perform private.require_permission('refunds.manage');
  if p_reason is null or char_length(btrim(p_reason)) not between 3 and 500 then
    raise exception 'say how you know this refund belongs to that order (3 to 500 characters)' using errcode = '22023';
  end if;
  select * into o from public.orders where id = p_order_id for update;
  if not found then
    raise exception 'order not found' using errcode = 'P0002';
  end if;
  select * into r from public.order_refunds where id = p_refund_id for update;
  if not found then
    raise exception 'refund not found' using errcode = 'P0002';
  end if;
  if r.allocation <> 'unallocated' or r.status <> 'confirmed' then
    raise exception 'only a confirmed, unallocated historical refund can be tied to an order' using errcode = '55000';
  end if;
  if not exists (select 1 from private.order_completions where order_id = o.id) then
    raise exception 'a historical refund can only be tied to an order whose revenue is recognised (a completed order)' using errcode = '55000';
  end if;
  el := private.refund_eligibility(o.id);
  if (el ->> 'basis') is null or not coalesce((el ->> 'revenue_effect')::boolean, false) then
    raise exception '%', coalesce(el ->> 'reason', 'this order cannot take that refund') using errcode = '55000';
  end if;
  if r.amount_minor > coalesce((el ->> 'ceiling_minor')::bigint, 0) - (el ->> 'active_minor')::bigint
     or r.amount_minor > coalesce((el ->> 'revenue_minor')::bigint, 0) - coalesce((select sum(x.amount_minor) from public.order_refunds x where x.order_id = o.id and x.status in ('pending', 'confirmed') and x.revenue_effect), 0) then
    raise exception 'this refund (%) is more than can still be refunded on that order', private.qar_text(r.amount_minor) using errcode = '55000';
  end if;
  perform private.recovery_check(o.id, (select c.amount_minor from private.refund_cost_recoveries c where c.refund_id = r.id), r.id, true);
  perform private.set_write_ctx(true);
  update private.refund_cost_recoveries set order_id = o.id, revision = revision + 1, updated_by = (select auth.uid()), updated_at = now() where refund_id = r.id;
  update public.order_refunds set order_id = o.id, customer_id = o.customer_id, allocation = 'order', status_changed_at = now() where id = r.id;
  has_award := exists (select 1 from public.loyalty_ledger l where l.order_id = o.id and l.entry_type = 'award');
  update private.refund_loyalty set status = case when has_award then 'pending_review' else 'not_applicable' end where refund_id = r.id;
  perform private.refund_event(r.id, 'allocated', 'confirmed', 'confirmed', p_reason, jsonb_build_object('order_id', o.id, 'order_ref', o.order_ref));
  perform private.audit('refund.allocated', 'refund', r.id::text, jsonb_build_object('refund_ref', r.refund_ref, 'order_id', o.id));
  perform private.set_write_ctx(false);
  return jsonb_build_object('refund_id', r.id, 'refund_ref', r.refund_ref, 'order_id', o.id, 'order_ref', o.order_ref);
end;
$$;
create or replace function admin.refund_preview(p_order_id uuid, p_scope text default 'full', p_items jsonb default null, p_amount_minor bigint default null)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  o public.orders%rowtype;
  cu public.customers%rowtype;
  el jsonb;
  res jsonb;
  amt bigint;
  c private.order_completions%rowtype;
begin
  perform private.require_permission('refunds.read');
  select * into o from public.orders where id = p_order_id;
  if not found then
    raise exception 'order not found' using errcode = 'P0002';
  end if;
  select * into cu from public.customers where id = o.customer_id;
  select * into c from private.order_completions where order_id = o.id;
  el := private.refund_eligibility(o.id);
  res := private.refund_resolve(o.id, p_scope, p_items, p_amount_minor);
  amt := case when (res ->> 'ok')::boolean then (res ->> 'amount_minor')::bigint end;
  return jsonb_build_object(
    'order', jsonb_build_object('id', o.id, 'order_ref', o.order_ref, 'status', o.status, 'origin', o.origin, 'total_minor', o.total_minor, 'discount_minor', o.discount_minor,
                                'loyalty_credit_minor', o.loyalty_credit_minor, 'net_payable_minor', o.net_payable_minor, 'amount_paid_minor', o.amount_paid_minor,
                                'recognised_revenue_minor', c.net_revenue_minor, 'customer_name', cu.full_name, 'customer_code', cu.customer_code),
    'eligibility', el, 'resolved', res, 'items', private.refund_items_view(o.id),
    'financial', case when amt is null then null else jsonb_build_object(
      'amount_minor', amt, 'revenue_effect', (el ->> 'revenue_effect')::boolean,
      'net_revenue_before_minor', c.net_revenue_minor - (el ->> 'confirmed_minor')::bigint,
      'net_revenue_after_minor', case when (el ->> 'revenue_effect')::boolean then c.net_revenue_minor - (el ->> 'confirmed_minor')::bigint - amt end,
      'refunded_after_minor', (el ->> 'active_minor')::bigint + amt,
      'remaining_after_minor', (el ->> 'remaining_minor')::bigint - amt,
      'note', 'Recording a refund does not transfer money. The original order amount, its payments, its items and its direct costs do not change.') end,
    'loyalty', case when amt is null then null else private.refund_loyalty_plan(o.id, case when (el ->> 'revenue_effect')::boolean then amt else 0 end) end,
    'recovery', jsonb_build_object('headroom', private.recovery_headroom(o.id, null), 'allowed', coalesce((el ->> 'revenue_effect')::boolean, false),
                                   'financials', private.order_refund_financials(o.id),
                                   'item_cost_reference_minor', (select case when count(*) > 0 and count(*) = count(ic.item_id) and bool_and(ic.cost_currency = 'QAR')
                                                                         then sum(ic.supplier_cost_minor * x.quantity / greatest(i.quantity, 1)) end
                                                                 from jsonb_to_recordset(coalesce(res -> 'items', '[]'::jsonb)) as x(item_id uuid, quantity integer)
                                                                 join public.order_items i on i.id = x.item_id left join private.order_item_costs ic on ic.item_id = i.id)));
end;
$$;
create or replace function admin.get_order_refunds(p_order_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  o public.orders%rowtype;
begin
  perform private.require_permission('refunds.read');
  select * into o from public.orders where id = p_order_id;
  if not found then
    raise exception 'order not found' using errcode = 'P0002';
  end if;
  return jsonb_build_object(
    'order_id', o.id, 'order_ref', o.order_ref, 'eligibility', private.refund_eligibility(o.id), 'items', private.refund_items_view(o.id),
    'financials', private.order_refund_financials(o.id), 'recovery_headroom', private.recovery_headroom(o.id, null),
    'refunds', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', r.id, 'refund_ref', r.refund_ref, 'status', r.status, 'scope', r.scope, 'amount_minor', r.amount_minor, 'method', r.method, 'refund_date', r.refund_date,
        'revenue_effect', r.revenue_effect, 'reference', r.reference, 'source', r.source, 'created_at', r.created_at, 'confirmed_at', r.confirmed_at,
        'reason', d.reason, 'loyalty_status', l.status, 'loyalty_points', l.points_applied, 'loyalty_proposed', l.points_proposed,
        'recovery_minor', rc.amount_minor, 'recovery_stated', rc.amount_minor is not null, 'recovery_effective_date', coalesce(rc.effective_date, r.refund_date),
        'recovery_recognised', r.status = 'confirmed' and rc.amount_minor is not null) order by r.created_at, r.id)
      from public.order_refunds r
      left join private.order_refund_details d on d.refund_id = r.id
      left join private.refund_loyalty l on l.refund_id = r.id
      left join private.refund_cost_recoveries rc on rc.refund_id = r.id
      where r.order_id = o.id), '[]'::jsonb));
end;
$$;
create or replace function admin.refund_summaries(p_order_ids uuid[])
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  perform private.require_permission('refunds.read');
  if p_order_ids is null or cardinality(p_order_ids) > 500 then
    raise exception 'between 0 and 500 orders at a time' using errcode = '22023';
  end if;
  return coalesce((
    select jsonb_object_agg(x.order_id::text, jsonb_build_object(
      'refund_status', x.el ->> 'refund_status', 'confirmed_minor', (x.el ->> 'confirmed_minor')::bigint, 'pending_minor', (x.el ->> 'pending_minor')::bigint,
      'remaining_minor', (x.el ->> 'remaining_minor')::bigint, 'eligible', (x.el ->> 'eligible')::boolean,
      'financials', private.order_refund_financials(x.order_id)))
    from (select o.id as order_id, private.refund_eligibility(o.id) as el from public.orders o where o.id = any(p_order_ids)) x), '{}'::jsonb);
end;
$$;
create or replace function admin.get_refund(p_refund_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  r public.order_refunds%rowtype;
  o public.orders%rowtype;
  cu public.customers%rowtype;
begin
  perform private.require_permission('refunds.read');
  select * into r from public.order_refunds where id = p_refund_id;
  if not found then
    raise exception 'refund not found' using errcode = 'P0002';
  end if;
  select * into o from public.orders where id = r.order_id;
  select * into cu from public.customers where id = r.customer_id;
  return jsonb_build_object(
    'refund', to_jsonb(r),
    'details', (select to_jsonb(d) - 'refund_id' from private.order_refund_details d where d.refund_id = r.id),
    'items', coalesce((select jsonb_agg(jsonb_build_object('item_id', ri.item_id, 'quantity', ri.quantity, 'line_minor', ri.line_minor, 'description', i.description) order by i.position)
                       from public.order_refund_items ri join public.order_items i on i.id = ri.item_id where ri.refund_id = r.id), '[]'::jsonb),
    'events', coalesce((select jsonb_agg(jsonb_build_object('event', e.event, 'from_status', e.from_status, 'to_status', e.to_status, 'reason', e.reason, 'at', e.at, 'details', e.details) order by e.id)
                        from private.order_refund_events e where e.refund_id = r.id), '[]'::jsonb),
    'loyalty', (select to_jsonb(l) - 'refund_id' from private.refund_loyalty l where l.refund_id = r.id),
    'recovery', (select jsonb_build_object('amount_minor', c.amount_minor, 'stated', c.amount_minor is not null, 'effective_date', coalesce(c.effective_date, r.refund_date),
                                           'own_date', c.effective_date is not null, 'basis', c.basis, 'verified', c.verified, 'note', c.note, 'revision', c.revision,
                                           'state', case when r.status = 'confirmed' and c.amount_minor is not null then 'recognised' when r.status = 'pending' and c.amount_minor is not null then 'proposed'
                                                         when c.amount_minor is null then 'not_stated' else 'not_recognised' end)
                 from private.refund_cost_recoveries c where c.refund_id = r.id),
    'recovery_headroom', case when r.order_id is not null then private.recovery_headroom(r.order_id, r.id) end,
    'financials', case when r.order_id is not null then private.order_refund_financials(r.order_id) end,
    'loyalty_plan', case when r.status in ('pending', 'confirmed') and r.order_id is not null
                         then private.refund_loyalty_plan(r.order_id, 0) end,
    'order', case when o.id is null then null else jsonb_build_object('id', o.id, 'order_ref', o.order_ref, 'status', o.status, 'origin', o.origin, 'total_minor', o.total_minor,
                                'net_payable_minor', o.net_payable_minor, 'amount_paid_minor', o.amount_paid_minor) end,
    'customer', case when cu.id is null then null else jsonb_build_object('id', cu.id, 'customer_code', cu.customer_code, 'full_name', cu.full_name) end,
    'provenance', (select jsonb_build_object('batch_id', p.batch_id, 'source_row_number', p.source_row_number, 'imported_at', p.imported_at,
                                              'customer_name', ir.customer_name, 'file_date', ir.happened_on)
                   from private.refund_import_provenance p join private.historical_import_rows ir on ir.id = p.row_id where p.refund_id = r.id),
    'eligibility', case when r.order_id is not null then private.refund_eligibility(r.order_id) end);
end;
$$;
create or replace function admin.list_refunds(p_search text default null, p_status text default null, p_method text default null, p_from date default null,
                                              p_to date default null, p_scope text default null, p_limit integer default 25, p_offset integer default 0)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  q text := nullif(btrim(coalesce(p_search, '')), '');
  total bigint;
  totals jsonb;
  matched uuid[];
begin
  perform private.require_permission('refunds.read');
  p_limit := least(greatest(coalesce(p_limit, 25), 1), 100);
  p_offset := greatest(coalesce(p_offset, 0), 0);
  if p_status is not null and p_status not in ('pending', 'confirmed', 'cancelled', 'failed', 'corrected', 'unallocated') then
    raise exception 'unknown status' using errcode = '22023';
  end if;
  if p_method is not null and p_method not in ('cash', 'fawran', 'bank_transfer', 'card', 'other') then
    raise exception 'unknown method' using errcode = '22023';
  end if;
  if p_scope is not null and p_scope not in ('full', 'partial') then
    raise exception 'unknown refund kind' using errcode = '22023';
  end if;
  -- The ids that match, kept in a plain array (this function only reads, so it is stable and creates nothing).
  select coalesce(array_agg(m.id), '{}'::uuid[]) into matched from (
    select r.id from public.order_refunds r
    left join public.orders o on o.id = r.order_id
    left join public.customers cu on cu.id = r.customer_id
    left join private.refund_import_provenance pv on pv.refund_id = r.id
    left join private.historical_import_rows ir on ir.id = pv.row_id
    where (p_status is null or (p_status = 'unallocated' and r.allocation = 'unallocated') or (p_status <> 'unallocated' and r.status = p_status))
      and (p_method is null or r.method = p_method) and (p_scope is null or (r.allocation = 'order' and r.scope = p_scope))
      and (p_from is null or r.refund_date >= p_from) and (p_to is null or r.refund_date <= p_to)
      and (q is null or r.refund_ref ilike '%' || q || '%' or o.order_ref ilike '%' || q || '%' or cu.full_name ilike '%' || q || '%'
           or cu.customer_code ilike '%' || q || '%' or ir.customer_name ilike '%' || q || '%'
           or (regexp_replace(q, '[^0-9]', '', 'g') <> '' and regexp_replace(coalesce(cu.phone, ir.phone, ''), '[^0-9]', '', 'g') like '%' || regexp_replace(q, '[^0-9]', '', 'g') || '%'))) m;
  total := cardinality(matched);
  select jsonb_build_object(
      'count', count(*), 'confirmed_minor', coalesce(sum(r.amount_minor) filter (where r.status = 'confirmed'), 0),
      'confirmed_count', count(*) filter (where r.status = 'confirmed'),
      'pending_minor', coalesce(sum(r.amount_minor) filter (where r.status = 'pending'), 0), 'pending_count', count(*) filter (where r.status = 'pending'),
      'unallocated_minor', coalesce(sum(r.amount_minor) filter (where r.status = 'confirmed' and r.allocation = 'unallocated'), 0),
      'unallocated_count', count(*) filter (where r.status = 'confirmed' and r.allocation = 'unallocated'),
      'full_count', count(*) filter (where r.status = 'confirmed' and r.scope = 'full'), 'partial_count', count(*) filter (where r.status = 'confirmed' and r.scope = 'partial'),
      'recovered_minor', coalesce(sum(rc.amount_minor) filter (where r.status = 'confirmed' and r.revenue_effect), 0),
      'proposed_recovery_minor', coalesce(sum(rc.amount_minor) filter (where r.status = 'pending'), 0))
    into totals from public.order_refunds r left join private.refund_cost_recoveries rc on rc.refund_id = r.id where r.id = any(matched);
  return jsonb_build_object('total', total, 'limit', p_limit, 'offset', p_offset, 'totals', totals,
    'rows', coalesce((
      select jsonb_agg(row_to_json(z)::jsonb order by z.refund_date desc, z.created_at desc, z.id)
      from (
        select r.id, r.refund_ref, r.status, r.scope, r.allocation, r.source, r.amount_minor, r.method, r.refund_date, r.revenue_effect, r.reference, r.created_at,
               o.id as order_id, o.order_ref, o.total_minor as order_total_minor, cu.id as customer_id, cu.full_name as customer_name, cu.customer_code,
               ir.customer_name as import_customer_name, l.status as loyalty_status,
               rc.amount_minor as recovery_minor, rc.amount_minor is not null as recovery_stated,
               case when r.status = 'confirmed' and rc.amount_minor is not null then 'recognised' when r.status = 'pending' and rc.amount_minor is not null then 'proposed'
                    when rc.amount_minor is null then 'not_stated' else 'not_recognised' end as recovery_state
        from public.order_refunds r
        left join public.orders o on o.id = r.order_id
        left join public.customers cu on cu.id = r.customer_id
        left join private.refund_import_provenance pv on pv.refund_id = r.id
        left join private.historical_import_rows ir on ir.id = pv.row_id
        left join private.refund_loyalty l on l.refund_id = r.id
        left join private.refund_cost_recoveries rc on rc.refund_id = r.id
        where r.id = any(matched)
        order by r.refund_date desc, r.created_at desc, r.id limit p_limit offset p_offset) z), '[]'::jsonb));
end;
$$;
create or replace function admin.customer_refunds(p_customer_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  perform private.require_permission('refunds.read');
  perform private.require_permission('customers.read');
  if not exists (select 1 from public.customers where id = p_customer_id) then
    raise exception 'customer not found' using errcode = 'P0002';
  end if;
  return jsonb_build_object(
    'purchases_minor', coalesce((select sum(c.net_revenue_minor) from private.order_completions c join public.orders o on o.id = c.order_id where o.customer_id = p_customer_id), 0),
    'refunded_minor', coalesce((select sum(r.amount_minor) from public.order_refunds r where r.customer_id = p_customer_id and r.status = 'confirmed' and r.revenue_effect), 0),
    'cash_refunded_minor', coalesce((select sum(r.amount_minor) from public.order_refunds r where r.customer_id = p_customer_id and r.status = 'confirmed'), 0),
    'pending_minor', coalesce((select sum(r.amount_minor) from public.order_refunds r where r.customer_id = p_customer_id and r.status = 'pending'), 0),
    'recovered_minor', coalesce((select sum(c.amount_minor) from private.refund_cost_recoveries c join public.order_refunds r on r.id = c.refund_id
                                  where r.customer_id = p_customer_id and r.status = 'confirmed' and r.revenue_effect), 0),
    'net_spending_minor', coalesce((select sum(c.net_revenue_minor) from private.order_completions c join public.orders o on o.id = c.order_id where o.customer_id = p_customer_id), 0)
                          - coalesce((select sum(r.amount_minor) from public.order_refunds r where r.customer_id = p_customer_id and r.status = 'confirmed' and r.revenue_effect), 0),
    'refunds', coalesce((
      select jsonb_agg(jsonb_build_object('id', r.id, 'refund_ref', r.refund_ref, 'order_id', r.order_id, 'order_ref', o.order_ref, 'status', r.status, 'scope', r.scope,
                                          'amount_minor', r.amount_minor, 'method', r.method, 'refund_date', r.refund_date,
                                          'recovery_minor', (select c.amount_minor from private.refund_cost_recoveries c where c.refund_id = r.id)) order by r.refund_date desc, r.created_at desc)
      from public.order_refunds r join public.orders o on o.id = r.order_id where r.customer_id = p_customer_id), '[]'::jsonb));
end;
$$;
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
                when s.kind = 'refund' and s.recovery is null then concat_ws('|', 'rf1', s.name_key, s.phone_key, s.happened_on, s.refund, s.refund_ref)
                when s.kind = 'refund' then concat_ws('|', 'rf2', s.name_key, s.phone_key, s.happened_on, s.refund, s.refund_ref, s.recovery)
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
create or replace function private.hist_check_row(e jsonb, p_today date)
returns void
language plpgsql
immutable
set search_path = ''
as $$
declare
  k text := e ->> 'kind';
  nm text := e ->> 'customer_name';
  nk text := coalesce(e ->> 'name_key', '');
  ph text := e ->> 'phone';
  pk text := coalesce(e ->> 'phone_key', '');
  d date;
  v jsonb;
  f text;
  i jsonb;
begin
  if jsonb_typeof(e) <> 'object' or (e ->> 'row_number') !~ '^[0-9]{1,6}$' or (e ->> 'row_number')::integer < 2 then
    raise exception 'a row has no valid row number' using errcode = '22023';
  end if;
  if k is null or k not in ('purchase', 'refund', 'ad_expense', 'invalid_summary', 'invalid') then
    raise exception 'row %: unknown kind', e ->> 'row_number' using errcode = '22023';
  end if;
  if nm is not null and (char_length(nm) not between 1 and 120 or nm ~ '[\x00-\x1f\x7f]') then
    raise exception 'row %: the customer name is not valid', e ->> 'row_number' using errcode = '22023';
  end if;
  if char_length(nk) > 160 or nk ~ '[|\x00-\x1f]' then
    raise exception 'row %: the name key is not valid', e ->> 'row_number' using errcode = '22023';
  end if;
  if ph is null then
    if pk <> '' then
      raise exception 'row %: a phone key without a phone number', e ->> 'row_number' using errcode = '22023';
    end if;
  elsif ph !~ '^\+[0-9]{7,15}$' or pk <> regexp_replace(ph, '[^0-9]', '', 'g') or private.hist_phone_key(ph) is distinct from pk then
    raise exception 'row %: the phone number is not valid', e ->> 'row_number' using errcode = '22023';
  end if;
  if e ->> 'happened_on' is not null then
    if (e ->> 'happened_on') !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' then
      raise exception 'row %: the date is not valid', e ->> 'row_number' using errcode = '22023';
    end if;
    d := (e ->> 'happened_on')::date;
    if d < date '2020-01-01' or d > p_today then
      raise exception 'row %: the date must be between 2020 and today (Qatar)', e ->> 'row_number' using errcode = '22023';
    end if;
  end if;
  foreach f in array array['revenue_minor', 'cost_minor', 'profit_minor', 'refund_minor', 'recovery_minor'] loop
    v := e -> f;
    if v is not null and jsonb_typeof(v) <> 'null' then
      if jsonb_typeof(v) <> 'number' or (v #>> '{}') !~ '^-?[0-9]{1,11}$' then
        raise exception 'row %: % must be a whole number of minor units', e ->> 'row_number', f using errcode = '22023';
      end if;
    end if;
  end loop;
  if k = 'purchase' then
    if nm is null or nk = '' or d is null or (e ->> 'revenue_minor') is null or (e ->> 'revenue_minor')::bigint <= 0 then
      raise exception 'row %: a purchase needs a name, a date and a revenue above zero', e ->> 'row_number' using errcode = '22023';
    end if;
    if (e ->> 'cost_minor') is not null and (e ->> 'cost_minor')::bigint < 0 then
      raise exception 'row %: a cost cannot be negative', e ->> 'row_number' using errcode = '22023';
    end if;
    if (e ->> 'cost_minor') is not null and (e ->> 'profit_minor') is not null
       and (e ->> 'profit_minor')::bigint <> (e ->> 'revenue_minor')::bigint - (e ->> 'cost_minor')::bigint then
      raise exception 'row %: the profit is not revenue minus cost', e ->> 'row_number' using errcode = '22023';
    end if;
  end if;
  if k = 'refund' then
    if nm is null or nk = '' or d is null or (e ->> 'refund_minor') is null or (e ->> 'refund_minor')::bigint <= 0 or (e ->> 'refund_minor')::bigint > 10000000000 then
      raise exception 'row %: a refund needs a name, a date and a refund amount above zero', e ->> 'row_number' using errcode = '22023';
    end if;
    if coalesce((e ->> 'revenue_minor')::bigint, 0) <> 0 or (e ->> 'cost_minor') is not null or (e ->> 'profit_minor') is not null then
      raise exception 'row %: a refund row carries no sales revenue, cost or profit', e ->> 'row_number' using errcode = '22023';
    end if;
    if (e ->> 'recovery_minor') is not null and ((e ->> 'recovery_minor')::bigint < 0 or (e ->> 'recovery_minor')::bigint > 10000000000) then
      raise exception 'row %: the recovered cost must be an amount from 0 upward', e ->> 'row_number' using errcode = '22023';
    end if;
    if coalesce(e ->> 'refund_source', '') not in ('refund_column', 'revenue', 'cost', 'profit', 'owner') then
      raise exception 'row %: say which column the refund amount was read from', e ->> 'row_number' using errcode = '22023';
    end if;
    if char_length(coalesce(e ->> 'refund_reference', '')) > 60 or coalesce(e ->> 'refund_reference', '') ~ '[\x00-\x1f\x7f|]'
       or char_length(coalesce(e ->> 'refund_note', '')) > 200 or coalesce(e ->> 'refund_note', '') ~ '[\x00-\x1f\x7f]' then
      raise exception 'row %: the refund reference or note is not valid', e ->> 'row_number' using errcode = '22023';
    end if;
  elsif (e ->> 'refund_minor') is not null or (e ->> 'recovery_minor') is not null then
    raise exception 'row %: only a refund row has a refund amount or a recovered cost', e ->> 'row_number' using errcode = '22023';
  end if;
  if k = 'ad_expense' and ((e ->> 'cost_minor') is null or (e ->> 'cost_minor')::bigint < 0 or coalesce((e ->> 'revenue_minor')::bigint, 0) <> 0) then
    raise exception 'row %: an advertising expense needs a cost and no revenue', e ->> 'row_number' using errcode = '22023';
  end if;
  if coalesce(jsonb_typeof(e -> 'issues'), 'array') <> 'array' or jsonb_array_length(coalesce(e -> 'issues', '[]'::jsonb)) > 40 then
    raise exception 'row %: the issues are not valid', e ->> 'row_number' using errcode = '22023';
  end if;
  for i in select x from jsonb_array_elements(coalesce(e -> 'issues', '[]'::jsonb)) x loop
    if jsonb_typeof(i) <> 'object' or (i ->> 'severity') not in ('error', 'warning', 'info') or coalesce(i ->> 'code', '') = '' then
      raise exception 'row %: an issue is not valid', e ->> 'row_number' using errcode = '22023';
    end if;
  end loop;
  if k in ('purchase', 'refund') and exists (select 1 from jsonb_array_elements(coalesce(e -> 'issues', '[]'::jsonb)) x where x ->> 'severity' = 'error') then
    raise exception 'row %: a purchase or refund with an error is not importable; send it as invalid', e ->> 'row_number' using errcode = '22023';
  end if;
  if coalesce(jsonb_typeof(e -> 'attachments'), 'array') <> 'array' or jsonb_array_length(coalesce(e -> 'attachments', '[]'::jsonb)) > 20 then
    raise exception 'row %: too many attachment references', e ->> 'row_number' using errcode = '22023';
  end if;
  for i in select x from jsonb_array_elements(coalesce(e -> 'attachments', '[]'::jsonb)) x loop
    if jsonb_typeof(i) <> 'object' or char_length(coalesce(i ->> 'file_name', '')) not between 1 and 120 or (i ->> 'file_name') ~ '[\x00-\x1f\x7f/\\]'
       or coalesce(i ->> 'ext', '') not in ('pdf', 'png', 'other')
       or (i ->> 'ref' is not null and ((i ->> 'ref') !~ '^https://' or char_length(i ->> 'ref') > 2000))
       or char_length(coalesce(i ->> 'host', '')) > 255 then
      raise exception 'row %: an attachment reference is not valid', e ->> 'row_number' using errcode = '22023';
    end if;
  end loop;
end;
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
           case when r.refund_recovery_file_minor is null
                then concat_ws('|', 'rf1', r.name_key, r.phone_key, to_char(r.happened_on, 'YYYY-MM-DD'), r.refund_minor::text, coalesce(nullif(btrim(r.refund_reference), ''), '-'))
                else concat_ws('|', 'rf2', r.name_key, r.phone_key, to_char(r.happened_on, 'YYYY-MM-DD'), r.refund_minor::text, coalesce(nullif(btrim(r.refund_reference), ''), '-'), r.refund_recovery_file_minor::text) end as base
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
create or replace function admin.hist_stage_batch(p_payload jsonb)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  opts jsonb;
  rows_in jsonb;
  n integer;
  rate integer;
  chash text;
  b private.historical_import_batches%rowtype;
  bid uuid := gen_random_uuid();
  today date := private.qatar_today();
  e jsonb;
begin
  perform private.require_permission('import.manage');
  perform pg_advisory_xact_lock(727001);
  if p_payload is null or jsonb_typeof(p_payload) is distinct from 'object' or jsonb_typeof(p_payload -> 'rows') is distinct from 'array' then
    raise exception 'the import payload is not valid' using errcode = '22023';
  end if;
  rows_in := p_payload -> 'rows';
  opts := coalesce(p_payload -> 'options', '{}'::jsonb);
  n := jsonb_array_length(rows_in);
  if n < 1 or n > 2000 then
    raise exception 'an import needs between 1 and 2000 data rows' using errcode = '22023';
  end if;
  if (opts ->> 'date_format') is not null and (opts ->> 'date_format') not in ('iso', 'dmy', 'mdy') then
    raise exception 'unknown date format' using errcode = '22023';
  end if;
  if coalesce(jsonb_typeof(opts -> 'notes'), 'array') <> 'array' or jsonb_array_length(coalesce(opts -> 'notes', '[]'::jsonb)) > 40 then
    raise exception 'the notes are not valid' using errcode = '22023';
  end if;
  for e in select x from jsonb_array_elements(rows_in) x loop
    perform private.hist_check_row(e, today);
  end loop;
  if (select count(distinct (x ->> 'row_number')) from jsonb_array_elements(rows_in) x) <> n then
    raise exception 'two rows have the same row number' using errcode = '22023';
  end if;

  rate := (private.policy('loyalty.earn_rate') ->> 'qar_per_point_minor')::integer;
  if rate is null or rate < 1 then
    raise exception 'the loyalty earning policy is missing; the importer needs it to work out the points' using errcode = '55000';
  end if;

  -- The same content (whatever its row order) is the same batch: find it instead of making a second one.
  select encode(sha256(convert_to(string_agg(s.sig, E'\n' order by s.sig), 'UTF8')), 'hex') into chash from private.hist_signatures(rows_in) s;
  select * into b from private.historical_import_batches x where x.content_hash = chash and x.status in ('staged', 'committed') limit 1;
  if found then
    return jsonb_build_object('batch_id', b.id, 'status', b.status, 'reused', true);
  end if;

  perform private.set_write_ctx(true);
  insert into private.historical_import_batches (id, created_by, source_label, parser_version, date_format, date_format_reason, content_hash, qar_per_point_minor, notes)
  values (bid, (select auth.uid()), nullif(left(btrim(coalesce(opts ->> 'source_label', '')), 120), ''), coalesce((opts ->> 'parser_version')::integer, 1),
          opts ->> 'date_format', left(opts ->> 'date_format_reason', 40), chash, rate,
          coalesce((select jsonb_agg(jsonb_build_object('code', left(x ->> 'code', 60), 'severity', x ->> 'severity', 'message', left(x ->> 'message', 300)))
                    from jsonb_array_elements(coalesce(opts -> 'notes', '[]'::jsonb)) x), '[]'::jsonb));

  -- the customers of the file: one group per normalised name and phone
  insert into private.historical_import_groups (batch_id, group_no, name_key, phone_key, display_name, phone)
  select bid, (row_number() over (order by s.first_rn))::integer, s.name_key, s.phone_key, s.display_name, s.phone
  from (
    select coalesce(x ->> 'name_key', '') as name_key, coalesce(x ->> 'phone_key', '') as phone_key,
           (array_agg(x ->> 'customer_name' order by (x ->> 'row_number')::integer))[1] as display_name,
           (array_agg(x ->> 'phone' order by (x ->> 'row_number')::integer) filter (where x ->> 'phone' is not null))[1] as phone,
           min((x ->> 'row_number')::integer) as first_rn
    from jsonb_array_elements(rows_in) x where x ->> 'kind' = 'purchase'
    group by 1, 2
  ) s;

  insert into private.historical_import_rows (batch_id, row_number, kind, customer_name, name_key, phone, phone_key, happened_on, month_label,
                                              revenue_minor, cost_minor, profit_minor, refund_minor, refund_source, refund_reference, refund_note,
                                              refund_recovery_file_minor, refund_recovery_minor, refund_recovery_decided, occurrence, fingerprint, points, issues, group_id)
  select bid, (x ->> 'row_number')::integer, x ->> 'kind', x ->> 'customer_name', coalesce(x ->> 'name_key', ''), x ->> 'phone', coalesce(x ->> 'phone_key', ''),
         (x ->> 'happened_on')::date, left(x ->> 'month_label', 40), (x ->> 'revenue_minor')::bigint, (x ->> 'cost_minor')::bigint, (x ->> 'profit_minor')::bigint,
         (x ->> 'refund_minor')::bigint, x ->> 'refund_source', left(nullif(btrim(coalesce(x ->> 'refund_reference', '')), ''), 60), left(nullif(btrim(coalesce(x ->> 'refund_note', '')), ''), 200),
         case when x ->> 'kind' = 'refund' then (x ->> 'recovery_minor')::bigint end, case when x ->> 'kind' = 'refund' then (x ->> 'recovery_minor')::bigint end,
         (x ->> 'kind' = 'refund' and (x ->> 'recovery_minor') is not null),
         case when x ->> 'kind' in ('purchase', 'refund') then sg.occ end, sg.fingerprint,
         case when x ->> 'kind' = 'purchase' then ((x ->> 'revenue_minor')::bigint / rate)::integer else 0 end,
         coalesce((select jsonb_agg(jsonb_build_object('code', left(i ->> 'code', 60), 'severity', i ->> 'severity', 'message', left(coalesce(i ->> 'message', ''), 300),
                                                       'field', left(coalesce(i ->> 'field', ''), 20)))
                   from jsonb_array_elements(coalesce(x -> 'issues', '[]'::jsonb)) i), '[]'::jsonb),
         grp.id
  from jsonb_array_elements(rows_in) x
  join private.hist_signatures(rows_in) sg on sg.rn = (x ->> 'row_number')::integer
  left join private.historical_import_groups grp on grp.batch_id = bid and x ->> 'kind' = 'purchase'
                                                and grp.name_key = coalesce(x ->> 'name_key', '') and grp.phone_key = coalesce(x ->> 'phone_key', '');

  insert into private.historical_import_attachments (batch_id, row_id, position, file_name, declared_ext, source_ref, source_host, source_expiring)
  select bid, r.id, (a.ord)::integer, a.item ->> 'file_name', a.item ->> 'ext', a.item ->> 'ref', nullif(left(coalesce(a.item ->> 'host', ''), 255), ''),
         coalesce((a.item ->> 'expiring')::boolean, false)
  from jsonb_array_elements(rows_in) x
  join private.historical_import_rows r on r.batch_id = bid and r.row_number = (x ->> 'row_number')::integer
  cross join lateral jsonb_array_elements(coalesce(x -> 'attachments', '[]'::jsonb)) with ordinality as a(item, ord)
  where r.kind in ('purchase', 'invalid') and r.status = 'staged';

  perform private.hist_refresh(bid);
  perform private.audit('historical_import.staged', 'import_batch', bid::text,
    jsonb_build_object('rows', n, 'orders', (private.hist_totals(bid) ->> 'orders')::integer));
  perform private.set_write_ctx(false);
  return jsonb_build_object('batch_id', bid, 'status', 'staged', 'reused', false);
end;
$$;
create or replace function admin.hist_get_batch(p_batch_id uuid)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  b private.historical_import_batches%rowtype;
  flags jsonb;
  blocking integer;
begin
  perform private.require_permission('import.manage');
  perform pg_advisory_xact_lock(727001);
  select * into b from private.historical_import_batches where id = p_batch_id;
  if not found then
    raise exception 'import not found' using errcode = 'P0002';
  end if;
  if b.status = 'staged' then
    perform private.set_write_ctx(true);
    perform private.hist_refresh(b.id);
    perform private.set_write_ctx(false);
  end if;
  select coalesce(jsonb_agg(to_jsonb(f) order by f.kind, f.flag_key), '[]'::jsonb), count(*) filter (where f.severity = 'error' and not f.resolved)::integer
    into flags, blocking from private.hist_flags(b.id) f;
  return jsonb_build_object(
    'batch', jsonb_build_object('id', b.id, 'status', b.status, 'created_at', b.created_at, 'date_format', b.date_format, 'date_format_reason', b.date_format_reason,
                                'qar_per_point_minor', b.qar_per_point_minor, 'notes', b.notes, 'source_label', b.source_label, 'committed_at', b.committed_at,
                                'discarded_at', b.discarded_at),
    'rate_now', (private.policy('loyalty.earn_rate') ->> 'qar_per_point_minor')::integer,
    'totals', private.hist_totals(b.id),
    'flags', flags,
    'blocking', blocking,
    'rows', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', r.id, 'row_number', r.row_number, 'kind', r.kind, 'customer_name', r.customer_name, 'phone', r.phone, 'happened_on', r.happened_on,
        'month_label', r.month_label, 'revenue_minor', r.revenue_minor, 'cost_minor', r.cost_minor, 'profit_minor', r.profit_minor, 'points', r.points,
        'issues', r.issues, 'decision', r.decision, 'skip_reason', r.skip_reason, 'status', r.status, 'corrected', r.corrected,
        'group_id', coalesce(g.merged_into, g.id), 'group_no', coalesce(mg.group_no, g.group_no),
        'order_ref', o.order_ref, 'order_id', r.order_id,
        'refund_minor', r.refund_minor, 'refund_source', r.refund_source, 'refund_reference', r.refund_reference, 'refund_note', r.refund_note,
        'refund_link_row', r.refund_link_row, 'refund_link_order', r.refund_link_order, 'refund_link_order_ref', lo.order_ref,
        'refund_target', pl.target, 'refund_scope', coalesce(pl.scope, case when rr.allocation = 'order' then rr.scope end), 'refund_problem', pl.problem,
        'refund_target_ref', coalesce(pl.t_ref, case when pl.t_rn is not null then 'row ' || pl.t_rn end), 'refund_remaining_minor', pl.remaining,
        'refund_ref', rr.refund_ref, 'refund_allocation', rr.allocation,
        'refund_recovery_minor', r.refund_recovery_minor, 'refund_recovery_file_minor', r.refund_recovery_file_minor, 'refund_recovery_decided', r.refund_recovery_decided,
        'refund_recovery_problem', rv.problem, 'refund_recovery_recognised_minor', rv.recognised_minor, 'refund_recovery_needs_verify', rv.needs_verify,
        'refund_recovery_verified', rv.verified, 'refund_recovery_recorded_minor', rcr.amount_minor) order by r.row_number)
      from private.historical_import_rows r
      left join private.historical_import_groups g on g.id = r.group_id
      left join private.historical_import_groups mg on mg.id = g.merged_into
      left join public.orders o on o.id = r.order_id
      left join public.orders lo on lo.id = r.refund_link_order
      left join public.order_refunds rr on rr.id = r.refund_id
      left join private.hist_refund_plan(b.id) pl on pl.rrow = r.id
      left join private.hist_recovery_plan(b.id) rv on rv.rrow = r.id
      left join private.refund_cost_recoveries rcr on rcr.refund_id = r.refund_id
      where r.batch_id = b.id), '[]'::jsonb),
    'refund_candidates', coalesce((select jsonb_agg(jsonb_build_object('row_id', c.rrow, 'kind', c.kind, 'row_number', c.t_rn, 'order_id', c.t_order, 'order_ref', c.order_ref,
                                                                       'happened_on', c.happened_on, 'amount_minor', c.amount, 'refundable_minor', c.refundable) order by c.rrow, c.happened_on)
                                   from private.hist_refund_candidates(b.id) c), '[]'::jsonb),
    'groups', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', g.id, 'group_no', g.group_no, 'display_name', g.display_name, 'phone', g.phone, 'merged_into', g.merged_into,
        'customer_choice', g.customer_choice, 'existing_customer_id', g.existing_customer_id,
        'customer_code', c.customer_code,
        'orders', (select count(*) from private.historical_import_rows r join private.historical_import_groups rg on rg.id = r.group_id
                   where r.batch_id = b.id and r.kind = 'purchase' and r.decision = 'import' and r.status <> 'skipped' and coalesce(rg.merged_into, rg.id) = g.id),
        'points', (select coalesce(sum(r.points), 0) from private.historical_import_rows r join private.historical_import_groups rg on rg.id = r.group_id
                   where r.batch_id = b.id and r.kind = 'purchase' and r.decision = 'import' and r.status <> 'skipped' and coalesce(rg.merged_into, rg.id) = g.id),
        'existing_balance_points', case when g.customer_choice = 'existing' then private.loyalty_balance(g.existing_customer_id) else 0 end)
        order by g.group_no)
      from private.historical_import_groups g
      left join public.customers c on c.id = coalesce(g.customer_id, g.existing_customer_id)
      where g.batch_id = b.id), '[]'::jsonb),
    'attachments', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', a.id, 'row_id', a.row_id, 'position', a.position, 'file_name', a.file_name, 'declared_ext', a.declared_ext, 'status', a.status,
        'classification', a.classification, 'customer_visible', a.customer_visible, 'source_expiring', a.source_expiring, 'source_host', a.source_host,
        'source_ref', a.source_ref, 'byte_size', a.byte_size, 'mime', a.mime, 'unavailable_reason', a.unavailable_reason) order by a.row_id, a.position)
      from private.historical_import_attachments a where a.batch_id = b.id), '[]'::jsonb),
    'result', b.result);
end;
$$;
create or replace function admin.hist_update_row(p_batch_id uuid, p_row_id uuid, p_row jsonb)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  b private.historical_import_batches%rowtype;
  r private.historical_import_rows%rowtype;
  today date := private.qatar_today();
  e jsonb;
  gid uuid;
begin
  perform private.require_permission('import.manage');
  perform pg_advisory_xact_lock(727001);
  b := private.hist_staged_batch(p_batch_id);
  select * into r from private.historical_import_rows where id = p_row_id and batch_id = b.id for update;
  if not found then
    raise exception 'row not found' using errcode = 'P0002';
  end if;
  if r.kind not in ('purchase', 'refund', 'invalid') then
    raise exception 'only a purchase, a refund or an invalid row can be corrected' using errcode = '55000';
  end if;
  e := p_row || jsonb_build_object('row_number', r.row_number);
  perform private.hist_check_row(e, today);
  if e ->> 'kind' not in ('purchase', 'refund', 'invalid') then
    raise exception 'a corrected row is a purchase, a refund, or still invalid' using errcode = '22023';
  end if;
  perform private.set_write_ctx(true);
  gid := case when e ->> 'kind' = 'purchase'
              then private.hist_group_for(b.id, e ->> 'customer_name', coalesce(e ->> 'name_key', ''), e ->> 'phone', coalesce(e ->> 'phone_key', '')) end;
  update private.historical_import_rows set
    kind = e ->> 'kind', customer_name = e ->> 'customer_name', name_key = coalesce(e ->> 'name_key', ''), phone = e ->> 'phone',
    phone_key = coalesce(e ->> 'phone_key', ''), happened_on = (e ->> 'happened_on')::date, month_label = left(e ->> 'month_label', 40),
    revenue_minor = (e ->> 'revenue_minor')::bigint, cost_minor = (e ->> 'cost_minor')::bigint, profit_minor = (e ->> 'profit_minor')::bigint,
    refund_minor = (e ->> 'refund_minor')::bigint, refund_source = e ->> 'refund_source',
    refund_recovery_file_minor = case when e ->> 'kind' = 'refund' then (e ->> 'recovery_minor')::bigint end,
    refund_recovery_minor = case when e ->> 'kind' = 'refund' then (e ->> 'recovery_minor')::bigint end,
    refund_recovery_decided = (e ->> 'kind' = 'refund' and (e ->> 'recovery_minor') is not null),
    refund_reference = left(nullif(btrim(coalesce(e ->> 'refund_reference', '')), ''), 60), refund_note = left(nullif(btrim(coalesce(e ->> 'refund_note', '')), ''), 200),
    issues = coalesce((select jsonb_agg(jsonb_build_object('code', left(i ->> 'code', 60), 'severity', i ->> 'severity', 'message', left(coalesce(i ->> 'message', ''), 300),
                                                          'field', left(coalesce(i ->> 'field', ''), 20)))
                       from jsonb_array_elements(coalesce(e -> 'issues', '[]'::jsonb)) i), '[]'::jsonb),
    group_id = gid, corrected = true, decision = 'import', skip_reason = null, status = 'staged',
    -- the purchase shape needs these two while it is a purchase; hist_refresh makes them right a moment later
    occurrence = case when e ->> 'kind' in ('purchase', 'refund') then 1 end,
    fingerprint = case when e ->> 'kind' in ('purchase', 'refund') then repeat('0', 64) end
  where id = r.id;
  perform private.hist_refresh(b.id);
  perform private.audit('historical_import.row_corrected', 'import_batch', b.id::text, jsonb_build_object('row_number', r.row_number));
  perform private.set_write_ctx(false);
  return jsonb_build_object('row_id', r.id, 'batch_id', b.id);
end;
$$;
create or replace function admin.hist_resolve_flag(p_batch_id uuid, p_flag_key text, p_resolution text, p_note text default null)
returns void
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  b private.historical_import_batches%rowtype;
  f record;
begin
  perform private.require_permission('import.manage');
  perform pg_advisory_xact_lock(727001);
  b := private.hist_staged_batch(p_batch_id);
  select * into f from private.hist_flags(b.id) x where x.flag_key = p_flag_key;
  if not found then
    raise exception 'that item no longer needs a decision' using errcode = 'P0002';
  end if;
  if not ((f.kind in ('shared_phone', 'same_name_other_phone') and p_resolution = 'keep_separate')
          or (f.kind in ('possible_duplicate', 'possible_duplicate_refund') and p_resolution = 'import_anyway')
          or (f.kind = 'refund_link' and p_resolution = 'leave_unallocated')
          or (f.kind = 'unallocated_recovery' and p_resolution = 'verify_unallocated_recovery')) then
    raise exception 'that decision does not apply to this item' using errcode = '22023';
  end if;
  perform private.set_write_ctx(true);
  insert into private.historical_import_resolutions (batch_id, flag_key, resolution, note, resolved_by)
  values (b.id, p_flag_key, p_resolution,
          case when f.kind = 'unallocated_recovery' then (select x.refund_recovery_minor::text from private.historical_import_rows x where x.id = f.row_id)
               else nullif(left(btrim(coalesce(p_note, '')), 300), '') end, (select auth.uid()))
  on conflict (batch_id, flag_key) do update set resolution = excluded.resolution, note = excluded.note, resolved_by = excluded.resolved_by, resolved_at = now();
  perform private.audit('historical_import.flag_resolved', 'import_batch', b.id::text, jsonb_build_object('kind', f.kind, 'resolution', p_resolution));
  perform private.set_write_ctx(false);
end;
$$;
create or replace function admin.hist_commit_batch(p_batch_id uuid, p_confirm jsonb, p_dry_run boolean default false)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  b private.historical_import_batches%rowtype;
  att jsonb := coalesce(p_confirm -> 'attest', '{}'::jsonb);
  expd jsonb := coalesce(p_confirm -> 'expected', '{}'::jsonb);
  totals jsonb;
  blocking integer;
  rate_now integer;
  uid uuid := (select auth.uid());
  costs_complete boolean;
  today date := private.qatar_today();
  res jsonb;
  g record;
  r record;
  cid uuid;
  cust_code text;
  oid uuid;
  ref text;
  lid uuid;
  pts integer;
  ts timestamptz;
  created_customers integer := 0;
  reused_customers integer := 0;
  n_imported integer := 0;
  points_total bigint := 0;
  per_order jsonb := '[]'::jsonb;
  customer_codes jsonb := '[]'::jsonb;
  reason text;
  has_orders boolean;
  has_refunds boolean;
  phrase text;
  pl record;
  rid uuid;
  roid uuid;
  rcid uuid;
  rref text;
  rscope text;
  has_award boolean;
  refunds_imported integer := 0;
  refund_total bigint := 0;
  refunds_unallocated integer := 0;
  per_refund jsonb := '[]'::jsonb;
begin
  perform private.require_permission('import.manage');
  perform pg_advisory_xact_lock(727001);
  select * into b from private.historical_import_batches where id = p_batch_id for update;
  if not found then
    raise exception 'import not found' using errcode = 'P0002';
  end if;
  if b.status = 'committed' then
    -- the same import confirmed again (a double click, a retry): the same answer, and nothing else happens
    return b.result || jsonb_build_object('replayed', true);
  end if;
  if b.status <> 'staged' then
    raise exception 'this import was discarded and cannot be committed' using errcode = '55000';
  end if;

  -- 1. what the owner attests. For sales: the three statements are required, and the costs statement must be answered either way. For refunds: that
  --    they were really returned to the customers on the dates in the file (they are recorded as confirmed, never as pending).
  totals := private.hist_totals(b.id);
  has_orders := (totals ->> 'orders')::integer > 0;
  has_refunds := (totals ->> 'refunds')::integer > 0;
  if has_orders and (att -> 'date_is_completion_date' is distinct from 'true'::jsonb or att -> 'revenue_is_final_payable' is distinct from 'true'::jsonb
     or att -> 'orders_fully_paid' is distinct from 'true'::jsonb) then
    raise exception 'confirm all three statements: the dates are the completion dates, the revenue is the final amount payable, and the orders were fully paid' using errcode = '22023';
  end if;
  if has_orders and jsonb_typeof(att -> 'costs_complete') is distinct from 'boolean' then
    raise exception 'say whether the costs in the file are the complete direct costs of each order' using errcode = '22023';
  end if;
  if has_refunds and att -> 'refunds_returned' is distinct from 'true'::jsonb then
    raise exception 'confirm that the refunds in the file were really returned to the customers on the dates shown' using errcode = '22023';
  end if;
  costs_complete := coalesce((att ->> 'costs_complete')::boolean, false);

  -- 2. what is about to happen is exactly what was reviewed
  totals := private.hist_totals(b.id);
  if not has_orders and not has_refunds then
    raise exception 'there is nothing to import in this batch' using errcode = '55000';
  end if;
  phrase := case when has_orders and has_refunds then 'IMPORT ' || (totals ->> 'orders') || ' ORDERS AND ' || (totals ->> 'refunds') || ' REFUNDS'
                 when has_refunds then 'IMPORT ' || (totals ->> 'refunds') || ' REFUNDS'
                 else 'IMPORT ' || (totals ->> 'orders') || ' ORDERS' end;
  if upper(btrim(coalesce(p_confirm ->> 'phrase', ''))) <> phrase then
    raise exception 'type the confirmation exactly: %', phrase using errcode = '22023';
  end if;
  if (expd ->> 'orders') is distinct from (totals ->> 'orders') or (expd ->> 'revenue_minor') is distinct from (totals ->> 'revenue_minor')
     or (expd ->> 'cost_minor') is distinct from (totals ->> 'cost_minor') or (expd ->> 'points') is distinct from (totals ->> 'points')
     or (has_refunds and ((expd ->> 'refunds') is distinct from (totals ->> 'refunds') or (expd ->> 'refund_minor') is distinct from (totals ->> 'refund_minor')))
     or (has_refunds and expd ? 'recovered_minor' and (expd ->> 'recovered_minor') is distinct from (totals ->> 'recovered_minor')) then
    raise exception 'the import is no longer what you reviewed (orders, revenue, cost, refunds or points differ); reload the page and review it again' using errcode = '55000';
  end if;
  rate_now := (private.policy('loyalty.earn_rate') ->> 'qar_per_point_minor')::integer;
  if rate_now is distinct from b.qar_per_point_minor then
    raise exception 'the loyalty earning rate changed since this import was prepared; prepare it again' using errcode = '55000';
  end if;
  select count(*)::integer into blocking from private.hist_flags(b.id) f where f.severity = 'error' and not f.resolved;
  if blocking > 0 then
    raise exception '% item(s) still need your decision before this can be imported', blocking using errcode = '55000';
  end if;
  if exists (select 1 from private.historical_import_rows x where x.batch_id = b.id and x.kind = 'purchase' and x.decision = 'import' and x.status = 'staged' and x.happened_on > today) then
    raise exception 'a purchase is dated in the future' using errcode = '22023';
  end if;
  if exists (select 1 from private.historical_import_rows x join private.historical_orders h on h.source_fingerprint = x.fingerprint
             where x.batch_id = b.id and x.kind = 'purchase' and x.decision = 'import' and x.status = 'staged') then
    raise exception 'a purchase in this import was imported in the meantime; reload the page' using errcode = '55000';
  end if;

  reason := 'Historical import ' || left(b.id::text, 8) || ': the date was attested by the owner as the completion date';
  perform private.set_write_ctx(true);
  begin
    -- 3. the customers: one profile per person, no password, no account, no email. Existing ones only by the owner's explicit choice.
    for g in
      select eg.* from private.historical_import_groups eg
      where eg.batch_id = b.id and eg.merged_into is null
        and exists (select 1 from private.historical_import_rows x join private.historical_import_groups xg on xg.id = x.group_id
                    where x.batch_id = b.id and x.kind = 'purchase' and x.decision = 'import' and x.status = 'staged' and coalesce(xg.merged_into, xg.id) = eg.id)
      order by eg.group_no
    loop
      if g.customer_choice = 'existing' then
        cid := g.existing_customer_id;
        reused_customers := reused_customers + 1;
      else
        insert into public.customers (full_name, phone, source, marketing_consent, preferred_language)
        values (g.display_name, g.phone, 'whatsapp', false, 'en') returning id, customer_code into cid, cust_code;
        insert into private.historical_customers (customer_id, batch_id, name_key, phone_key) values (cid, b.id, g.name_key, g.phone_key)
        on conflict (name_key, phone_key) where phone_key <> '' do nothing;
        created_customers := created_customers + 1;
        customer_codes := customer_codes || to_jsonb(cust_code);
      end if;
      update private.historical_import_groups set customer_id = cid where id = g.id;
    end loop;

    -- 4. the orders, in date order: delivered, with their private cost, their completion record, their points and their provenance
    for r in
      select x.*, coalesce(xg.merged_into, xg.id) as root_group
      from private.historical_import_rows x join private.historical_import_groups xg on xg.id = x.group_id
      where x.batch_id = b.id and x.kind = 'purchase' and x.decision = 'import' and x.status = 'staged'
      order by x.happened_on, x.row_number
    loop
      select gg.customer_id into cid from private.historical_import_groups gg where gg.id = r.root_group;
      select c.customer_code into cust_code from public.customers c where c.id = cid;
      oid := gen_random_uuid();
      ts := (to_char(r.happened_on, 'YYYY-MM-DD') || ' 12:00:00+03')::timestamptz;
      ref := private.next_historical_ref(r.happened_on);

      perform set_config('m1.historical_import', oid::text, true);
      insert into public.orders (id, order_ref, customer_id, status, total_minor, deposit_required_minor, amount_paid_minor, placed_via, origin, workflow_version, completed_at)
      values (oid, ref, cid, 'delivered', r.revenue_minor, 0, r.revenue_minor, 'whatsapp', 'historical_import', 1, ts);
      perform set_config('m1.historical_import', '', true);

      insert into public.order_items (order_id, position, kind, description, quantity, unit_price_minor)
      values (oid, 1, 'other', 'Historical order (items not recorded)', 1, r.revenue_minor);
      insert into private.order_completions (order_id, completed_at, basis, history_id, gross_minor, discount_minor, loyalty_credit_minor, net_revenue_minor, recorded_by, reason)
      values (oid, ts, 'historical_import', null, r.revenue_minor, 0, 0, r.revenue_minor, uid, left(reason, 500));

      if r.cost_minor is not null then
        perform private.insert_order_cost(oid, jsonb_build_object('category', 'other', 'description', 'Historical direct cost (imported total)', 'amount_minor', r.cost_minor,
                                                                  'cost_kind', 'actual', 'supplier_ref', null, 'incurred_on', to_char(r.happened_on, 'YYYY-MM-DD'), 'notes', null),
                                          null, left(reason, 500));
        if costs_complete then
          insert into private.order_cost_state (order_id, costs_complete, changed_by) values (oid, true, uid);
          insert into private.order_cost_revisions (order_id, cost_id, action, old_values, new_values, reason, actor)
          values (oid, null, 'marked_complete', jsonb_build_object('costs_complete', false), jsonb_build_object('costs_complete', true), left(reason, 500), uid);
        end if;
      end if;

      -- the retroactive award: floor(net revenue / the earning rate), per order, once (the ledger itself allows one award per order)
      pts := (r.revenue_minor / b.qar_per_point_minor)::integer;
      lid := null;
      if pts > 0 then
        insert into public.loyalty_ledger (customer_id, order_id, entry_type, points, description)
        values (cid, oid, 'award', pts, 'Points earned on historical order ' || ref) returning id into lid;
        insert into private.loyalty_entry_reasons (entry_id, reason, recorded_by) values (lid, 'Retroactive award for ' || left(reason, 400), uid);
      end if;

      insert into private.historical_orders (order_id, batch_id, row_id, source_fingerprint, source_row_number, historical_date, date_meaning, imported_by,
                                             revenue_minor, cost_minor, points_awarded, loyalty_entry_id)
      values (oid, b.id, r.id, r.fingerprint, r.row_number, r.happened_on, 'completion', uid, r.revenue_minor, r.cost_minor, pts, lid);
      update private.historical_import_rows set status = 'imported', order_id = oid where id = r.id;
      perform private.audit('historical_import.order', 'order', oid::text, jsonb_build_object('batch', b.id, 'points', pts));

      n_imported := n_imported + 1;
      points_total := points_total + pts;
      per_order := per_order || jsonb_build_object('row_number', r.row_number, 'order_ref', ref, 'customer_code', cust_code, 'points', pts);
    end loop;

    -- 4b. the refunds, in date order, after their sales exist: each one CONFIRMED (the owner attested the money went back), dated by the file, with the
    --     file row as its provenance. A refund tied to a sale belongs to that order; one that is not tied to anything is recorded UNALLOCATED. No payment is
    --     created, no customer or order is invented, and no points move: the points of a tied refund wait for the owner's decision on the refund page.
    for pl in select p.*, x.refund_reference, x.refund_note, x.happened_on, x.fingerprint, x.row_number, x.refund_recovery_minor as rec_minor, x.refund_recovery_decided as rec_decided,
                     x.refund_recovery_file_minor as rec_file, v.verified as rec_verified, v.problem as rec_problem
                from private.hist_refund_plan(b.id) p join private.historical_import_rows x on x.id = p.rrow left join private.hist_recovery_plan(b.id) v on v.rrow = p.rrow
               order by x.happened_on, x.row_number loop
      if pl.problem is not null then
        raise exception 'row %: %', pl.row_number, pl.problem using errcode = '55000';
      end if;
      roid := case pl.target when 'row' then (select s.order_id from private.historical_import_rows s where s.id = pl.t_row) when 'order' then pl.t_order end;
      if pl.target <> 'none' and roid is null then
        raise exception 'row %: the sale this refund belongs to was not imported', pl.row_number using errcode = '55000';
      end if;
      rid := gen_random_uuid();
      rref := private.next_refund_ref();
      rscope := coalesce(pl.scope, 'partial');
      rcid := case when roid is not null then (select o.customer_id from public.orders o where o.id = roid) end;
      insert into public.order_refunds (id, refund_ref, order_id, customer_id, allocation, source, status, scope, amount_minor, method, refund_date, revenue_effect, reference, confirmed_at)
      values (rid, rref, roid, rcid, case when roid is null then 'unallocated' else 'order' end, 'historical_import', 'confirmed', rscope, pl.amount, 'other', pl.happened_on, true,
              left(nullif(btrim(coalesce(pl.refund_reference, '')), ''), 120), now());
      insert into private.order_refund_details (refund_id, reason, internal_notes, requested_by, confirmed_by)
      values (rid, left('Historical refund imported from row ' || pl.row_number || ' of import ' || left(b.id::text, 8) || coalesce(': ' || nullif(pl.refund_note, ''), ''), 500), null, uid, uid);
      has_award := roid is not null and exists (select 1 from public.loyalty_ledger l where l.order_id = roid and l.entry_type = 'award');
      insert into private.refund_loyalty (refund_id, status, note)
      values (rid, case when has_award then 'pending_review' else 'not_applicable' end,
              case when roid is null then 'unallocated historical refund: no customer or order, so no points are touched'
                   when has_award then 'imported refund: the points are decided by the owner on the refund page, never automatically' end);
      insert into private.refund_import_provenance (refund_id, batch_id, row_id, source_fingerprint, source_row_number, imported_by)
      values (rid, b.id, pl.rrow, pl.fingerprint, pl.row_number, uid);
      -- the recovery: exactly what the review showed (a file value, the owner's amount, 0, or not stated). Above zero it is checked against the cost of the order it
      -- lands on, with the order locked and the earlier rows of this file already counted; on an unallocated refund it needs the owner's verification.
      if pl.rec_decided is not true then
        raise exception 'row %: say what product cost was recovered (an amount, 0, or not stated) before importing', pl.row_number using errcode = '55000';
      end if;
      if pl.rec_problem is not null then
        raise exception 'row %: %', pl.row_number, pl.rec_problem using errcode = '55000';
      end if;
      if roid is null and coalesce(pl.rec_minor, 0) > 0 and pl.rec_verified is not true then
        raise exception 'row %: verify the recovered cost of this unallocated refund, or change it to 0 or not stated', pl.row_number using errcode = '55000';
      end if;
      if roid is not null and coalesce(pl.rec_minor, 0) > 0 then
        perform 1 from public.orders where id = roid for update;
        perform private.recovery_check(roid, pl.rec_minor, null, true);
      end if;
      perform private.recovery_store(rid, roid, pl.rec_minor, null, case when pl.rec_file is not null then 'imported_file' else 'import_review' end,
                                     roid is null and coalesce(pl.rec_minor, 0) > 0, 'historical import row ' || pl.row_number);
      perform private.refund_event(rid, 'imported', null, 'confirmed', 'historical import', jsonb_build_object('batch', b.id, 'row_number', pl.row_number));
      update private.historical_import_rows set status = 'imported', refund_id = rid where id = pl.rrow;
      perform private.audit('historical_import.refund', 'refund', rid::text, jsonb_build_object('batch', b.id, 'allocated', roid is not null));
      refunds_imported := refunds_imported + 1;
      refund_total := refund_total + pl.amount;
      if roid is null then
        refunds_unallocated := refunds_unallocated + 1;
      end if;
      per_refund := per_refund || jsonb_build_object('row_number', pl.row_number, 'refund_ref', rref, 'order_ref', (select o.order_ref from public.orders o where o.id = roid),
                                                     'amount_minor', pl.amount, 'allocated', roid is not null);
    end loop;

    -- 5. the report, and the batch becomes committed
    res := jsonb_build_object(
      'batch_id', b.id, 'committed_at', now(),
      'orders', n_imported, 'customers_created', created_customers, 'customers_reused', reused_customers,
      'revenue_minor', (totals ->> 'revenue_minor')::bigint, 'cost_minor', (totals ->> 'cost_minor')::bigint, 'profit_minor', (totals ->> 'profit_minor')::bigint,
      'orders_with_cost', (totals ->> 'orders_with_cost')::integer, 'loss_orders', (totals ->> 'loss_orders')::integer,
      'points', points_total, 'qar_per_point_minor', b.qar_per_point_minor, 'costs_declared_complete', costs_complete,
      'skipped', jsonb_build_object('by_owner', (totals ->> 'skipped_by_owner')::integer, 'already_imported', (totals ->> 'skipped_already_imported')::integer),
      'exclusions', jsonb_build_object('ad_rows', (totals ->> 'ad_rows')::integer, 'ad_minor', (totals ->> 'ad_minor')::bigint,
                                       'invalid_summary_rows', (totals ->> 'invalid_summary_rows')::integer),
      'attachments', jsonb_build_object(
        'total', (select count(*) from private.historical_import_attachments a join private.historical_import_rows x on x.id = a.row_id where x.batch_id = b.id and x.status = 'imported'),
        'pending', (select count(*) from private.historical_import_attachments a join private.historical_import_rows x on x.id = a.row_id where x.batch_id = b.id and x.status = 'imported' and a.status = 'pending')),
      'warnings', coalesce((select jsonb_agg(jsonb_build_object('code', w.code, 'severity', w.severity, 'count', w.n) order by w.severity, w.code)
                            from (select i ->> 'code' as code, i ->> 'severity' as severity, count(*) as n
                                  from private.historical_import_rows x cross join lateral jsonb_array_elements(x.issues) i
                                  where x.batch_id = b.id and x.status = 'imported' and i ->> 'severity' in ('warning', 'info') group by 1, 2) w), '[]'::jsonb),
      'refunds', refunds_imported, 'refund_minor', refund_total, 'refunds_unallocated', refunds_unallocated,
      'gross_revenue_minor', (totals ->> 'revenue_minor')::bigint, 'net_revenue_minor', (totals ->> 'revenue_minor')::bigint - refund_total,
      'profit_after_refunds_minor', (totals ->> 'profit_after_refunds_minor')::bigint, 'per_refund', per_refund,
      'original_costs_minor', (totals ->> 'original_costs_minor')::bigint, 'recovered_minor', (totals ->> 'recovered_minor')::bigint,
      'adjusted_direct_costs_minor', (totals ->> 'adjusted_direct_costs_minor')::bigint, 'profit_reduction_minor', (totals ->> 'profit_reduction_minor')::bigint,
      'customer_codes', customer_codes, 'per_order', per_order);
    update private.historical_import_batches
       set status = 'committed', committed_at = now(), committed_by = uid, result = res,
           attestation = jsonb_build_object('date_is_completion_date', has_orders, 'revenue_is_final_payable', has_orders, 'orders_fully_paid', has_orders,
                                            'refunds_returned', has_refunds, 'costs_complete', costs_complete, 'attested_by', uid, 'attested_at', now())
     where id = b.id;
    if p_dry_run then
      -- everything above is real, so every constraint and trigger has been exercised; now undo all of it
      raise exception 'dry run' using errcode = 'M1D01';
    end if;
  exception when sqlstate 'M1D01' then
    null;
  end;
  perform private.set_write_ctx(false);

  if p_dry_run then
    perform private.audit('historical_import.dry_run', 'import_batch', b.id::text, jsonb_build_object('orders', n_imported, 'points', points_total, 'refunds', refunds_imported));
    return res || jsonb_build_object('dry_run', true);
  end if;
  perform private.audit('historical_import.committed', 'import_batch', b.id::text,
    jsonb_build_object('orders', n_imported, 'points', points_total, 'customers_created', created_customers, 'customers_reused', reused_customers));
  return res;
end;
$$;

-- ---------------------------------------------------------------------------------------------------------------
-- 5. Grants and self-checks. Signed-in sessions and the staff gateway only; never anon, PUBLIC or service_role. Every function asks for its permission first.
-- ---------------------------------------------------------------------------------------------------------------
do $$
declare
  f text;
begin
  foreach f in array array[
    'admin.create_refund(uuid, text, jsonb, bigint, text, date, text, text, text, boolean, text, text, bigint, bigint)',
    'admin.confirm_refund(uuid, date, text, text, text, bigint, boolean, text)',
    'admin.record_refund_recovery(uuid, bigint, date, text, text)', 'admin.hist_set_refund_recovery(uuid, uuid, text, bigint)',
    'admin.create_refund(uuid, text, jsonb, bigint, text, date, text, text, text, boolean, text, text, bigint)',
    'admin.confirm_refund(uuid, date, text, text, text, text)'
  ] loop
    execute format('revoke all on function %s from public, anon, service_role', f);
    execute format('grant execute on function %s to authenticated, m1_staff_gateway', f);
  end loop;
end;
$$;

do $$
declare
  bad text;
begin
  select string_agg(p.oid::regprocedure::text, ', ') into bad
  from pg_proc p join pg_namespace n on n.oid = p.pronamespace
  where n.nspname = 'admin' and (p.proname like '%refund%' or p.proname = 'financial_report_net' or p.proname = 'hist_set_refund_link')
    and (has_function_privilege('anon', p.oid, 'execute') or has_function_privilege('service_role', p.oid, 'execute')
         or not has_function_privilege('m1_staff_gateway', p.oid, 'execute') or not p.prosecdef
         or not exists (select 1 from unnest(coalesce(p.proconfig, '{}'::text[])) cfg where cfg like 'search_path=%'));
  if bad is not null then
    raise exception 'refund functions with wrong privileges or settings: %', bad;
  end if;
  if exists (select 1 from private.security_audit()) then
    raise exception 'security audit failed after the recovery functions: %', (select string_agg(check_name || ' ' || detail, '; ') from private.security_audit());
  end if;
end;
$$;
