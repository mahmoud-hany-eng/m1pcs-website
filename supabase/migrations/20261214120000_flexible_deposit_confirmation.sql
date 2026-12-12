-- PLAT-0018 flexible deposit confirmation. The calculated deposit is a recommendation, not a threshold an order has to reach before it can move on.
-- The ONE database rule removed: private.transition_block_reason no longer refuses a move to Deposit confirmed (or later) because the recorded payments are below the recommended deposit.
-- Everything else about a transition is unchanged: the workflow's own moves and their permissions (admin.transition_order and admin.order_next_statuses are untouched), the policy
-- checks for an order that has not been confirmed yet, the discount-below-deposit refusal at confirmation, the "paid in full before ..." rule when the owner has set one, and every payment rule
-- (admin.record_payment already accepts any positive amount up to the net payable; nothing here changes it). The earlier definition is kept for the rollback.
create table if not exists private.release_function_backups (signature text primary key, def text not null);
alter table private.release_function_backups enable row level security;
revoke all on table private.release_function_backups from public, anon, authenticated, service_role;
insert into private.release_function_backups (signature, def)
values ('plat0018:private.transition_block_reason(public.orders,text,smallint)', pg_get_functiondef('private.transition_block_reason(public.orders,text,smallint)'::regprocedure))
on conflict (signature) do nothing;

create or replace function private.transition_block_reason(o public.orders, p_to text, p_version smallint)
returns text
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  dep jsonb := private.policy('orders.deposit');
  fp jsonb := private.policy('orders.full_payment');
  fp_gate text;
begin
  if p_version >= 2 and o.status = 'carrier_delivering' and o.fulfillment_type is null
     and p_to in ('building', 'items_arrived') then
    return 'choose Custom PC build or Parts only for this order before it leaves "Carrier delivering order to M1"';
  end if;
  if o.status = 'pending_confirmation' and p_to = 'awaiting_deposit' and o.total_minor <= 0 then
    return 'the order has no priced items yet';
  end if;

  -- The rule an order is held to is the one it recorded at confirmation. An order that has not been confirmed yet is
  -- held to the policy in force now (it cannot pass the gate before it is confirmed anyway).
  if o.deposit_fixed_at is null then
    if dep is null then
      return 'the orders.deposit policy is missing';
    end if;
    if coalesce(dep ->> 'mode', 'percent') = 'unconfigured' then
      return 'the deposit policy has not been configured by the owner; orders cannot advance until orders.deposit is set';
    end if;
    -- Confirming an order whose discounts and credit leave less to pay than the cash deposit (worked out from the gross total) is
    -- refused: the deposit is not lowered silently and no payment is invented. (Never true for an order without a discount.)
    if o.status = 'pending_confirmation' and p_to = 'awaiting_deposit' and (o.discount_minor + o.loyalty_credit_minor) > 0
       and o.net_payable_minor < (private.deposit_quote(o.total_minor)).amount_minor then
      return format('the discount and loyalty credit leave %s to pay, which is less than the %s cash deposit worked out from the original order total; the owner has to decide how such an order is treated',
                    private.qar_text(o.net_payable_minor), private.qar_text((private.deposit_quote(o.total_minor)).amount_minor));
    end if;
  end if;

  if p_to not in ('on_hold', 'cancelled') then
    -- PLAT-0018: the calculated deposit is a RECOMMENDATION. Whether it has been paid in full does not hold an order back: authorised staff decide when the deposit is
    -- sufficiently paid and move the order on. The amount paid is whatever was recorded; nothing is invented, rounded or turned into a discount here.
    fp_gate := fp ->> 'required_before_status';
    if fp_gate is not null and private.status_order(p_to) >= private.status_order(fp_gate) and o.amount_paid_minor < o.net_payable_minor then
      return 'the order must be paid in full before ' || fp_gate;
    end if;
  end if;
  return null;
end;
$$;
revoke all on function private.transition_block_reason(public.orders, text, smallint) from public;
