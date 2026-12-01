-- PLAT-0011, migration 2 of 2: refunds (functions). Additive: every function here is new, except the historical import functions at the end, which are restated
-- with refund rows added (every purchase behaves exactly as before). Nothing existing is dropped or deleted; no order, payment, cost or award is rewritten.
--
-- Rules the functions enforce (the website never works any figure out):
--   * eligibility: a refund can be recorded on a COMPLETED order (revenue recognised), a CANCELLED order that was paid (a deposit given back; no revenue was
--     ever recognised, so revenue is not reduced) and a HISTORICAL order. Any other order is refused with the reason; a payment recorded by mistake is
--     fixed by reversing that payment, not by a refund. Nothing paid means nothing to refund: a price reduction on an unpaid order is not a refund.
--   * the ceiling: what was paid (historical order: the recognised revenue) less every pending and confirmed refund; a revenue-reducing refund can also
--     never exceed the order's recognised revenue. Orders are locked while a refund is recorded, so two simultaneous requests cannot both succeed.
--   * the lifecycle: pending (recorded) -> confirmed (the owner states the money was returned) | cancelled | failed; confirmed -> corrected (the record
--     is withdrawn; this does NOT reverse a money transfer). Every step is an append-only event.
--   * reports use the refund date; only CONFIRMED refunds reduce net revenue; pending ones are shown beside it.
--   * loyalty: proposed, never silent. Points already earned on the order are reduced in proportion to the refunded share, floor-rounded like every award,
--     and only when the owner chooses it and the balance can take it (a balance may not go negative: OQ-0010). The refund stands either way.

-- ---------------------------------------------------------------------------------------------------------------
-- 1. Helpers
-- ---------------------------------------------------------------------------------------------------------------
create or replace function private.refund_sums(p_order uuid)
returns table (pending_minor bigint, confirmed_minor bigint, active_minor bigint, revenue_active_minor bigint, active_count integer)
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce(sum(r.amount_minor) filter (where r.status = 'pending'), 0)::bigint,
         coalesce(sum(r.amount_minor) filter (where r.status = 'confirmed'), 0)::bigint,
         coalesce(sum(r.amount_minor) filter (where r.status in ('pending', 'confirmed')), 0)::bigint,
         coalesce(sum(r.amount_minor) filter (where r.status in ('pending', 'confirmed') and r.revenue_effect), 0)::bigint,
         (count(*) filter (where r.status in ('pending', 'confirmed')))::integer
  from public.order_refunds r where r.order_id = p_order
$$;
revoke all on function private.refund_sums(uuid) from public;

create or replace function private.refund_event(p_refund uuid, p_event text, p_from text, p_to text, p_reason text, p_details jsonb default '{}'::jsonb)
returns void
language sql
volatile
security definer
set search_path = ''
as $$
  insert into private.order_refund_events (refund_id, event, from_status, to_status, actor, reason, details)
  values (p_refund, p_event, p_from, p_to, (select auth.uid()), left(p_reason, 500), coalesce(p_details, '{}'::jsonb))
$$;
revoke all on function private.refund_event(uuid, text, text, text, text, jsonb) from public;

-- Whether an order can be refunded, how much, and why not.
create or replace function private.refund_eligibility(p_order uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  o public.orders%rowtype;
  c private.order_completions%rowtype;
  s record;
  hist boolean;
  revenue bigint;
  ceiling bigint;
  basis text;
  effect boolean;
  reason text;
  remaining bigint;
  rev_remaining bigint;
  usable bigint;
begin
  select * into o from public.orders where id = p_order;
  if not found then
    raise exception 'order not found' using errcode = 'P0002';
  end if;
  select * into s from private.refund_sums(o.id);
  select * into c from private.order_completions where order_id = o.id;
  hist := o.origin = 'historical_import';
  if hist then
    if c.order_id is null then
      reason := 'The completion of this historical order is not recorded, so its revenue is not known.';
    else
      basis := 'historical_revenue'; revenue := c.net_revenue_minor; ceiling := revenue; effect := true;
    end if;
  elsif o.status = 'delivered' then
    if c.order_id is null then
      reason := 'This order was delivered but its completion date has not been verified yet. Verify the completion date first.';
    else
      basis := 'payments'; revenue := c.net_revenue_minor; ceiling := o.amount_paid_minor; effect := true;
    end if;
  elsif o.status = 'cancelled' then
    basis := 'payments'; ceiling := o.amount_paid_minor; effect := false;
  else
    reason := 'A refund can be recorded once an order is completed or cancelled. To correct a payment that was recorded by mistake, reverse that payment instead.';
  end if;
  if reason is null and coalesce(ceiling, 0) <= 0 then
    reason := 'Nothing has been paid on this order, so there is nothing to refund. A price reduction on an unpaid order is a discount or a correction, not a refund.';
  end if;
  remaining := greatest(coalesce(ceiling, 0) - s.active_minor, 0);
  rev_remaining := case when effect then greatest(coalesce(revenue, 0) - s.revenue_active_minor, 0) end;
  usable := least(remaining, coalesce(rev_remaining, remaining));
  if reason is null and usable <= 0 then
    reason := 'This order has already been refunded in full (counting refunds that are still pending).';
  end if;
  return jsonb_build_object(
    'eligible', reason is null, 'reason', reason, 'basis', basis, 'revenue_effect', effect, 'origin', o.origin, 'order_status', o.status,
    'ceiling_minor', ceiling, 'revenue_minor', revenue,
    'pending_minor', s.pending_minor, 'confirmed_minor', s.confirmed_minor, 'active_minor', s.active_minor, 'active_count', s.active_count,
    'remaining_minor', case when reason is null then usable else 0 end,
    'refund_status', case when s.confirmed_minor > 0 and usable = 0 and s.pending_minor = 0 then 'fully_refunded'
                          when s.confirmed_minor > 0 then 'partially_refunded'
                          when s.pending_minor > 0 then 'refund_pending' else 'none' end);
end;
$$;
revoke all on function private.refund_eligibility(uuid) from public;

-- The loyalty adjustment a refund would call for. The rule is the one the system already has for earning (points are floor-rounded), applied to the
-- part of the order that is left: entitlement = floor(points earned x (revenue - refunds) / revenue); the points to take back are the earned points less the
-- entitlement, less what earlier refunds of this order already took back. Nothing new is invented: no new rate, no rounding up, no negative balance.
create or replace function private.refund_loyalty_plan(p_order uuid, p_extra_minor bigint default 0)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  o public.orders%rowtype;
  c private.order_completions%rowtype;
  award public.loyalty_ledger%rowtype;
  active_rev bigint;
  entitlement bigint;
  target bigint;
  already bigint;
  proposed bigint;
  bal bigint;
begin
  select * into o from public.orders where id = p_order;
  select * into c from private.order_completions where order_id = p_order;
  select l.* into award from public.loyalty_ledger l
   where l.order_id = p_order and l.entry_type = 'award'
     and not exists (select 1 from public.loyalty_ledger v where v.reverses_entry_id = l.id);
  if o.id is null or c.order_id is null or award.id is null or c.net_revenue_minor <= 0 then
    return jsonb_build_object('applicable', false, 'proposed_points', 0, 'allowed', true,
      'explanation', 'No points were earned on this order (or they were already taken back), so there is nothing to adjust.');
  end if;
  if o.status = 'cancelled' then
    return jsonb_build_object('applicable', false, 'proposed_points', 0, 'allowed', true, 'explanation', 'This order was cancelled; no revenue was recognised and no points apply.');
  end if;
  select coalesce(sum(r.amount_minor), 0) into active_rev from public.order_refunds r where r.order_id = p_order and r.status in ('pending', 'confirmed') and r.revenue_effect;
  active_rev := active_rev + coalesce(p_extra_minor, 0);
  entitlement := (award.points::bigint * greatest(c.net_revenue_minor - active_rev, 0)) / c.net_revenue_minor;
  target := award.points - entitlement;
  select coalesce(sum(l.points_applied), 0) into already from private.refund_loyalty l join public.order_refunds r on r.id = l.refund_id
   where r.order_id = p_order and l.status = 'applied';
  proposed := greatest(target - already, 0);
  bal := private.loyalty_balance(o.customer_id);
  return jsonb_build_object('applicable', true, 'award_points', award.points, 'entitlement_points', entitlement, 'already_taken_back', already,
    'proposed_points', proposed, 'balance', bal, 'balance_after', bal - proposed,
    'allowed', proposed = 0 or private.negative_balance_allowed() or bal - proposed >= 0,
    'explanation', case when proposed = 0 then 'The refunded share is too small to change the points earned (points are rounded down), so no points are taken back.'
                        when proposed > 0 and not (private.negative_balance_allowed() or bal - proposed >= 0)
                          then 'The customer has spent some of these points, and a balance may not go negative (an open business decision, OQ-0010). The refund is recorded; the points cannot be adjusted until the owner decides.'
                        else 'Points earned are reduced in proportion to the share refunded, rounded down like every award.' end);
end;
$$;
revoke all on function private.refund_loyalty_plan(uuid, bigint) from public;

-- Carries out a loyalty adjustment for a CONFIRMED refund: one audited ledger entry, never a rewritten award. Returns the resulting status.
create or replace function private.refund_apply_loyalty(p_refund uuid, p_note text)
returns text
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  r public.order_refunds%rowtype;
  o public.orders%rowtype;
  l private.refund_loyalty%rowtype;
  plan jsonb;
  pts integer;
  eid uuid;
  uid uuid := (select auth.uid());
begin
  select * into r from public.order_refunds where id = p_refund;
  select * into l from private.refund_loyalty where refund_id = p_refund for update;
  if r.status <> 'confirmed' then
    raise exception 'points are adjusted only for a confirmed refund' using errcode = '55000';
  end if;
  if r.order_id is null or l.refund_id is null then
    return coalesce(l.status, 'not_applicable');
  end if;
  select * into o from public.orders where id = r.order_id;
  plan := private.refund_loyalty_plan(r.order_id, 0);
  pts := (plan ->> 'proposed_points')::integer;
  if not coalesce((plan ->> 'applicable')::boolean, false) or pts = 0 then
    update private.refund_loyalty set status = 'not_applicable', points_proposed = 0, note = left(plan ->> 'explanation', 500), decided_by = uid, decided_at = now() where refund_id = p_refund;
    return 'not_applicable';
  end if;
  if not (plan ->> 'allowed')::boolean then
    update private.refund_loyalty set status = 'blocked', points_proposed = pts, note = left(plan ->> 'explanation', 500), decided_by = uid, decided_at = now() where refund_id = p_refund;
    perform private.refund_event(p_refund, 'loyalty_blocked', r.status, r.status, plan ->> 'explanation', jsonb_build_object('points', pts));
    return 'blocked';
  end if;
  insert into public.loyalty_ledger (customer_id, order_id, entry_type, points, description)
  values (o.customer_id, o.id, 'adjustment', -pts, 'Points adjusted after a refund on order ' || o.order_ref) returning id into eid;
  insert into private.loyalty_entry_reasons (entry_id, reason, recorded_by)
  values (eid, left('Refund ' || r.refund_ref || ': ' || coalesce(nullif(btrim(p_note), ''), 'points reduced in proportion to the refunded share'), 500), uid);
  update private.refund_loyalty set status = 'applied', points_proposed = pts, points_applied = pts, entry_id = eid, note = left(nullif(btrim(p_note), ''), 500), decided_by = uid, decided_at = now()
   where refund_id = p_refund;
  perform private.refund_event(p_refund, 'loyalty_applied', r.status, r.status, p_note, jsonb_build_object('points', pts, 'ledger_entry', eid));
  return 'applied';
end;
$$;
revoke all on function private.refund_apply_loyalty(uuid, text) from public;

-- What a refund request means once the website's choices are read: the amount and the lines it was calculated from. Never writes.
create or replace function private.refund_resolve(p_order uuid, p_scope text, p_items jsonb, p_amount_minor bigint)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  el jsonb := private.refund_eligibility(p_order);
  remaining bigint := (el ->> 'remaining_minor')::bigint;
  amount bigint;
  items jsonb := '[]'::jsonb;
  items_sum bigint := 0;
  it jsonb;
  row_item public.order_items%rowtype;
  q integer;
  used integer;
begin
  if p_scope is null or p_scope not in ('full', 'partial') then
    return jsonb_build_object('ok', false, 'error', 'choose a full or a partial refund');
  end if;
  if not (el ->> 'eligible')::boolean then
    return jsonb_build_object('ok', false, 'error', el ->> 'reason');
  end if;
  if p_scope = 'full' then
    return jsonb_build_object('ok', true, 'amount_minor', remaining, 'scope', 'full', 'items', '[]'::jsonb, 'items_minor', 0);
  end if;
  if p_items is not null and jsonb_typeof(p_items) <> 'array' then
    return jsonb_build_object('ok', false, 'error', 'the selected items are not valid');
  end if;
  if p_items is not null and jsonb_array_length(p_items) > 50 then
    return jsonb_build_object('ok', false, 'error', 'too many items selected');
  end if;
  for it in select x from jsonb_array_elements(coalesce(p_items, '[]'::jsonb)) x loop
    if jsonb_typeof(it) <> 'object' or (it ->> 'item_id') !~ '^[0-9a-f-]{36}$' or (it ->> 'quantity') !~ '^[0-9]{1,6}$' or (it ->> 'quantity')::integer < 1 then
      return jsonb_build_object('ok', false, 'error', 'a selected item is not valid');
    end if;
    select * into row_item from public.order_items where id = (it ->> 'item_id')::uuid and order_id = p_order;
    if not found then
      return jsonb_build_object('ok', false, 'error', 'a selected item does not belong to this order');
    end if;
    if items @> jsonb_build_array(jsonb_build_object('item_id', row_item.id)) then
      return jsonb_build_object('ok', false, 'error', 'an item was selected twice');
    end if;
    q := (it ->> 'quantity')::integer;
    select coalesce(sum(ri.quantity), 0)::integer into used from public.order_refund_items ri join public.order_refunds r on r.id = ri.refund_id
     where ri.item_id = row_item.id and r.status in ('pending', 'confirmed');
    if q > row_item.quantity - used then
      return jsonb_build_object('ok', false, 'error', format('only %s of "%s" can still be refunded (%s ordered, %s already refunded or pending)',
                                                            row_item.quantity - used, left(row_item.description, 60), row_item.quantity, used));
    end if;
    items := items || jsonb_build_array(jsonb_build_object('item_id', row_item.id, 'quantity', q, 'line_minor', q::bigint * row_item.unit_price_minor, 'description', left(row_item.description, 120)));
    items_sum := items_sum + q::bigint * row_item.unit_price_minor;
  end loop;
  amount := coalesce(p_amount_minor, case when jsonb_array_length(items) > 0 then items_sum end);
  if amount is null then
    return jsonb_build_object('ok', false, 'error', 'enter the amount to refund, or choose the items');
  end if;
  if amount <= 0 then
    return jsonb_build_object('ok', false, 'error', 'a refund amount must be greater than zero');
  end if;
  if amount > remaining then
    return jsonb_build_object('ok', false, 'error', format('this refund (%s) is more than can still be refunded on this order (%s)', private.qar_text(amount), private.qar_text(remaining)));
  end if;
  return jsonb_build_object('ok', true, 'amount_minor', amount, 'scope', 'partial', 'items', items, 'items_minor', items_sum);
end;
$$;
revoke all on function private.refund_resolve(uuid, text, jsonb, bigint) from public;

-- ---------------------------------------------------------------------------------------------------------------
-- 2. Reading: the preview, one order's refunds, one refund
-- ---------------------------------------------------------------------------------------------------------------
create or replace function private.refund_items_view(p_order uuid)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce(jsonb_agg(jsonb_build_object('item_id', i.id, 'position', i.position, 'description', i.description, 'quantity', i.quantity,
           'unit_price_minor', i.unit_price_minor,
           'refunded_quantity', coalesce((select sum(ri.quantity) from public.order_refund_items ri join public.order_refunds r on r.id = ri.refund_id
                                           where ri.item_id = i.id and r.status in ('pending', 'confirmed')), 0)) order by i.position), '[]'::jsonb)
  from public.order_items i where i.order_id = p_order
$$;
revoke all on function private.refund_items_view(uuid) from public;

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
    'loyalty', case when amt is null then null else private.refund_loyalty_plan(o.id, case when (el ->> 'revenue_effect')::boolean then amt else 0 end) end);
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
    'refunds', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', r.id, 'refund_ref', r.refund_ref, 'status', r.status, 'scope', r.scope, 'amount_minor', r.amount_minor, 'method', r.method, 'refund_date', r.refund_date,
        'revenue_effect', r.revenue_effect, 'reference', r.reference, 'source', r.source, 'created_at', r.created_at, 'confirmed_at', r.confirmed_at,
        'reason', d.reason, 'loyalty_status', l.status, 'loyalty_points', l.points_applied, 'loyalty_proposed', l.points_proposed) order by r.created_at, r.id)
      from public.order_refunds r
      left join private.order_refund_details d on d.refund_id = r.id
      left join private.refund_loyalty l on l.refund_id = r.id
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
      'remaining_minor', (x.el ->> 'remaining_minor')::bigint, 'eligible', (x.el ->> 'eligible')::boolean))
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
  create temporary table if not exists pg_temp.m1_refund_list (id uuid) on commit drop;
  truncate pg_temp.m1_refund_list;
  insert into pg_temp.m1_refund_list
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
           or (regexp_replace(q, '[^0-9]', '', 'g') <> '' and regexp_replace(coalesce(cu.phone, ir.phone, ''), '[^0-9]', '', 'g') like '%' || regexp_replace(q, '[^0-9]', '', 'g') || '%'));
  select count(*) into total from pg_temp.m1_refund_list;
  select jsonb_build_object(
      'count', count(*), 'confirmed_minor', coalesce(sum(r.amount_minor) filter (where r.status = 'confirmed'), 0),
      'confirmed_count', count(*) filter (where r.status = 'confirmed'),
      'pending_minor', coalesce(sum(r.amount_minor) filter (where r.status = 'pending'), 0), 'pending_count', count(*) filter (where r.status = 'pending'),
      'unallocated_minor', coalesce(sum(r.amount_minor) filter (where r.status = 'confirmed' and r.allocation = 'unallocated'), 0),
      'unallocated_count', count(*) filter (where r.status = 'confirmed' and r.allocation = 'unallocated'),
      'full_count', count(*) filter (where r.status = 'confirmed' and r.scope = 'full'), 'partial_count', count(*) filter (where r.status = 'confirmed' and r.scope = 'partial'))
    into totals from public.order_refunds r where r.id in (select id from pg_temp.m1_refund_list);
  return jsonb_build_object('total', total, 'limit', p_limit, 'offset', p_offset, 'totals', totals,
    'rows', coalesce((
      select jsonb_agg(row_to_json(z)::jsonb order by z.refund_date desc, z.created_at desc, z.id)
      from (
        select r.id, r.refund_ref, r.status, r.scope, r.allocation, r.source, r.amount_minor, r.method, r.refund_date, r.revenue_effect, r.reference, r.created_at,
               o.id as order_id, o.order_ref, o.total_minor as order_total_minor, cu.id as customer_id, cu.full_name as customer_name, cu.customer_code,
               ir.customer_name as import_customer_name, l.status as loyalty_status
        from public.order_refunds r
        left join public.orders o on o.id = r.order_id
        left join public.customers cu on cu.id = r.customer_id
        left join private.refund_import_provenance pv on pv.refund_id = r.id
        left join private.historical_import_rows ir on ir.id = pv.row_id
        left join private.refund_loyalty l on l.refund_id = r.id
        where r.id in (select id from pg_temp.m1_refund_list)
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
    'net_spending_minor', coalesce((select sum(c.net_revenue_minor) from private.order_completions c join public.orders o on o.id = c.order_id where o.customer_id = p_customer_id), 0)
                          - coalesce((select sum(r.amount_minor) from public.order_refunds r where r.customer_id = p_customer_id and r.status = 'confirmed' and r.revenue_effect), 0),
    'refunds', coalesce((
      select jsonb_agg(jsonb_build_object('id', r.id, 'refund_ref', r.refund_ref, 'order_id', r.order_id, 'order_ref', o.order_ref, 'status', r.status, 'scope', r.scope,
                                          'amount_minor', r.amount_minor, 'method', r.method, 'refund_date', r.refund_date) order by r.refund_date desc, r.created_at desc)
      from public.order_refunds r join public.orders o on o.id = r.order_id where r.customer_id = p_customer_id), '[]'::jsonb));
end;
$$;

-- ---------------------------------------------------------------------------------------------------------------
-- 3. Recording and managing refunds
-- ---------------------------------------------------------------------------------------------------------------
-- p_issued: false records a PENDING refund (the default: money not yet returned); true records it as CONFIRMED because the owner states the money has
-- already been returned. p_loyalty: 'apply' or 'leave' (the owner's choice; carried out when the refund is confirmed).
create or replace function admin.create_refund(
  p_order_id uuid, p_scope text, p_items jsonb, p_amount_minor bigint, p_method text, p_refund_date date, p_reason text, p_notes text,
  p_reference text, p_issued boolean, p_loyalty text, p_idempotency_key text, p_expected_active_minor bigint)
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
                       'reason', p_reason, 'notes', p_notes, 'reference', p_reference, 'issued', p_issued, 'loyalty', p_loyalty, 'expected', p_expected_active_minor), rid);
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
  return jsonb_build_object('refund_id', rid, 'refund_ref', ref, 'status', status_now, 'replayed', false);
end;
$$;

-- The owner states that the money has now been returned: pending -> confirmed. The date, method and reference may be set to what really happened.
create or replace function admin.confirm_refund(p_refund_id uuid, p_issued_on date, p_method text, p_reference text, p_loyalty text, p_idempotency_key text)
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
    jsonb_build_object('refund_id', p_refund_id, 'issued_on', p_issued_on, 'method', p_method, 'reference', p_reference, 'loyalty', p_loyalty), p_refund_id);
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
  perform private.set_write_ctx(true);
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

-- A pending refund that will not happen: cancelled (withdrawn) or failed (the return did not go through). The reservation on the order is released.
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
  perform private.refund_event(r.id, to_status, 'pending', to_status, p_reason);
  perform private.audit('refund.' || to_status, 'refund', r.id::text, jsonb_build_object('refund_ref', r.refund_ref, 'amount_minor', r.amount_minor));
  perform private.set_write_ctx(false);
  return jsonb_build_object('refund_id', r.id, 'refund_ref', r.refund_ref, 'status', to_status, 'replayed', false);
end;
$$;

-- A confirmed refund that was recorded in error is withdrawn from the books (confirmed -> corrected). This corrects the RECORD only: it does not return
-- money that was paid out, and it does not touch the order, its payments or its costs. Points taken back for it are given back by an audited entry.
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
  perform private.refund_event(r.id, 'corrected', 'confirmed', 'corrected', p_reason);
  perform private.audit('refund.corrected', 'refund', r.id::text, jsonb_build_object('refund_ref', r.refund_ref, 'amount_minor', r.amount_minor));
  perform private.set_write_ctx(false);
  return jsonb_build_object('refund_id', r.id, 'refund_ref', r.refund_ref, 'status', 'corrected', 'replayed', false);
end;
$$;

-- The owner's decision about the points of a confirmed refund whose loyalty step is still open (pending review, or blocked earlier): apply or leave.
create or replace function admin.decide_refund_loyalty(p_refund_id uuid, p_action text, p_note text, p_idempotency_key text)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  r public.order_refunds%rowtype;
  l private.refund_loyalty%rowtype;
  replay uuid;
  st text;
begin
  perform private.require_permission('refunds.manage');
  if p_action is null or p_action not in ('apply', 'leave') then
    raise exception 'the decision is apply or leave' using errcode = '22023';
  end if;
  replay := private.idempotency_claim('refund.loyalty', p_idempotency_key, jsonb_build_object('refund_id', p_refund_id, 'action', p_action, 'note', p_note), p_refund_id);
  if replay is not null then
    return jsonb_build_object('refund_id', p_refund_id, 'loyalty_status', (select status from private.refund_loyalty where refund_id = p_refund_id), 'replayed', true);
  end if;
  perform 1 from public.orders where id = (select order_id from public.order_refunds where id = p_refund_id) for update;
  select * into r from public.order_refunds where id = p_refund_id for update;
  if not found then
    raise exception 'refund not found' using errcode = 'P0002';
  end if;
  if r.status <> 'confirmed' then
    raise exception 'points are decided for a confirmed refund only' using errcode = '55000';
  end if;
  select * into l from private.refund_loyalty where refund_id = r.id for update;
  if l.refund_id is null or l.status not in ('pending_review', 'blocked') then
    raise exception 'the points of this refund are already decided (%)', coalesce(l.status, 'none') using errcode = '55000';
  end if;
  perform private.set_write_ctx(true);
  if p_action = 'apply' then
    st := private.refund_apply_loyalty(r.id, coalesce(nullif(btrim(p_note), ''), 'decided by the owner'));
  else
    update private.refund_loyalty set status = 'waived', note = left(coalesce(nullif(btrim(p_note), ''), 'points left unchanged by the owner'), 500), decided_by = (select auth.uid()), decided_at = now() where refund_id = r.id;
    perform private.refund_event(r.id, 'loyalty_waived', 'confirmed', 'confirmed', p_note);
    st := 'waived';
  end if;
  perform private.audit('refund.loyalty_decided', 'refund', r.id::text, jsonb_build_object('refund_ref', r.refund_ref, 'action', p_action, 'result', st));
  perform private.set_write_ctx(false);
  return jsonb_build_object('refund_id', r.id, 'loyalty_status', st, 'replayed', false);
end;
$$;

-- An unallocated historical refund is tied to the order it really belongs to. Once; the same refund, so it is never counted twice.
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
  perform private.set_write_ctx(true);
  update public.order_refunds set order_id = o.id, customer_id = o.customer_id, allocation = 'order', status_changed_at = now() where id = r.id;
  has_award := exists (select 1 from public.loyalty_ledger l where l.order_id = o.id and l.entry_type = 'award');
  update private.refund_loyalty set status = case when has_award then 'pending_review' else 'not_applicable' end where refund_id = r.id;
  perform private.refund_event(r.id, 'allocated', 'confirmed', 'confirmed', p_reason, jsonb_build_object('order_id', o.id, 'order_ref', o.order_ref));
  perform private.audit('refund.allocated', 'refund', r.id::text, jsonb_build_object('refund_ref', r.refund_ref, 'order_id', o.id));
  perform private.set_write_ctx(false);
  return jsonb_build_object('refund_id', r.id, 'refund_ref', r.refund_ref, 'order_id', o.id, 'order_ref', o.order_ref);
end;
$$;

-- ---------------------------------------------------------------------------------------------------------------
-- 4. Reporting. The existing report is left exactly as it was; this one is the same report with the refund figures added, worked out in the database.
--    Gross revenue = recognised sales before refunds (the report's net_revenue_minor: after the owner's discount and the loyalty credit, before refunds).
--    Net revenue = gross revenue - confirmed revenue-reducing refunds dated in the period. Direct costs are NOT reduced. A refund on an order that has no cost
--    entry is left out of profit (as its revenue already is). Refunds are reported by their own date, so a December refund of a November sale lowers December
--    and leaves November's sales as they were. Pending refunds are shown beside, never subtracted.
-- ---------------------------------------------------------------------------------------------------------------
create or replace function private.refund_month_figures(p_year integer)
returns table (month integer, refunds_minor bigint, refunds_count integer, unallocated_minor bigint, on_costed_orders_minor bigint, cash_refunded_minor bigint,
               pending_minor bigint, pending_count integer)
language sql
stable
security definer
set search_path = ''
as $$
  select g.m,
         coalesce(sum(r.amount_minor) filter (where r.status = 'confirmed' and r.revenue_effect), 0)::bigint,
         (count(*) filter (where r.status = 'confirmed' and r.revenue_effect))::integer,
         coalesce(sum(r.amount_minor) filter (where r.status = 'confirmed' and r.allocation = 'unallocated'), 0)::bigint,
         coalesce(sum(r.amount_minor) filter (where r.status = 'confirmed' and r.revenue_effect and r.allocation = 'order' and coalesce(ru.cost_state, 'missing') <> 'missing'), 0)::bigint,
         coalesce(sum(r.amount_minor) filter (where r.status = 'confirmed'), 0)::bigint,
         coalesce(sum(r.amount_minor) filter (where r.status = 'pending'), 0)::bigint,
         (count(*) filter (where r.status = 'pending'))::integer
  from generate_series(1, 12) g(m)
  left join public.order_refunds r on r.refund_date >= make_date(p_year, g.m, 1) and r.refund_date < (make_date(p_year, g.m, 1) + interval '1 month')::date
  left join private.order_cost_rollup() ru on ru.order_id = r.order_id
  group by g.m
$$;
revoke all on function private.refund_month_figures(integer) from public;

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
    'refunds_on_costed_orders_minor', (f ->> 'on_costed_orders_minor')::bigint, 'cash_refunded_minor', (f ->> 'cash_refunded_minor')::bigint,
    'pending_refunds_minor', (f ->> 'pending_minor')::bigint, 'pending_refunds_count', (f ->> 'pending_count')::integer,
    'net_revenue_after_refunds_minor', (e ->> 'net_revenue_minor')::bigint - (f ->> 'refunds_minor')::bigint,
    'refund_rate_bps', case when (e ->> 'net_revenue_minor')::bigint > 0
                            then round((f ->> 'refunds_minor')::numeric * 10000.0 / (e ->> 'net_revenue_minor')::bigint)::integer end,
    'profit_after_refunds_minor', case when jsonb_typeof(e -> 'profit_minor') = 'number'
                                       then (e ->> 'profit_minor')::bigint - (f ->> 'on_costed_orders_minor')::bigint end,
    'margin_after_refunds_bps', case when jsonb_typeof(e -> 'profit_minor') = 'number' and jsonb_typeof(e -> 'profit_basis_revenue_minor') = 'number'
                                      and (e ->> 'profit_basis_revenue_minor')::bigint - (f ->> 'on_costed_orders_minor')::bigint > 0
                                     then round(((e ->> 'profit_minor')::bigint - (f ->> 'on_costed_orders_minor')::bigint) * 10000.0
                                                / ((e ->> 'profit_basis_revenue_minor')::bigint - (f ->> 'on_costed_orders_minor')::bigint))::integer end)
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
    select to_jsonb(rf) into fj from private.refund_month_figures(y) rf where rf.month = (m ->> 'month')::integer;
    months := months || jsonb_build_array(private.refund_augment(m, fj));
  end loop;
  select jsonb_build_object('refunds_minor', coalesce(sum(rf.refunds_minor), 0), 'refunds_count', coalesce(sum(rf.refunds_count), 0),
                            'unallocated_minor', coalesce(sum(rf.unallocated_minor), 0), 'on_costed_orders_minor', coalesce(sum(rf.on_costed_orders_minor), 0),
                            'cash_refunded_minor', coalesce(sum(rf.cash_refunded_minor), 0), 'pending_minor', coalesce(sum(rf.pending_minor), 0),
                            'pending_count', coalesce(sum(rf.pending_count), 0))
    into fj from private.refund_month_figures(y) rf where p_month is null or rf.month = p_month;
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
      'sales_revenue_minor', coalesce((select sum(c.net_revenue_minor) from private.order_completions c
                                        where c.completed_at >= make_timestamptz(y, 1, 1, 0, 0, 0, 'Asia/Qatar') and c.completed_at < make_timestamptz(y + 1, 1, 1, 0, 0, 0, 'Asia/Qatar')), 0))
    from private.refund_month_figures(y) f);
end;
$$;

-- ---------------------------------------------------------------------------------------------------------------
-- 5. The historical import learns refund rows. A refund row is a row the website recognised BY AN EXPLICIT INDICATOR (a refund word in the type or status
--    column, or a refund column) and whose amount it read from a named source; it has no sales revenue, no cost and no profit. Normal purchases are
--    checked exactly as before. Where a refund belongs is never guessed from a name: it is the owner's choice (a purchase of the same file, or an order
--    that exists), an unambiguous order reference in the file, or nothing (an UNALLOCATED historical refund, which is a real, visible, confirmed refund
--    that belongs to no order and changes no customer, loyalty or payment balance).
-- ---------------------------------------------------------------------------------------------------------------

-- Where each refund row of a staged batch will land, and whether it can: the target (a purchase of the file that will be imported, an order that exists,
-- or none), what is still refundable there once earlier rows of the batch are counted, whether it is a full or a partial refund, and the problem if any.
create or replace function private.hist_refund_plan(p_batch uuid)
returns table (rrow uuid, rn integer, amount bigint, target text, t_row uuid, t_rn integer, t_order uuid, t_ref text, remaining bigint, scope text, problem text)
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  r record;
  pr record;
  el jsonb;
  used jsonb := '{}'::jsonb;
  k text;
  rem bigint;
  tgt text;
  v_row uuid;
  v_rn integer;
  v_order uuid;
  v_ref text;
  prob text;
  sale_day date;
begin
  for r in select x.* from private.historical_import_rows x
            where x.batch_id = p_batch and x.kind = 'refund' and x.decision = 'import' and x.status = 'staged' order by x.happened_on, x.row_number loop
    tgt := 'none'; v_row := null; v_rn := null; v_order := null; v_ref := null; prob := null; rem := null; k := null; sale_day := null;
    if r.refund_link_row is not null then
      select * into pr from private.historical_import_rows p where p.batch_id = p_batch and p.row_number = r.refund_link_row;
      if not found or pr.kind <> 'purchase' then
        prob := 'The sale this refund is linked to (row ' || r.refund_link_row || ') is not a purchase of this file. Choose another sale, or leave the refund unallocated.';
      elsif pr.decision = 'import' and pr.status in ('staged', 'imported') then
        tgt := 'row'; v_row := pr.id; v_rn := pr.row_number; k := 'row:' || pr.id::text; sale_day := pr.happened_on;
        rem := pr.revenue_minor - coalesce((used ->> k)::bigint, 0);
      elsif pr.status = 'skipped' and coalesce(pr.skip_reason, '') like 'already imported%' then
        select h.order_id into v_order from private.historical_orders h where h.source_fingerprint = pr.fingerprint;
        tgt := 'order'; v_rn := pr.row_number;
      else
        prob := 'The sale this refund is linked to (row ' || r.refund_link_row || ') will not be imported. Choose another sale, or leave the refund unallocated.';
      end if;
    elsif r.refund_link_order is not null then
      tgt := 'order'; v_order := r.refund_link_order;
    end if;
    if prob is null and tgt = 'order' then
      if v_order is null then
        prob := 'The order this refund is linked to cannot be found.';
      else
        el := private.refund_eligibility(v_order);
        select o.order_ref, ((coalesce(o.completed_at, o.created_at)) at time zone 'Asia/Qatar')::date into v_ref, sale_day from public.orders o where o.id = v_order;
        k := 'order:' || v_order::text;
        if not (el ->> 'eligible')::boolean then
          prob := el ->> 'reason';
        elsif not (el ->> 'revenue_effect')::boolean then
          prob := 'A historical refund reduces revenue; ' || v_ref || ' never recognised any, so it cannot take this refund.';
        else
          rem := (el ->> 'remaining_minor')::bigint - coalesce((used ->> k)::bigint, 0);
        end if;
      end if;
    end if;
    if prob is null and sale_day is not null and r.happened_on < sale_day then
      prob := 'The refund is dated ' || to_char(r.happened_on, 'YYYY-MM-DD') || ', before the sale it is linked to (' || to_char(sale_day, 'YYYY-MM-DD') || ').';
    end if;
    if prob is null and k is not null and r.refund_minor > rem then
      prob := 'This refund (' || private.qar_text(r.refund_minor) || ') is more than can still be refunded on ' || coalesce(v_ref, 'that sale') || ' (' || private.qar_text(greatest(rem, 0)) || ' left).';
    end if;
    if prob is null and k is not null then
      used := jsonb_set(used, array[k], to_jsonb(coalesce((used ->> k)::bigint, 0) + r.refund_minor));
    end if;
    rrow := r.id; rn := r.row_number; amount := r.refund_minor; target := tgt; t_row := v_row; t_rn := v_rn; t_order := v_order; t_ref := v_ref; remaining := rem;
    scope := case when tgt = 'none' then null when prob is null and r.refund_minor = rem then 'full' else 'partial' end;
    problem := prob;
    return next;
  end loop;
end;
$$;
revoke all on function private.hist_refund_plan(uuid) from public;

-- The sales a refund row COULD belong to, for the owner to choose from. A candidate needs the same phone number (and, inside the file, the same name): a name
-- alone never makes a candidate. Nothing here links anything.
create or replace function private.hist_refund_candidates(p_batch uuid)
returns table (rrow uuid, kind text, t_rn integer, t_order uuid, order_ref text, happened_on date, amount bigint, refundable bigint)
language sql
stable
security definer
set search_path = ''
as $$
  select r.id, 'row'::text, p.row_number, null::uuid, null::text, p.happened_on, p.revenue_minor, p.revenue_minor
  from private.historical_import_rows r
  join private.historical_import_rows p on p.batch_id = r.batch_id and p.kind = 'purchase' and p.decision = 'import' and p.status = 'staged'
                                       and p.phone_key = r.phone_key and p.name_key = r.name_key and p.happened_on <= r.happened_on
  where r.batch_id = p_batch and r.kind = 'refund' and r.decision = 'import' and r.status = 'staged' and r.phone_key <> ''
  union all
  select x.rid, 'order', null::integer, x.oid, x.order_ref, x.day, x.net_minor, x.refundable
  from (
    select r.id as rid, o.id as oid, o.order_ref, ((coalesce(o.completed_at, o.created_at)) at time zone 'Asia/Qatar')::date as day, c.net_revenue_minor as net_minor,
           (private.refund_eligibility(o.id) ->> 'remaining_minor')::bigint as refundable, r.happened_on as rday
    from private.historical_import_rows r
    join public.customers cu on private.hist_phone_key(cu.phone) = r.phone_key
    join public.orders o on o.customer_id = cu.id and o.status <> 'cancelled'
    join private.order_completions c on c.order_id = o.id
    where r.batch_id = p_batch and r.kind = 'refund' and r.decision = 'import' and r.status = 'staged' and r.phone_key <> ''
  ) x
  where x.refundable > 0 and x.day <= x.rday
$$;
revoke all on function private.hist_refund_candidates(uuid) from public;

-- The refund figures of a batch (for the review, and for the result of the commit): what is, or was, recorded, split into full, partial and unallocated,
-- with the net revenue and the profit after refunds. A refund is deducted from profit only where its sale has a recorded direct cost (the rule the
-- financial report already applies to revenue), and the direct costs themselves are never reduced.
create or replace function private.hist_refund_totals(p_batch uuid)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  with pl as (
    select p.amount, p.target, p.scope,
           case when p.target = 'row' then exists (select 1 from private.historical_import_rows s where s.id = p.t_row and s.cost_minor is not null)
                when p.target = 'order' then exists (select 1 from private.order_cost_rollup() c where c.order_id = p.t_order and c.cost_state <> 'missing') else false end as costed
    from private.hist_refund_plan(p_batch) p
    union all
    select rf.amount_minor, case when rf.allocation = 'order' then 'order' else 'none' end, case when rf.allocation = 'order' then rf.scope end,
           rf.allocation = 'order' and exists (select 1 from private.order_cost_rollup() c where c.order_id = rf.order_id and c.cost_state <> 'missing')
    from private.historical_import_rows r join public.order_refunds rf on rf.id = r.refund_id
    where r.batch_id = p_batch and r.kind = 'refund' and r.status = 'imported' and rf.status = 'confirmed'
  ), sales as (
    select coalesce(sum(r.revenue_minor), 0)::bigint as revenue,
           coalesce(sum(r.revenue_minor - r.cost_minor) filter (where r.cost_minor is not null), 0)::bigint as profit
    from private.historical_import_rows r where r.batch_id = p_batch and r.kind = 'purchase' and r.decision = 'import' and r.status <> 'skipped'
  )
  select jsonb_build_object(
    'refunds', (select count(*) from pl), 'refund_minor', (select coalesce(sum(amount), 0) from pl),
    'refunds_full', (select count(*) from pl where target <> 'none' and scope = 'full'), 'refunds_full_minor', (select coalesce(sum(amount), 0) from pl where target <> 'none' and scope = 'full'),
    'refunds_partial', (select count(*) from pl where target <> 'none' and scope = 'partial'), 'refunds_partial_minor', (select coalesce(sum(amount), 0) from pl where target <> 'none' and scope = 'partial'),
    'refunds_unallocated', (select count(*) from pl where target = 'none'), 'refunds_unallocated_minor', (select coalesce(sum(amount), 0) from pl where target = 'none'),
    'gross_revenue_minor', s.revenue, 'net_revenue_minor', s.revenue - (select coalesce(sum(amount), 0) from pl),
    'profit_after_refunds_minor', s.profit - (select coalesce(sum(amount), 0) from pl where costed))
  from sales s
$$;
revoke all on function private.hist_refund_totals(uuid) from public;

-- ---------------------------------------------------------------------------------------------------------------
-- 6. The existing import functions, restated with refund rows. Every purchase behaves exactly as before.
-- ---------------------------------------------------------------------------------------------------------------
create or replace function private.hist_signatures(p_rows jsonb)
returns table (rn integer, kind text, occ integer, fingerprint text, sig text)
language sql
immutable
set search_path = ''
as $$
  with src as (
    select (e ->> 'row_number')::integer as rn, e ->> 'kind' as kind, coalesce(e ->> 'name_key', '') as name_key, coalesce(e ->> 'phone_key', '') as phone_key,
           e ->> 'happened_on' as happened_on, e ->> 'revenue_minor' as revenue, e ->> 'cost_minor' as cost,
           e ->> 'refund_minor' as refund, coalesce(nullif(btrim(e ->> 'refund_reference'), ''), '-') as refund_ref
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
revoke all on function private.hist_signatures(jsonb) from public;create or replace function private.hist_check_row(e jsonb, p_today date)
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
  foreach f in array array['revenue_minor', 'cost_minor', 'profit_minor', 'refund_minor'] loop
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
    if coalesce(e ->> 'refund_source', '') not in ('refund_column', 'revenue', 'cost', 'profit', 'owner') then
      raise exception 'row %: say which column the refund amount was read from', e ->> 'row_number' using errcode = '22023';
    end if;
    if char_length(coalesce(e ->> 'refund_reference', '')) > 60 or coalesce(e ->> 'refund_reference', '') ~ '[\x00-\x1f\x7f|]'
       or char_length(coalesce(e ->> 'refund_note', '')) > 200 or coalesce(e ->> 'refund_note', '') ~ '[\x00-\x1f\x7f]' then
      raise exception 'row %: the refund reference or note is not valid', e ->> 'row_number' using errcode = '22023';
    end if;
  elsif (e ->> 'refund_minor') is not null then
    raise exception 'row %: only a refund row has a refund amount', e ->> 'row_number' using errcode = '22023';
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
revoke all on function private.hist_check_row(jsonb, date) from public;create or replace function private.hist_flags(p_batch uuid)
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
$$;
revoke all on function private.hist_flags(uuid) from public;create or replace function private.hist_totals(p_batch uuid)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select (select jsonb_build_object(
    'orders', count(*) filter (where r.kind = 'purchase' and r.decision = 'import' and r.status <> 'skipped'),
    'revenue_minor', coalesce(sum(r.revenue_minor) filter (where r.kind = 'purchase' and r.decision = 'import' and r.status <> 'skipped'), 0),
    'cost_minor', coalesce(sum(r.cost_minor) filter (where r.kind = 'purchase' and r.decision = 'import' and r.status <> 'skipped'), 0),
    'orders_with_cost', count(r.cost_minor) filter (where r.kind = 'purchase' and r.decision = 'import' and r.status <> 'skipped'),
    'profit_minor', coalesce(sum(r.revenue_minor - r.cost_minor) filter (where r.kind = 'purchase' and r.decision = 'import' and r.status <> 'skipped' and r.cost_minor is not null), 0),
    'points', coalesce(sum(r.points) filter (where r.kind = 'purchase' and r.decision = 'import' and r.status <> 'skipped'), 0),
    'loss_orders', count(*) filter (where r.kind = 'purchase' and r.decision = 'import' and r.status <> 'skipped' and r.cost_minor > r.revenue_minor),
    'customers', (select count(distinct coalesce(g.merged_into, g.id)) from private.historical_import_rows x join private.historical_import_groups g on g.id = x.group_id
                  where x.batch_id = p_batch and x.kind = 'purchase' and x.decision = 'import' and x.status <> 'skipped'),
    'ad_rows', count(*) filter (where r.kind = 'ad_expense'),
    'ad_minor', coalesce(sum(r.cost_minor) filter (where r.kind = 'ad_expense'), 0),
    'invalid_summary_rows', count(*) filter (where r.kind = 'invalid_summary'),
    'invalid_rows', count(*) filter (where r.kind = 'invalid' and r.decision = 'import'),
    'skipped_by_owner', count(*) filter (where r.kind in ('purchase', 'refund', 'invalid') and r.decision = 'skip' and coalesce(r.skip_reason, '') not like 'already imported%'),
    'skipped_already_imported', count(*) filter (where r.kind in ('purchase', 'refund') and r.decision = 'skip' and r.skip_reason like 'already imported%'),
    'data_rows', count(*))
  from private.historical_import_rows r where r.batch_id = p_batch) || private.hist_refund_totals(p_batch)
$$;
revoke all on function private.hist_totals(uuid) from public;create or replace function private.hist_refresh(p_batch uuid)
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
  update private.historical_import_rows r set refund_minor = null, refund_source = null, refund_reference = null, refund_note = null, refund_link_row = null, refund_link_order = null
   where r.batch_id = p_batch and r.kind <> 'refund' and (r.refund_minor is not null or r.refund_link_row is not null or r.refund_link_order is not null);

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
revoke all on function private.hist_refresh(uuid) from public;create or replace function admin.hist_stage_batch(p_payload jsonb)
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
                                              revenue_minor, cost_minor, profit_minor, refund_minor, refund_source, refund_reference, refund_note, occurrence, fingerprint, points, issues, group_id)
  select bid, (x ->> 'row_number')::integer, x ->> 'kind', x ->> 'customer_name', coalesce(x ->> 'name_key', ''), x ->> 'phone', coalesce(x ->> 'phone_key', ''),
         (x ->> 'happened_on')::date, left(x ->> 'month_label', 40), (x ->> 'revenue_minor')::bigint, (x ->> 'cost_minor')::bigint, (x ->> 'profit_minor')::bigint,
         (x ->> 'refund_minor')::bigint, x ->> 'refund_source', left(nullif(btrim(coalesce(x ->> 'refund_reference', '')), ''), 60), left(nullif(btrim(coalesce(x ->> 'refund_note', '')), ''), 200),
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
$$;create or replace function admin.hist_get_batch(p_batch_id uuid)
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
        'refund_ref', rr.refund_ref, 'refund_allocation', rr.allocation) order by r.row_number)
      from private.historical_import_rows r
      left join private.historical_import_groups g on g.id = r.group_id
      left join private.historical_import_groups mg on mg.id = g.merged_into
      left join public.orders o on o.id = r.order_id
      left join public.orders lo on lo.id = r.refund_link_order
      left join public.order_refunds rr on rr.id = r.refund_id
      left join private.hist_refund_plan(b.id) pl on pl.rrow = r.id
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
$$;create or replace function admin.hist_update_row(p_batch_id uuid, p_row_id uuid, p_row jsonb)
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
$$;create or replace function admin.hist_set_row_decision(p_batch_id uuid, p_row_id uuid, p_decision text, p_reason text default null)
returns void
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  b private.historical_import_batches%rowtype;
  r private.historical_import_rows%rowtype;
  why text := nullif(left(btrim(coalesce(p_reason, '')), 300), '');
begin
  perform private.require_permission('import.manage');
  perform pg_advisory_xact_lock(727001);
  b := private.hist_staged_batch(p_batch_id);
  if p_decision not in ('import', 'skip') then
    raise exception 'the decision is import or skip' using errcode = '22023';
  end if;
  select * into r from private.historical_import_rows where id = p_row_id and batch_id = b.id for update;
  if not found then
    raise exception 'row not found' using errcode = 'P0002';
  end if;
  if r.kind not in ('purchase', 'refund', 'invalid') then
    raise exception 'only a purchase, a refund or an invalid row can be skipped or restored' using errcode = '55000';
  end if;
  if p_decision = 'skip' and why is null then
    why := 'skipped by the owner';
  end if;
  if p_decision = 'import' and r.skip_reason like 'already imported%' then
    raise exception 'this purchase was already imported; it cannot be imported again' using errcode = '55000';
  end if;
  perform private.set_write_ctx(true);
  update private.historical_import_rows set decision = p_decision, skip_reason = case when p_decision = 'skip' then why end,
         status = case when p_decision = 'skip' then 'skipped' else 'staged' end
   where id = r.id;
  perform private.audit('historical_import.row_decision', 'import_batch', b.id::text, jsonb_build_object('row_number', r.row_number, 'decision', p_decision));
  perform private.set_write_ctx(false);
end;
$$;create or replace function admin.hist_resolve_flag(p_batch_id uuid, p_flag_key text, p_resolution text, p_note text default null)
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
          or (f.kind = 'refund_link' and p_resolution = 'leave_unallocated')) then
    raise exception 'that decision does not apply to this item' using errcode = '22023';
  end if;
  perform private.set_write_ctx(true);
  insert into private.historical_import_resolutions (batch_id, flag_key, resolution, note, resolved_by)
  values (b.id, p_flag_key, p_resolution, nullif(left(btrim(coalesce(p_note, '')), 300), ''), (select auth.uid()))
  on conflict (batch_id, flag_key) do update set resolution = excluded.resolution, note = excluded.note, resolved_by = excluded.resolved_by, resolved_at = now();
  perform private.audit('historical_import.flag_resolved', 'import_batch', b.id::text, jsonb_build_object('kind', f.kind, 'resolution', p_resolution));
  perform private.set_write_ctx(false);
end;
$$;
-- The owner's choice of where a refund row belongs: a purchase row of the file, an existing order (by its reference), or nowhere. The choice is the
-- owner's alone; the database only checks that what was named exists.
create or replace function admin.hist_set_refund_link(p_batch_id uuid, p_row_id uuid, p_choice text, p_link_row integer default null, p_order_ref text default null)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  b private.historical_import_batches%rowtype;
  r private.historical_import_rows%rowtype;
  oid uuid;
begin
  perform private.require_permission('import.manage');
  perform pg_advisory_xact_lock(727001);
  b := private.hist_staged_batch(p_batch_id);
  select * into r from private.historical_import_rows where id = p_row_id and batch_id = b.id for update;
  if not found or r.kind <> 'refund' then
    raise exception 'refund row not found' using errcode = 'P0002';
  end if;
  if p_choice is null or p_choice not in ('row', 'order', 'unallocated') then
    raise exception 'the choice is a sale of this file, an order, or unallocated' using errcode = '22023';
  end if;
  perform private.set_write_ctx(true);
  if p_choice = 'row' then
    if p_link_row is null or not exists (select 1 from private.historical_import_rows p where p.batch_id = b.id and p.row_number = p_link_row and p.kind = 'purchase') then
      raise exception 'that row is not a purchase of this import' using errcode = '22023';
    end if;
    update private.historical_import_rows set refund_link_row = p_link_row, refund_link_order = null where id = r.id;
  elsif p_choice = 'order' then
    select o.id into oid from public.orders o where upper(o.order_ref) = upper(btrim(coalesce(p_order_ref, '')));
    if oid is null then
      raise exception 'no order has that reference' using errcode = '22023';
    end if;
    update private.historical_import_rows set refund_link_order = oid, refund_link_row = null where id = r.id;
  else
    update private.historical_import_rows set refund_link_order = null, refund_link_row = null where id = r.id;
    insert into private.historical_import_resolutions (batch_id, flag_key, resolution, note, resolved_by)
    values (b.id, 'refund_link:' || r.id::text, 'leave_unallocated', null, (select auth.uid()))
    on conflict (batch_id, flag_key) do update set resolution = 'leave_unallocated', resolved_by = excluded.resolved_by, resolved_at = now();
  end if;
  perform private.audit('historical_import.refund_link', 'import_batch', b.id::text, jsonb_build_object('row_number', r.row_number, 'choice', p_choice));
  perform private.set_write_ctx(false);
  return jsonb_build_object('row_id', r.id, 'batch_id', b.id, 'choice', p_choice);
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
     or (has_refunds and ((expd ->> 'refunds') is distinct from (totals ->> 'refunds') or (expd ->> 'refund_minor') is distinct from (totals ->> 'refund_minor'))) then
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
    for pl in select p.*, x.refund_reference, x.refund_note, x.happened_on, x.fingerprint, x.row_number from private.hist_refund_plan(b.id) p join private.historical_import_rows x on x.id = p.rrow order by x.happened_on, x.row_number loop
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
-- 7. Grants and self-checks. Signed-in sessions and the staff gateway only; never anon, PUBLIC or service_role. Every function asks for its permission first.
-- ---------------------------------------------------------------------------------------------------------------
do $$
declare
  f text;
begin
  foreach f in array array[
    'admin.refund_preview(uuid, text, jsonb, bigint)', 'admin.get_order_refunds(uuid)', 'admin.refund_summaries(uuid[])', 'admin.get_refund(uuid)',
    'admin.list_refunds(text, text, text, date, date, text, integer, integer)', 'admin.customer_refunds(uuid)',
    'admin.create_refund(uuid, text, jsonb, bigint, text, date, text, text, text, boolean, text, text, bigint)',
    'admin.confirm_refund(uuid, date, text, text, text, text)', 'admin.cancel_refund(uuid, text, boolean, text)', 'admin.correct_refund(uuid, text, text)',
    'admin.decide_refund_loyalty(uuid, text, text, text)', 'admin.allocate_historical_refund(uuid, uuid, text)',
    'admin.financial_report_net(integer, integer)', 'admin.refund_overview(integer)', 'admin.hist_set_refund_link(uuid, uuid, text, integer, text)'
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
  if exists (select 1 from private.role_permissions where role_code <> 'owner' and permission_code in ('refunds.read', 'refunds.manage')) then
    raise exception 'refund permissions are owner-only';
  end if;
  if exists (select 1 from private.security_audit()) then
    raise exception 'security audit failed after the refunds migration: %', (select string_agg(check_name || ' ' || detail, '; ') from private.security_audit());
  end if;
end;
$$;
