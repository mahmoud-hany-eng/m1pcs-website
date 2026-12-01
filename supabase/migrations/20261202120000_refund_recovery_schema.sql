-- PLAT-0011 (cost recovery): the schema half. ADDITIVE ONLY: one new private table, three new columns on the import rows, and the lists of two existing
-- checks widened. Nothing is dropped, rewritten or backfilled, and no existing row changes.
--
-- Why a separate ledger. A refund gives money back; when the product comes back (or its cost is otherwise recovered) the business also gets some of its direct
-- cost back. The owner enters that amount, which may be ANY non-negative amount including exactly 0, and it may be larger or smaller than the refund. The
-- original order, its payments and its cost entries are never rewritten: the recovery is its own record, tied to the refund, and the reports subtract it.
--
--   private.refund_cost_recoveries   one row per refund that has a recovery decision. amount_minor NULL means "not stated" (the owner has not said what was
--                                    recovered); 0 means "nothing was recovered". The two are never confused. The row is PRIVATE: a customer can read
--                                    public.order_refunds (their own), so nothing about recovered cost may live there.
--
-- When is a recovery recognised? Only while its refund is CONFIRMED (a pending proposal reduces nothing; a cancelled, failed or corrected refund has none),
-- which is why the status is not stored a second time here: it is read from the refund, so the two can never disagree.

-- ---------------------------------------------------------------------------------------------------------------
-- 1. The existing lists learn the new operation and event (nothing in them is removed).
-- ---------------------------------------------------------------------------------------------------------------
alter table private.idempotency_keys drop constraint if exists idempotency_keys_operation_check;
alter table private.idempotency_keys add constraint idempotency_keys_operation_check
  check (operation in ('payment.record', 'order.create', 'loyalty.adjust', 'refund.create', 'refund.confirm', 'refund.cancel', 'refund.correct', 'refund.loyalty', 'refund.recovery'));

alter table private.order_refund_events drop constraint if exists order_refund_events_event_check;
alter table private.order_refund_events add constraint order_refund_events_event_check
  check (event in ('requested', 'issued_on_record', 'confirmed', 'cancelled', 'failed', 'corrected', 'allocated', 'imported',
                   'loyalty_applied', 'loyalty_waived', 'loyalty_blocked', 'loyalty_reversed', 'cost_recovery'));

-- ---------------------------------------------------------------------------------------------------------------
-- 2. The recovery ledger.
-- ---------------------------------------------------------------------------------------------------------------
create table if not exists private.refund_cost_recoveries (
  refund_id uuid primary key references public.order_refunds (id) on delete restrict,
  -- The order whose direct cost this recovery reverses. Null ONLY for an unallocated historical refund (it then needs the owner's verification below).
  order_id uuid references public.orders (id) on delete restrict,
  -- Integer QAR minor units. NULL = not stated. 0 = explicitly nothing recovered. Any other value is a real recovery.
  amount_minor bigint check (amount_minor is null or amount_minor between 0 and 10000000000),
  -- The date the recovery is recognised in the reports. Null means "the refund's own date". It may differ (the product came back later, or earlier).
  effective_date date check (effective_date is null or effective_date between date '2020-01-01' and date '2100-01-01'),
  basis text not null check (basis in ('owner_entered', 'imported_file', 'import_review')),
  -- For an UNALLOCATED historical refund: the owner verified that this amount reverses a cost that is recognised in the reports. Without it, nothing is credited.
  verified boolean not null default false,
  note text check (note is null or char_length(note) <= 500),
  revision integer not null default 1 check (revision >= 1),
  created_by uuid,
  created_at timestamptz not null default now(),
  updated_by uuid,
  updated_at timestamptz not null default now(),
  constraint refund_recovery_unallocated_verified check (order_id is not null or verified or amount_minor is null or amount_minor = 0)
);
alter table private.refund_cost_recoveries enable row level security;
revoke all on table private.refund_cost_recoveries from public, anon, authenticated, service_role;
create index if not exists refund_cost_recoveries_order_idx on private.refund_cost_recoveries (order_id) where order_id is not null;

create or replace trigger refund_cost_recoveries_write_guard before insert or update on private.refund_cost_recoveries
  for each row execute function private.require_write_ctx();
create or replace trigger refund_cost_recoveries_no_delete before delete on private.refund_cost_recoveries
  for each row execute function private.forbid_mutation();
create or replace trigger refund_cost_recoveries_no_truncate before truncate on private.refund_cost_recoveries
  for each statement execute function private.forbid_mutation();

-- ---------------------------------------------------------------------------------------------------------------
-- 3. The import rows carry the recovery of a refund row.
--      refund_recovery_file_minor  what the FILE said (a dedicated column), read-only after staging; it is part of the duplicate fingerprint.
--      refund_recovery_minor       what will be recorded: the file's value, or what the owner entered / confirmed on the review screen. NULL = not stated.
--      refund_recovery_decided     true once the file gave a value, or the owner entered / confirmed one (including 0, or "not stated").
-- ---------------------------------------------------------------------------------------------------------------
alter table private.historical_import_rows add column if not exists refund_recovery_file_minor bigint
  check (refund_recovery_file_minor is null or refund_recovery_file_minor between 0 and 10000000000);
alter table private.historical_import_rows add column if not exists refund_recovery_minor bigint
  check (refund_recovery_minor is null or refund_recovery_minor between 0 and 10000000000);
alter table private.historical_import_rows add column if not exists refund_recovery_decided boolean not null default false;
alter table private.historical_import_rows drop constraint if exists hist_row_recovery_only_refunds;
alter table private.historical_import_rows add constraint hist_row_recovery_only_refunds
  check (kind = 'refund' or (refund_recovery_file_minor is null and refund_recovery_minor is null and not refund_recovery_decided));

-- The owner's decisions about import rows use the existing decision ledger: "this unallocated recovery really reverses a recognised cost" joins the three it
-- already holds. Nothing in the old list is removed.
alter table private.historical_import_resolutions drop constraint if exists historical_import_resolutions_resolution_check;
alter table private.historical_import_resolutions add constraint historical_import_resolutions_resolution_check
  check (resolution in ('keep_separate', 'import_anyway', 'leave_unallocated', 'verify_unallocated_recovery'));

-- ---------------------------------------------------------------------------------------------------------------
-- 4. A recovery can never exceed the cost that is still recorded. The recovery functions check this when they write; this guard checks it from the other
--    side: an order's recorded cost may not be lowered (an entry voided, or its amount reduced, or deleted) below what refunds already claim to have
--    recovered. The owner is told which refunds to correct first. Both sides take the order's row lock, so two people cannot slip past each other.
-- ---------------------------------------------------------------------------------------------------------------
create or replace function private.order_costs_recovery_guard()
returns trigger
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_order uuid := coalesce(old.order_id, new.order_id);
  recorded bigint;
  claimed bigint;
begin
  if tg_op = 'UPDATE' and (old.status <> 'active' or (new.status = 'active' and new.amount_minor >= old.amount_minor)) then
    return null;
  end if;
  perform 1 from public.orders where id = v_order for update;
  select coalesce(sum(c.amount_minor), 0) into recorded from private.order_costs c where c.order_id = v_order and c.status = 'active';
  select coalesce(sum(x.amount_minor), 0) into claimed
    from private.refund_cost_recoveries x join public.order_refunds r on r.id = x.refund_id
   where r.order_id = v_order and r.status in ('pending', 'confirmed');
  if claimed > recorded then
    raise exception 'refunds on this order record QAR % of recovered product cost, which is more than the QAR % of direct cost that would remain recorded. Correct those refunds'' recovered cost first, then change the cost entries.',
      to_char(claimed / 100.0, 'FM999999999999990.00'), to_char(recorded / 100.0, 'FM999999999999990.00') using errcode = '55000';
  end if;
  return null;
end;
$$;
revoke all on function private.order_costs_recovery_guard() from public, anon, authenticated, service_role;
drop trigger if exists order_costs_recovery_guard on private.order_costs;
create trigger order_costs_recovery_guard after update or delete on private.order_costs for each row execute function private.order_costs_recovery_guard();

-- ---------------------------------------------------------------------------------------------------------------
-- 5. Self-checks. A mistake here fails the whole migration (one transaction), so nothing is left half-made.
-- ---------------------------------------------------------------------------------------------------------------
do $$
begin
  if not (select relrowsecurity from pg_class where oid = 'private.refund_cost_recoveries'::regclass) then
    raise exception 'private.refund_cost_recoveries must have row level security';
  end if;
  if has_table_privilege('anon', 'private.refund_cost_recoveries', 'select') or has_table_privilege('authenticated', 'private.refund_cost_recoveries', 'select')
     or has_table_privilege('service_role', 'private.refund_cost_recoveries', 'select') then
    raise exception 'private.refund_cost_recoveries must not be readable through the API';
  end if;
  if exists (select 1 from private.security_audit()) then
    raise exception 'security audit failed after the recovery schema: %', (select string_agg(check_name || ' ' || detail, '; ') from private.security_audit());
  end if;
end;
$$;
