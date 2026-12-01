-- PLAT-0011, migration 1 of 2: refunds (schema). Additive and forward-only: nothing is dropped, rewritten or deleted, and no existing order, payment,
-- cost, loyalty entry or import row is touched.
--
-- WHAT A REFUND IS HERE (and what it is not)
--   * A refund is a RECORD that money is, or is to be, returned to a customer after a sale. Recording it does not move money: nothing in this system
--     transfers money, and a refund starts as PENDING until the owner says the money was actually returned (CONFIRMED).
--   * It is NOT a payment reversal. A payment reversal corrects a payment that was recorded by mistake (public.payments, unchanged) and changes what the
--     order has been PAID. A refund is a commercial event after a valid sale: the order's total, its payments, its items and its cost entries are never
--     changed, and amount_paid_minor / balance_due_minor keep their meaning. The unused 'refund' entry type of public.payments stays unused on purpose:
--     writing a refund there would make a fully paid order owe money again and would deduct the same amount twice.
--   * Refunds are reported by their own date (refund_date, Qatar time). A refund never rewrites the month in which the sale was recognised.
--
-- TABLES (all closed to anon and service_role; customers read only the customer-safe public table, only for their own orders)
--   public.order_refunds        the refund: amount, status, method, date, reference. No internal reason or note.
--   public.order_refund_items   the order lines a refund was calculated from (documentation only: it never restocks anything or changes a cost).
--   private.order_refund_details   the staff reason, internal notes and who did it.
--   private.order_refund_events    append-only history of every step (requested, confirmed, cancelled, failed, corrected, loyalty decisions, allocation).
--   private.refund_loyalty         the loyalty decision of a refund and the ledger entry it created (never a rewritten award).
--   private.refund_import_provenance   which import row a historical refund came from.

-- ---------------------------------------------------------------------------------------------------------------
-- 1. Permissions: owner only. No other role is given a refund permission.
-- ---------------------------------------------------------------------------------------------------------------
insert into private.permissions (code, description) values
  ('refunds.read', 'See refunds, the refund report and refund documents'),
  ('refunds.manage', 'Record, confirm, cancel and correct refunds, and decide their loyalty adjustment (owner only)')
on conflict (code) do nothing;
insert into private.role_permissions (role_code, permission_code) values ('owner', 'refunds.read'), ('owner', 'refunds.manage') on conflict do nothing;

-- ---------------------------------------------------------------------------------------------------------------
-- 2. The existing idempotency ledger learns the refund operations (the operation list is a check; nothing in it is removed).
-- ---------------------------------------------------------------------------------------------------------------
alter table private.idempotency_keys drop constraint if exists idempotency_keys_operation_check;
alter table private.idempotency_keys add constraint idempotency_keys_operation_check
  check (operation in ('payment.record', 'order.create', 'loyalty.adjust', 'refund.create', 'refund.confirm', 'refund.cancel', 'refund.correct', 'refund.loyalty'));

-- ---------------------------------------------------------------------------------------------------------------
-- 3. Refund references: RF-YYMM-NNNNN, numbered by their own sequence (the month is the Qatar month the refund was recorded).
-- ---------------------------------------------------------------------------------------------------------------
create sequence if not exists private.refund_code_seq;
create or replace function private.next_refund_ref()
returns text
language sql
volatile
set search_path = ''
as $$ select 'RF-' || to_char(now() at time zone 'Asia/Qatar', 'YYMM') || '-' || lpad(nextval('private.refund_code_seq')::text, 5, '0') $$;
revoke all on function private.next_refund_ref() from public;

-- ---------------------------------------------------------------------------------------------------------------
-- 4. The refund ledger.
-- ---------------------------------------------------------------------------------------------------------------
create table if not exists public.order_refunds (
  id uuid primary key default gen_random_uuid(),
  refund_ref text not null unique check (refund_ref ~ '^RF-[0-9]{4}-[0-9]{5}$'),
  -- The order refunded. Null ONLY for a historical refund that could not be tied to an order ("unallocated"): it then has no customer either.
  order_id uuid references public.orders (id) on delete restrict,
  customer_id uuid references public.customers (id) on delete restrict,
  allocation text not null check (allocation in ('order', 'unallocated')),
  source text not null default 'staff' check (source in ('staff', 'historical_import')),
  -- pending: recorded, money not yet returned. confirmed: the owner states it was returned. cancelled / failed: a pending refund that did not happen.
  -- corrected: a confirmed refund recorded in error (the money transfer, if there was one, is NOT reversed by this; the record is withdrawn).
  status text not null check (status in ('pending', 'confirmed', 'cancelled', 'failed', 'corrected')),
  scope text not null check (scope in ('full', 'partial')),
  amount_minor bigint not null check (amount_minor > 0 and amount_minor <= 10000000000),
  currency char(3) not null default 'QAR' check (currency = 'QAR'),
  method text not null check (method in ('cash', 'fawran', 'bank_transfer', 'card', 'other')),
  -- The date the refund is reported under (Qatar). For a pending refund it is the planned date; at confirmation it becomes the date the money was returned.
  refund_date date not null check (refund_date between date '2020-01-01' and date '2100-12-31'),
  -- Does it reduce recognised revenue? Yes for an order that was completed (or a historical order); no for a cancelled order, whose sale was never recognised.
  revenue_effect boolean not null,
  -- The processor's or bank's own reference (for example the Fawran transaction number). Shown on the customer's refund document.
  reference text check (reference is null or char_length(reference) <= 120),
  created_at timestamptz not null default now(),
  confirmed_at timestamptz,
  status_changed_at timestamptz not null default now(),
  constraint refund_allocation_shape check (
    (allocation = 'order' and order_id is not null and customer_id is not null)
    or (allocation = 'unallocated' and order_id is null and customer_id is null and source = 'historical_import')),
  constraint refund_confirmed_shape check ((status in ('confirmed', 'corrected')) = (confirmed_at is not null)),
  constraint refund_unallocated_is_revenue check (allocation = 'order' or revenue_effect)
);
alter table public.order_refunds enable row level security;
create index if not exists order_refunds_order_idx on public.order_refunds (order_id, refund_date);
create index if not exists order_refunds_date_idx on public.order_refunds (refund_date) where status = 'confirmed';
create index if not exists order_refunds_customer_idx on public.order_refunds (customer_id) where customer_id is not null;

create table if not exists public.order_refund_items (
  refund_id uuid not null references public.order_refunds (id) on delete restrict,
  item_id uuid not null references public.order_items (id) on delete restrict,
  quantity integer not null check (quantity > 0),
  -- What those units were priced at on the order (quantity x unit price). A record of how the refund was worked out, never a stock or cost movement.
  line_minor bigint not null check (line_minor >= 0),
  primary key (refund_id, item_id)
);
alter table public.order_refund_items enable row level security;

create table if not exists private.order_refund_details (
  refund_id uuid primary key references public.order_refunds (id) on delete restrict,
  reason text not null check (char_length(btrim(reason)) between 3 and 500),
  internal_notes text check (internal_notes is null or char_length(internal_notes) <= 1000),
  requested_by uuid,
  confirmed_by uuid
);
alter table private.order_refund_details enable row level security;
revoke all on table private.order_refund_details from public, anon, authenticated, service_role;

create table if not exists private.order_refund_events (
  id bigint generated always as identity primary key,
  refund_id uuid not null references public.order_refunds (id) on delete restrict,
  event text not null check (event in ('requested', 'issued_on_record', 'confirmed', 'cancelled', 'failed', 'corrected', 'allocated', 'imported',
                                       'loyalty_applied', 'loyalty_waived', 'loyalty_blocked', 'loyalty_reversed')),
  from_status text,
  to_status text,
  actor uuid,
  reason text check (reason is null or char_length(reason) <= 500),
  details jsonb not null default '{}'::jsonb check (jsonb_typeof(details) = 'object'),
  at timestamptz not null default now()
);
alter table private.order_refund_events enable row level security;
revoke all on table private.order_refund_events from public, anon, authenticated, service_role;
create index if not exists order_refund_events_refund_idx on private.order_refund_events (refund_id, id);

-- The loyalty decision of a refund. Open policy questions OQ-0009 (points on refunds) and OQ-0010 (negative balances) are NOT decided by this code: a refund
-- is recorded whatever happens here, the owner decides per refund, and the proposal follows only the rule the system already has (points are floor-rounded).
create table if not exists private.refund_loyalty (
  refund_id uuid primary key references public.order_refunds (id) on delete restrict,
  -- not_applicable: no points were earned on the order (or none can be tied to it). pending_review: waiting for the owner. applied: a ledger entry was
  -- made. blocked: the proposed points exceed the balance (they were spent) and a balance may not go negative. waived: the owner left the points unchanged.
  -- reversed: an applied adjustment was given back because the refund was corrected.
  status text not null check (status in ('not_applicable', 'pending_review', 'applied', 'blocked', 'waived', 'reversed')),
  -- What the owner chose when recording a pending refund; it is carried out when the refund is confirmed.
  intent text check (intent is null or intent in ('apply', 'leave')),
  points_proposed integer not null default 0 check (points_proposed >= 0),
  points_applied integer not null default 0 check (points_applied >= 0),
  entry_id uuid unique references public.loyalty_ledger (id) on delete restrict,
  reversal_entry_id uuid unique references public.loyalty_ledger (id) on delete restrict,
  note text check (note is null or char_length(note) <= 500),
  decided_by uuid,
  decided_at timestamptz,
  constraint refund_loyalty_applied_shape check ((status in ('applied', 'reversed')) = (entry_id is not null)),
  constraint refund_loyalty_reversed_shape check ((status = 'reversed') = (reversal_entry_id is not null))
);
alter table private.refund_loyalty enable row level security;
revoke all on table private.refund_loyalty from public, anon, authenticated, service_role;

create table if not exists private.refund_import_provenance (
  refund_id uuid primary key references public.order_refunds (id) on delete restrict,
  batch_id uuid not null references private.historical_import_batches (id) on delete restrict,
  row_id uuid not null references private.historical_import_rows (id) on delete restrict,
  source_fingerprint text not null check (source_fingerprint ~ '^[0-9a-f]{64}$'),
  source_row_number integer not null check (source_row_number >= 2),
  imported_by uuid,
  imported_at timestamptz not null default now()
);
alter table private.refund_import_provenance enable row level security;
revoke all on table private.refund_import_provenance from public, anon, authenticated, service_role;
-- The same refund line is never imported twice.
create unique index if not exists refund_import_one_per_fingerprint on private.refund_import_provenance (source_fingerprint);
create unique index if not exists refund_import_one_per_row on private.refund_import_provenance (row_id);
create index if not exists refund_import_batch_idx on private.refund_import_provenance (batch_id);

-- ---------------------------------------------------------------------------------------------------------------
-- 5. Guards. A refund row is created and changed only by the staff functions (write flag), its amount and identity never change, and its status moves only
--    along the allowed paths. Nothing is deleted or truncated (the synthetic cleanup switches the delete guard off inside its own transaction, as for every ledger).
-- ---------------------------------------------------------------------------------------------------------------
create or replace function private.guard_refund_update()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.id is distinct from old.id or new.refund_ref is distinct from old.refund_ref or new.amount_minor is distinct from old.amount_minor
     or new.currency is distinct from old.currency or new.source is distinct from old.source or new.revenue_effect is distinct from old.revenue_effect
     or new.created_at is distinct from old.created_at then
    raise exception 'a refund''s identity, amount and kind can never be changed; correct it and record a new one' using errcode = '55000';
  end if;
  -- whether a refund is full or partial is known only once it belongs to an order: an unallocated historical refund is labelled when it is tied to one
  if new.scope is distinct from old.scope and not (old.allocation = 'unallocated' and new.allocation = 'order') then
    raise exception 'a refund''s identity, amount and kind can never be changed; correct it and record a new one' using errcode = '55000';
  end if;
  -- an unallocated historical refund may be tied to an order exactly once; nothing else about the order link ever changes
  if (new.order_id is distinct from old.order_id or new.customer_id is distinct from old.customer_id or new.allocation is distinct from old.allocation)
     and not (old.allocation = 'unallocated' and new.allocation = 'order' and new.order_id is not null) then
    raise exception 'the order of a refund can only be set once, on an unallocated historical refund' using errcode = '55000';
  end if;
  if new.status is distinct from old.status then
    if not ((old.status = 'pending' and new.status in ('confirmed', 'cancelled', 'failed')) or (old.status = 'confirmed' and new.status = 'corrected')) then
      raise exception 'a % refund cannot become %', old.status, new.status using errcode = '55000';
    end if;
  elsif new.method is distinct from old.method or new.refund_date is distinct from old.refund_date or new.reference is distinct from old.reference
        or new.confirmed_at is distinct from old.confirmed_at then
    raise exception 'the method, date and reference of a refund change only when it is confirmed' using errcode = '55000';
  end if;
  if old.status <> 'pending' and (new.method is distinct from old.method or new.refund_date is distinct from old.refund_date or new.reference is distinct from old.reference) then
    raise exception 'a refund that is no longer pending keeps its method, date and reference' using errcode = '55000';
  end if;
  return new;
end;
$$;
revoke all on function private.guard_refund_update() from public;

create trigger order_refunds_insert_guard before insert on public.order_refunds for each row execute function private.require_write_ctx();
create trigger order_refunds_update_guard before update on public.order_refunds for each row execute function private.require_write_ctx();
create trigger order_refunds_update_rules before update on public.order_refunds for each row execute function private.guard_refund_update();
create trigger order_refunds_no_delete before delete on public.order_refunds for each row execute function private.forbid_mutation();
create trigger order_refunds_no_truncate before truncate on public.order_refunds for each statement execute function private.forbid_mutation();

create trigger order_refund_items_insert_guard before insert on public.order_refund_items for each row execute function private.require_write_ctx();
create trigger order_refund_items_append_only before update or delete on public.order_refund_items for each row execute function private.forbid_mutation();
create trigger order_refund_items_no_truncate before truncate on public.order_refund_items for each statement execute function private.forbid_mutation();

create trigger order_refund_details_append_only before update or delete on private.order_refund_details for each row execute function private.forbid_mutation();
create trigger order_refund_details_no_truncate before truncate on private.order_refund_details for each statement execute function private.forbid_mutation();
create trigger order_refund_events_append_only before update or delete on private.order_refund_events for each row execute function private.forbid_mutation();
create trigger order_refund_events_no_truncate before truncate on private.order_refund_events for each statement execute function private.forbid_mutation();
create trigger refund_loyalty_update_guard before update on private.refund_loyalty for each row execute function private.require_write_ctx();
create trigger refund_loyalty_no_delete before delete on private.refund_loyalty for each row execute function private.forbid_mutation();
create trigger refund_loyalty_no_truncate before truncate on private.refund_loyalty for each statement execute function private.forbid_mutation();
create trigger refund_import_provenance_append_only before update or delete on private.refund_import_provenance for each row execute function private.forbid_mutation();
create trigger refund_import_provenance_no_truncate before truncate on private.refund_import_provenance for each statement execute function private.forbid_mutation();

-- ---------------------------------------------------------------------------------------------------------------
-- 6. Who can read what. A customer reads only the refunds of their own orders (pending or confirmed; never a cancelled, failed or corrected attempt) and
--    only the customer-safe columns of the public tables. Staff read through refunds.read. Nobody writes through the API.
-- ---------------------------------------------------------------------------------------------------------------
revoke all on table public.order_refunds, public.order_refund_items from anon, authenticated, service_role;
grant select on public.order_refunds, public.order_refund_items to authenticated, service_role;
create policy order_refunds_select_own on public.order_refunds for select to authenticated
  using (order_id is not null and private.owns_order(order_id) and status in ('pending', 'confirmed'));
create policy order_refunds_select_staff on public.order_refunds for select to authenticated using (private.has_permission('refunds.read'));
create policy order_refund_items_select_own on public.order_refund_items for select to authenticated
  using (exists (select 1 from public.order_refunds r where r.id = refund_id and r.order_id is not null and private.owns_order(r.order_id) and r.status in ('pending', 'confirmed')));
create policy order_refund_items_select_staff on public.order_refund_items for select to authenticated using (private.has_permission('refunds.read'));

-- ---------------------------------------------------------------------------------------------------------------
-- 7. The historical import learns refund rows (columns only; every existing row keeps its value, and every existing check still holds for purchases).
-- ---------------------------------------------------------------------------------------------------------------
alter table private.historical_import_rows drop constraint if exists historical_import_rows_kind_check;
alter table private.historical_import_rows add constraint historical_import_rows_kind_check
  check (kind in ('purchase', 'refund', 'ad_expense', 'invalid_summary', 'invalid'));
alter table private.historical_import_rows add column if not exists refund_minor bigint check (refund_minor is null or refund_minor between 1 and 10000000000);
alter table private.historical_import_rows add column if not exists refund_source text
  check (refund_source is null or refund_source in ('refund_column', 'revenue', 'cost', 'profit', 'owner', 'unresolved'));
alter table private.historical_import_rows add column if not exists refund_reference text check (refund_reference is null or char_length(refund_reference) <= 60);
alter table private.historical_import_rows add column if not exists refund_note text check (refund_note is null or char_length(refund_note) <= 200);
-- The owner's explicit choice of the original sale: a purchase row of the same file, OR an order that already exists. Neither means "unallocated".
alter table private.historical_import_rows add column if not exists refund_link_row integer check (refund_link_row is null or refund_link_row >= 2);
alter table private.historical_import_rows add column if not exists refund_link_order uuid references public.orders (id) on delete restrict;
alter table private.historical_import_rows add column if not exists refund_id uuid references public.order_refunds (id) on delete restrict;
alter table private.historical_import_rows drop constraint if exists hist_row_refund_shape;
alter table private.historical_import_rows add constraint hist_row_refund_shape check (kind <> 'refund' or (
  customer_name is not null and name_key <> '' and happened_on is not null and refund_minor is not null and refund_minor > 0
  and (revenue_minor is null or revenue_minor = 0) and fingerprint is not null and occurrence is not null));
alter table private.historical_import_rows drop constraint if exists hist_row_one_link;
alter table private.historical_import_rows add constraint hist_row_one_link check (refund_link_row is null or refund_link_order is null);
alter table private.historical_import_rows drop constraint if exists hist_row_refund_imported;
alter table private.historical_import_rows add constraint hist_row_refund_imported check ((kind = 'refund' and status = 'imported') = (refund_id is not null));
-- An imported row is either an order's row (order_id) or a refund's row (refund_id); the old rule "imported means it has an order" becomes "has an order or a refund".
alter table private.historical_import_rows drop constraint if exists hist_row_imported_has_order;
alter table private.historical_import_rows add constraint hist_row_imported_has_order
  check ((status = 'imported') = (order_id is not null or refund_id is not null));

-- The owner's decisions about refund rows of an import use the existing decision ledger: "leave this refund unallocated" and "record it anyway" join the
-- two decisions it already holds. Nothing in the old list is removed.
alter table private.historical_import_resolutions drop constraint if exists historical_import_resolutions_resolution_check;
alter table private.historical_import_resolutions add constraint historical_import_resolutions_resolution_check
  check (resolution in ('keep_separate', 'import_anyway', 'leave_unallocated'));
