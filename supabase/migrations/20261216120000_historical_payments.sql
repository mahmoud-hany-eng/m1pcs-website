-- Historical payment recording (PLAT-0019, Option A). A completed historical order (an imported WhatsApp sale) is recorded as SETTLED IN FULL on its completion date, with no payment ledger: the import
-- attests the settlement and the database refuses any payment on such an order. That stays the rule. This migration adds ONE narrow, owner-only, audited way to record the ACTUAL payments that made up
-- that settlement (their original amounts, dates and methods), for the cash-flow side of the reports, without ever counting the settlement twice:
--   * admin.record_historical_payments(order, payments, reason): permission import.manage (owner + second factor); the order must be an imported, delivered order that is paid in full and has NO payment
--     record; the payments (1 to 12) must add up EXACTLY to the order's recorded paid amount; all of them are written in one statement or none; repeating the same payments is answered as a replay and
--     writes nothing; different payments for an order that already has its record are refused. The order's totals, paid amount, balance, status, completion record, costs and loyalty are not touched
--     (the paid amount is not recomputed and no award is attempted), so revenue, cost and profit stay in the fulfilment period and only the cash by payment date changes.
--   * the historical-order guard is NOT switched off: it still refuses every payment and every tracking event on a historical order, except one payment inserted by that function for that order
--     (a transaction setting it alone makes, naming the order). Normal orders are untouched.
--   * admin.hist_payments(order): read only, what the staff form needs (the paid amount, whether payments can be recorded, and what was recorded).
-- The earlier guard is kept for the rollback (supabase/release/historical_payments_rollback.sql).
create table if not exists private.release_function_backups (signature text primary key, def text not null);
alter table private.release_function_backups enable row level security;
revoke all on table private.release_function_backups from public, anon, authenticated, service_role;
insert into private.release_function_backups (signature, def)
values ('plat0019b:private.refuse_on_historical_order()', pg_get_functiondef('private.refuse_on_historical_order()'::regprocedure))
on conflict (signature) do nothing;

create table if not exists private.historical_payment_records (
  order_id uuid primary key,
  recorded_by uuid,
  recorded_at timestamptz not null default now(),
  payments integer not null check (payments between 1 and 12),
  total_minor bigint not null check (total_minor > 0),
  fingerprint text not null check (fingerprint ~ '^[0-9a-f]{32}$'),
  reason text not null check (char_length(reason) between 3 and 500)
);
alter table private.historical_payment_records enable row level security;
revoke all on table private.historical_payment_records from public, anon, authenticated, service_role;
create or replace trigger historical_payment_records_append_only before update or delete on private.historical_payment_records
  for each row execute function private.forbid_mutation();

create or replace function private.refuse_on_historical_order()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if exists (select 1 from public.orders o where o.id = new.order_id and o.origin = 'historical_import') then
    -- the ONE exception: a payment written by admin.record_historical_payments for exactly this order, inside its own transaction
    if tg_table_name = 'payments' and coalesce(current_setting('m1.historical_payments', true), '') = new.order_id::text then
      return new;
    end if;
    raise exception 'this is a historical order: it has no payment ledger or tracking, and none can be added (its settlement was attested by the owner at import)'
      using errcode = '55000';
  end if;
  return new;
end;
$$;
revoke all on function private.refuse_on_historical_order() from public;

create or replace function admin.record_historical_payments(p_order_id uuid, p_payments jsonb, p_reason text)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  o public.orders%rowtype;
  why text := btrim(coalesce(p_reason, ''));
  item jsonb;
  rec private.historical_payment_records%rowtype;
  total bigint := 0;
  n integer;
  fp text;
  today date := private.qatar_today();
  d date;
  pay_id uuid;
  paid_dates jsonb := '[]'::jsonb;
begin
  perform private.require_permission('import.manage');
  if char_length(why) not between 3 and 500 then
    raise exception 'say what these payments are based on (3 to 500 characters)' using errcode = '22023';
  end if;
  select * into o from public.orders where id = p_order_id for update;
  if not found or o.origin <> 'historical_import' then
    raise exception 'actual payments can only be recorded on an imported historical order' using errcode = '55000';
  end if;
  if o.status <> 'delivered' or o.completed_at is null or o.balance_due_minor <> 0 or o.amount_paid_minor <= 0 then
    raise exception 'only an imported order that is delivered and paid in full can take its actual payments' using errcode = '55000';
  end if;
  if jsonb_typeof(p_payments) is distinct from 'array' or jsonb_array_length(p_payments) not between 1 and 12 then
    raise exception 'give between 1 and 12 payments' using errcode = '22023';
  end if;
  for item in select x from jsonb_array_elements(p_payments) x loop
    if jsonb_typeof(item) <> 'object' or (item ->> 'amount_minor') !~ '^[0-9]{1,11}$' or (item ->> 'amount_minor')::bigint <= 0
       or (item ->> 'received_on') !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
       or coalesce(item ->> 'method', '') not in ('cash', 'fawran', 'bank_transfer', 'card', 'other')
       or coalesce(item ->> 'purpose', '') not in ('deposit', 'balance', 'other') then
      raise exception 'a payment is not valid (an amount above zero, the date it was received as YYYY-MM-DD, its method and whether it was the deposit, the balance or another payment)' using errcode = '22023';
    end if;
    begin
      d := (item ->> 'received_on')::date;
    exception when others then
      raise exception 'a payment date is not a real date' using errcode = '22023';
    end;
    if d > today or d < date '2020-01-01' then
      raise exception 'a payment cannot be dated in the future or before 2020' using errcode = '22023';
    end if;
    total := total + (item ->> 'amount_minor')::bigint;
  end loop;
  if total <> o.amount_paid_minor then
    raise exception 'the payments add up to % but the order is recorded as paid %: they must add up exactly', private.qar_text(total), private.qar_text(o.amount_paid_minor) using errcode = '22023';
  end if;
  -- the same payments again are a replay; anything else for an order that already has them, or any other payment record, is refused
  select string_agg(format('%s|%s|%s|%s|%s', p ->> 'received_on', p ->> 'amount_minor', p ->> 'method', p ->> 'purpose', coalesce(nullif(btrim(p ->> 'receipt_number'), ''), '-')), ';'
                    order by p ->> 'received_on', (p ->> 'amount_minor')::bigint, p ->> 'method', p ->> 'purpose') into fp
    from jsonb_array_elements(p_payments) p;
  fp := md5(fp);
  select * into rec from private.historical_payment_records where order_id = o.id;
  if found then
    if rec.fingerprint = fp then
      return jsonb_build_object('order_id', o.id, 'payments', rec.payments, 'total_minor', rec.total_minor, 'replayed', true);
    end if;
    raise exception 'this order already has its actual payments recorded, and they are different from these' using errcode = '55000';
  end if;
  if exists (select 1 from public.payments p where p.order_id = o.id) then
    raise exception 'this order already has payment records of its own; the actual payments cannot be added to them' using errcode = '55000';
  end if;
  n := jsonb_array_length(p_payments);

  perform private.set_write_ctx(true);
  perform set_config('m1.historical_payments', o.id::text, true);
  for item in select x from jsonb_array_elements(p_payments) x order by x ->> 'received_on', (x ->> 'amount_minor')::bigint loop
    insert into public.payments (order_id, entry_type, purpose, amount_minor, method, receipt_number, received_at)
    values (o.id, 'payment', item ->> 'purpose', (item ->> 'amount_minor')::bigint, item ->> 'method', nullif(btrim(item ->> 'receipt_number'), ''),
            ((item ->> 'received_on') || ' 12:00:00+03')::timestamptz)
    returning id into pay_id;
    insert into private.payment_details (payment_id, recorded_by, internal_reference, internal_notes)
    values (pay_id, (select auth.uid()), null, left('Actual historical payment recorded for the settled order ' || o.order_ref || ': ' || why, 1000));
    paid_dates := paid_dates || jsonb_build_object('received_on', item ->> 'received_on', 'amount_minor', (item ->> 'amount_minor')::bigint, 'method', item ->> 'method', 'purpose', item ->> 'purpose');
  end loop;
  perform set_config('m1.historical_payments', '', true);
  insert into private.historical_payment_records (order_id, recorded_by, payments, total_minor, fingerprint, reason) values (o.id, (select auth.uid()), n, total, fp, why);
  perform private.audit('historical_payments.recorded', 'order', o.id::text, jsonb_build_object('order_ref', o.order_ref, 'payments', paid_dates, 'total_minor', total, 'reason', why));
  perform private.set_write_ctx(false);
  return jsonb_build_object('order_id', o.id, 'payments', n, 'total_minor', total, 'replayed', false);
end;
$$;

-- Read only: what the staff form needs. Nothing is written.
create or replace function admin.hist_payments(p_order_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  o public.orders%rowtype;
  rec private.historical_payment_records%rowtype;
  own integer;
  has_rec boolean;
begin
  perform private.require_permission('import.manage');
  select * into o from public.orders where id = p_order_id;
  if not found or o.origin <> 'historical_import' then
    return null;
  end if;
  select * into rec from private.historical_payment_records where order_id = o.id;
  has_rec := found;
  select count(*) into own from public.payments p where p.order_id = o.id;
  return jsonb_build_object(
    'order_id', o.id, 'order_ref', o.order_ref, 'paid_minor', o.amount_paid_minor, 'balance_minor', o.balance_due_minor,
    'recorded', has_rec, 'recorded_at', rec.recorded_at,
    'can_record', (not has_rec) and own = 0 and o.status = 'delivered' and o.completed_at is not null and o.balance_due_minor = 0 and o.amount_paid_minor > 0,
    'payments', coalesce((select jsonb_agg(jsonb_build_object('received_at', p.received_at, 'amount_minor', p.amount_minor, 'method', p.method, 'purpose', p.purpose, 'receipt_number', p.receipt_number)
                                           order by p.received_at, p.amount_minor)
                          from public.payments p where p.order_id = o.id), '[]'::jsonb));
end;
$$;

do $grants$
declare
  f text;
begin
  foreach f in array array['admin.record_historical_payments(uuid, jsonb, text)', 'admin.hist_payments(uuid)'] loop
    execute format('revoke all on function %s from public, anon, service_role', f);
    execute format('grant execute on function %s to authenticated, m1_staff_gateway', f);
  end loop;
end
$grants$;
