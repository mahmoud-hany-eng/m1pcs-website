-- Flexible official order numbering (PLAT-0019). Only the OFFICIAL ORDER number (YY + 1 + at least three digits, for example 261020) changes: customer, quotation, receipt, refund and
-- historical (H-) numbering are untouched, and so is every existing order, payment, cost, loyalty entry, receipt and report. Nothing here reads or writes a date used for reporting.
--   * The numbers are NOT strictly increasing any more. Per Qatar year the counter is a CURSOR ("the last number the staff created or picked"). The next suggested number is the first FREE number
--     after the highest number that is used or reserved at or below the cursor. Free = no order has it (as order_ref or legacy_ref), it is not reserved, and it was not issued to a genuine order
--     that has since been deleted. So deleting the latest unissued or test order frees its number again, and a manually picked number moves the cursor to it (lower or higher), skipping occupied
--     and reserved numbers. One year never touches another (the scope is the year), and the suggestion never fills an old gap on its own.
--   * Reserved numbers: private.order_ref_reservations (the nine the owner already holds outside the system, 261001 to 261009, which the reconciliation and the import consume one by one),
--     and private.order_ref_ledger, which remembers every official number and whether it was ever ISSUED (the order left "pending/awaiting deposit", received money, or got
--     a receipt file, or is an imported genuine sale). A deleted order's number is released again only if it was never issued, or the order was designated a test order.
--   * Creation: the number is chosen inside the order insert (private.next_code('O') -> private.issue_order_ref), under a per-year advisory lock, so two sessions never get the same number and a
--     failed or abandoned creation consumes nothing (the cursor moves in the same transaction as the order). A manual number is passed in the transaction setting m1.requested_order_ref by the
--     website's gateway statement and is validated here again (format, year, used, reserved).
--   * admin.next_order_ref_preview() and admin.check_order_ref() are READ ONLY (they consume nothing); admin.assign_order_reference accepts a number the owner holds (consuming its reservation).
-- The earlier definitions, kept for supabase/release/flexible_order_numbering_rollback.sql
create table if not exists private.release_function_backups (signature text primary key, def text not null);
alter table private.release_function_backups enable row level security;
revoke all on table private.release_function_backups from public, anon, authenticated, service_role;
insert into private.release_function_backups (signature, def)
select 'plat0019:' || sig, pg_get_functiondef(sig::regprocedure)
from (values ('private.reference_counter_guard()'), ('private.next_code(text)'), ('admin.assign_order_reference(uuid,text)')) v (sig)
on conflict (signature) do nothing;

create table if not exists private.order_ref_reservations (
  ref text primary key check (ref ~ '^[0-9]{2}1[0-9]{3,}$'),
  reason text not null check (reason in ('owner_held')),
  note text,
  created_at timestamptz not null default now()
);
create table if not exists private.order_ref_ledger (
  ref text primary key check (ref ~ '^[0-9]{2}1[0-9]{3,}$'),
  order_id uuid not null,
  issued boolean not null default false,
  created_at timestamptz not null default now()
);
alter table private.order_ref_reservations enable row level security;
alter table private.order_ref_ledger enable row level security;
revoke all on table private.order_ref_reservations, private.order_ref_ledger from public, anon, authenticated, service_role;

-- The order counter is now a cursor that may move back; every other counter still never goes back and none is ever deleted.
create or replace function private.reference_counter_guard()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if tg_op = 'UPDATE' and new.last_value < old.last_value
     and not (old.kind = 'O' and coalesce(current_setting('m1.order_cursor', true), '') = 'on') then
    raise exception 'a reference counter never goes back' using errcode = '55000';
  end if;
  if tg_op = 'DELETE' or tg_op = 'TRUNCATE' then
    raise exception 'a reference counter is never deleted' using errcode = '55000';
  end if;
  return new;
end;
$$;
revoke all on function private.reference_counter_guard() from public;

-- Keeps the ledger of official numbers (and whether each was issued) up to date; also consumes an owner-held reservation once an order holds the number.
create or replace function private.order_ref_ledger_sync()
returns trigger
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  was_issued boolean;
begin
  if new.order_ref !~ '^[0-9]{2}1[0-9]{3,}$' then
    return new;
  end if;
  was_issued := new.origin = 'historical_import' or new.status not in ('pending_confirmation', 'awaiting_deposit') or new.amount_paid_minor > 0;
  insert into private.order_ref_ledger as l (ref, order_id, issued) values (new.order_ref, new.id, was_issued)
  on conflict (ref) do update set order_id = excluded.order_id, issued = l.issued or excluded.issued;
  delete from private.order_ref_reservations where ref = new.order_ref and reason = 'owner_held';
  return new;
end;
$$;
revoke all on function private.order_ref_ledger_sync() from public;
drop trigger if exists orders_order_ref_ledger on public.orders;
create trigger orders_order_ref_ledger after insert or update of order_ref, status, amount_paid_minor on public.orders for each row execute function private.order_ref_ledger_sync();

create or replace function private.order_ref_ledger_receipt()
returns trigger
language plpgsql
volatile
security definer
set search_path = ''
as $$
begin
  update private.order_ref_ledger set issued = true where order_id = new.order_id;
  return new;
end;
$$;
revoke all on function private.order_ref_ledger_receipt() from public;
drop trigger if exists order_receipts_ref_ledger on private.order_receipts;
create trigger order_receipts_ref_ledger after insert on private.order_receipts for each row execute function private.order_ref_ledger_receipt();

-- The numbers (the part after "YY1") that are not free in one year.
create or replace function private.order_ref_taken(p_yy text)
returns setof bigint
language sql
stable
security definer
set search_path = ''
as $$
  select substr(o.order_ref, 4)::bigint from public.orders o where o.order_ref ~ ('^' || p_yy || '1[0-9]{3,}$')
  union
  select substr(o.legacy_ref, 4)::bigint from public.orders o where o.legacy_ref ~ ('^' || p_yy || '1[0-9]{3,}$')
  union
  select substr(r.ref, 4)::bigint from private.order_ref_reservations r where r.ref ~ ('^' || p_yy || '1[0-9]{3,}$')
  union
  -- issued to a genuine order that was later deleted: kept, unless the order was designated a test order
  select substr(l.ref, 4)::bigint from private.order_ref_ledger l
   where l.ref ~ ('^' || p_yy || '1[0-9]{3,}$') and l.issued
     and not exists (select 1 from public.orders o where o.id = l.order_id)
     and not exists (select 1 from private.test_order_marks m where m.order_id = l.order_id and m.removed_at is null)
$$;
revoke all on function private.order_ref_taken(text) from public;

create or replace function private.suggest_order_ref(p_yy text)
returns text
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  cursor_value bigint := coalesce((select c.last_value from private.reference_counters c where c.kind = 'O' and c.scope = p_yy), 0);
  eff bigint;
  cand bigint;
begin
  select coalesce(max(t), 0) into eff from private.order_ref_taken(p_yy) t where t <= cursor_value;
  cand := eff + 1;
  while exists (select 1 from private.order_ref_taken(p_yy) t where t = cand) loop
    cand := cand + 1;
  end loop;
  return p_yy || '1' || private.ref_seq(cand, 3);
end;
$$;
revoke all on function private.suggest_order_ref(text) from public;

-- null when the number can be used; otherwise the sentence the staff member reads
create or replace function private.order_ref_problem(p_ref text)
returns text
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  want text := btrim(coalesce(p_ref, ''));
  yy int;
  now_yy int := to_char(now() at time zone 'Asia/Qatar', 'YY')::int;
begin
  if want = '' then
    return 'Enter an order number.';
  end if;
  if want !~ '^[0-9]{2}1[0-9]{3,}$' then
    return 'An order number is the year, a 1 and at least three digits, for example 261020.';
  end if;
  yy := substr(want, 1, 2)::int;
  if yy > now_yy then
    return 'The year in this order number has not started yet.';
  end if;
  if yy < 20 then
    return 'The year in this order number is too old.';
  end if;
  if exists (select 1 from public.orders o where o.order_ref = want or o.legacy_ref = want) then
    return 'The order number ' || want || ' is already used by another order.';
  end if;
  if exists (select 1 from private.order_ref_reservations r where r.ref = want) then
    return 'The order number ' || want || ' is reserved and cannot be used.';
  end if;
  if substr(want, 4)::bigint in (select t from private.order_ref_taken(substr(want, 1, 2)) t) then
    return 'The order number ' || want || ' was issued to an order that no longer exists and is kept reserved.';
  end if;
  return null;
end;
$$;
revoke all on function private.order_ref_problem(text) from public;

-- The number for a NEW order: the one the staff member picked (transaction setting m1.requested_order_ref) or the next free one. Runs inside the order insert.
create or replace function private.issue_order_ref()
returns text
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  req text := nullif(btrim(coalesce(current_setting('m1.requested_order_ref', true), '')), '');
  now_yy text := to_char(now() at time zone 'Asia/Qatar', 'YY');
  v_scope text;
  v_ref text;
  problem text;
begin
  perform set_config('m1.requested_order_ref', '', true);
  if req is null then
    v_scope := now_yy;
    perform pg_advisory_xact_lock(hashtextextended('order_ref:' || v_scope, 0));
    v_ref := private.suggest_order_ref(v_scope);
  else
    if req !~ '^[0-9]{2}1[0-9]{3,}$' then
      raise exception '%', private.order_ref_problem(req) using errcode = '55000';
    end if;
    v_scope := substr(req, 1, 2);
    perform pg_advisory_xact_lock(hashtextextended('order_ref:' || v_scope, 0));
    problem := private.order_ref_problem(req);
    if problem is not null then
      raise exception '%', problem using errcode = '55000';
    end if;
    v_ref := req;
  end if;
  perform set_config('m1.order_cursor', 'on', true);
  insert into private.reference_counters as c (kind, scope, last_value) values ('O', v_scope, substr(v_ref, 4)::bigint)
  on conflict (kind, scope) do update set last_value = excluded.last_value;
  perform set_config('m1.order_cursor', '', true);
  return v_ref;
end;
$$;
revoke all on function private.issue_order_ref() from public;

create or replace function private.next_code(p_prefix text)
returns text
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  n bigint;
  yy text := to_char(now() at time zone 'Asia/Qatar', 'YY');
begin
  case p_prefix
    when 'C' then return 'C' || yy || private.ref_seq(private.issue_ref('C', yy), 5);
    when 'O' then return private.issue_order_ref();
    when 'Q' then n := nextval('private.quotation_code_seq');
    when 'R' then n := nextval('private.receipt_code_seq');
    else raise exception 'unknown reference prefix %', p_prefix using errcode = '22023';
  end case;
  return p_prefix || '-' || to_char(now() at time zone 'Asia/Qatar', 'YYMM') || '-' || lpad(n::text, 5, '0');
end;
$$;

-- Backfill: every existing official order number enters the ledger; the owner's nine numbers (261001 to 261009) are held until an order is given each of them. An older number that is simply
-- unused (a gap, for example because orders are fulfilled in a different sequence) is NOT reserved: it stays available for a manual choice, and the automatic suggestion never goes back to it.
insert into private.order_ref_ledger (ref, order_id, issued)
select o.order_ref, o.id, (o.origin = 'historical_import' or o.status not in ('pending_confirmation', 'awaiting_deposit') or o.amount_paid_minor > 0
                           or exists (select 1 from private.order_receipts r where r.order_id = o.id))
from public.orders o where o.order_ref ~ '^[0-9]{2}1[0-9]{3,}$'
on conflict (ref) do nothing;
insert into private.order_ref_reservations (ref, reason, note)
select n, 'owner_held', 'The owner already holds this number outside the system; an order is given it by the reconciliation or the import.'
from unnest(array['261001', '261002', '261003', '261004', '261005', '261006', '261007', '261008', '261009']) n
where not exists (select 1 from public.orders o where o.order_ref = n or o.legacy_ref = n)
on conflict (ref) do nothing;

-- Read only: what the next order would be called, and whether a number can be used. They consume nothing.
create or replace function admin.next_order_ref_preview()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  yy text := to_char(now() at time zone 'Asia/Qatar', 'YY');
begin
  perform private.require_permission('orders.create');
  return jsonb_build_object('order_ref', private.suggest_order_ref(yy), 'year', 2000 + yy::int);
end;
$$;

create or replace function admin.check_order_ref(p_ref text)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  problem text;
begin
  perform private.require_permission('orders.create');
  problem := private.order_ref_problem(p_ref);
  return jsonb_build_object('ok', problem is null, 'order_ref', btrim(coalesce(p_ref, '')), 'problem', problem);
end;
$$;

-- The owner's assignment of a number to an existing (imported) order: any year up to the current one, if the number is free or one of the nine the owner holds. The cursor is not moved.
create or replace function admin.assign_order_reference(p_order_id uuid, p_ref text)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  o public.orders%rowtype;
  want text := btrim(coalesce(p_ref, ''));
  held boolean;
  problem text;
begin
  perform private.require_permission('references.manage');
  if want !~ '^[0-9]{2}1[0-9]{3,}$' then
    raise exception 'an official order number is the year, a 1 and at least three digits, for example 261007' using errcode = '22023';
  end if;
  select * into o from public.orders where id = p_order_id for update;
  if not found then
    raise exception 'this order does not exist' using errcode = '22023';
  end if;
  if o.order_ref ~ '^[0-9]{2}1[0-9]{3,}$' then
    raise exception 'this order already has the official number %', o.order_ref using errcode = '55000';
  end if;
  if exists (select 1 from public.orders x where (x.order_ref = want or x.legacy_ref = want) and x.id <> o.id) then
    raise exception 'the number % is already used by another order', want using errcode = '55000';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('order_ref:' || substr(want, 1, 2), 0));
  held := exists (select 1 from private.order_ref_reservations r where r.ref = want and r.reason = 'owner_held');
  if not held then
    problem := private.order_ref_problem(want);
    if problem is not null then
      raise exception '%', problem using errcode = '55000';
    end if;
  end if;
  perform private.set_write_ctx(true);
  update public.orders set legacy_ref = coalesce(legacy_ref, order_ref), order_ref = want where id = o.id;
  perform private.audit('order.reference_assigned', 'order', o.id::text, jsonb_build_object('from', o.order_ref, 'to', want));
  return jsonb_build_object('order_id', o.id, 'order_ref', want, 'previous_ref', o.order_ref);
end;
$$;

do $grants$
declare
  f text;
begin
  foreach f in array array['admin.next_order_ref_preview()', 'admin.check_order_ref(text)', 'admin.assign_order_reference(uuid, text)'] loop
    execute format('revoke all on function %s from public, anon, service_role', f);
    execute format('grant execute on function %s to authenticated, m1_staff_gateway', f);
  end loop;
end
$grants$;
