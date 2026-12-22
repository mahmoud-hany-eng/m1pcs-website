-- PLAT-0028: one-off and recurring business expenses. ADDITIVE: a new schedule table, four nullable/defaulted columns on private.business_expenses, new functions. No existing row, function or report changes.
--
--   * private.recurring_expenses: a schedule (description, vendor, monthly or yearly, a fixed amount or a yearly amount spread over 12 months, the first date, the next date to post). Saving a schedule creates NO expense.
--   * private.business_expenses gains schedule_id, occurrence_date, entry_kind ('expense' | 'recurring' | 'set_aside') and vendor. A unique index on (schedule_id, occurrence_date) makes "one entry per schedule and
--     occurrence date" a rule of the database. Generated entries are ordinary expenses (same list, same totals, same Overview), counted by their scheduled date.
--   * private.post_due_recurring_expenses(today): posts every due occurrence once, with its ORIGINAL date, oldest first, and moves the schedule's next date forward in the same transaction; a failure rolls the whole
--     run back, so a schedule only advances after its entries were posted. It takes a lock per schedule and re-checks the status, and so does a stop: a stop and a run cannot interleave into an entry after the stop.
--   * admin.run_recurring_expenses_job(): the one daily job. Only the server's gateway connection may call it, and only with the job marker the server sets for that one call.
--   * Owner only (expenses.manage): add / stop / list schedules. Every change is audited. Recurring dates are Qatar dates (private.qatar_today()).
-- Rollback: supabase/release/plat0028_rollback.sql (keeps every posted expense).

alter table private.business_expenses add column if not exists schedule_id uuid;
alter table private.business_expenses add column if not exists occurrence_date date;
alter table private.business_expenses add column if not exists entry_kind text not null default 'expense' check (entry_kind in ('expense', 'recurring', 'set_aside'));
alter table private.business_expenses add column if not exists vendor text check (vendor is null or char_length(vendor) between 1 and 120);

create table if not exists private.recurring_expenses (
  id uuid primary key,
  description text not null check (char_length(description) between 1 and 180 and description = btrim(description)),
  vendor text not null check (char_length(vendor) between 1 and 120 and vendor = btrim(vendor)),
  frequency text not null check (frequency in ('monthly', 'yearly')),
  -- 'fixed': amount_minor is the amount of every entry. 'split': amount_minor is the YEARLY amount, posted as 12 monthly set-asides that add up to it exactly.
  amount_mode text not null default 'fixed' check (amount_mode in ('fixed', 'split')),
  amount_minor bigint not null check (amount_minor > 0 and amount_minor <= 99999999999),
  first_date date not null check (first_date >= date '2020-01-01'),
  next_index integer not null default 0 check (next_index >= 0),
  next_due date not null,
  posted_count integer not null default 0,
  status text not null default 'active' check (status in ('active', 'stopped')),
  created_at timestamptz not null default now(),
  created_by uuid,
  updated_at timestamptz not null default now(),
  stopped_at timestamptz,
  stopped_by uuid,
  check (amount_mode = 'fixed' or (frequency = 'monthly' and amount_minor >= 12))
);
create index if not exists recurring_expenses_due_idx on private.recurring_expenses (next_due) where status = 'active';
alter table private.recurring_expenses enable row level security;
revoke all on table private.recurring_expenses from public, anon, authenticated, service_role;
create or replace trigger recurring_expenses_write_guard before insert or update on private.recurring_expenses for each row execute function private.require_write_ctx();
create or replace trigger recurring_expenses_no_delete before delete on private.recurring_expenses for each row execute function private.forbid_mutation();
create or replace trigger recurring_expenses_no_truncate before truncate on private.recurring_expenses for each statement execute function private.forbid_mutation();

do $fk$
begin
  if not exists (select 1 from pg_constraint where conname = 'business_expenses_schedule_fk') then
    alter table private.business_expenses add constraint business_expenses_schedule_fk foreign key (schedule_id) references private.recurring_expenses (id);
  end if;
end
$fk$;
-- ONE entry per schedule and occurrence date, whatever happens (a retry, two runs at once, a removed entry: the date stays taken).
create unique index if not exists business_expenses_schedule_occurrence_uq on private.business_expenses (schedule_id, occurrence_date) where schedule_id is not null;

-- ---------------------------------------------------------------------------------------------------------------------------------
-- The calendar. The k-th occurrence is always worked out from the FIRST date (never from the previous one), so a 31st that does not exist in a short month
-- uses the last day of that month and the schedule returns to the 31st when a month has one; a yearly 29 February uses 28 February and returns in a leap year.
-- ---------------------------------------------------------------------------------------------------------------------------------
create or replace function private.occurrence_date(p_first date, p_frequency text, p_index integer)
returns date
language sql
immutable
set search_path = ''
as $$
  select make_date(s.y, s.m, least(extract(day from p_first)::integer, extract(day from (make_date(s.y, s.m, 1) + interval '1 month' - interval '1 day'))::integer))
    from (select case p_frequency when 'monthly' then extract(year from (date_trunc('month', p_first::timestamp) + make_interval(months => p_index)))::integer
                                  else extract(year from p_first)::integer + p_index end as y,
                 case p_frequency when 'monthly' then extract(month from (date_trunc('month', p_first::timestamp) + make_interval(months => p_index)))::integer
                                  else extract(month from p_first)::integer end as m) s
$$;
revoke all on function private.occurrence_date(date, text, integer) from public;

-- A yearly amount spread over 12 months, in minor units: every month gets the whole part, and the first (yearly mod 12) months of each cycle get one minor unit more, so 12 entries add up to the yearly amount exactly.
create or replace function private.set_aside_amount(p_yearly_minor bigint, p_index integer)
returns bigint
language sql
immutable
set search_path = ''
as $$ select p_yearly_minor / 12 + case when (p_index % 12) < (p_yearly_minor % 12) then 1 else 0 end $$;
revoke all on function private.set_aside_amount(bigint, integer) from public;

-- ---------------------------------------------------------------------------------------------------------------------------------
-- The owner's functions
-- ---------------------------------------------------------------------------------------------------------------------------------
create or replace function admin.add_recurring_expense(p_id uuid, p_description text, p_vendor text, p_amount_minor bigint, p_frequency text, p_first_date date, p_amount_mode text default 'fixed')
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  s private.recurring_expenses%rowtype;
  why text := btrim(coalesce(p_description, ''));
  who text := btrim(coalesce(p_vendor, ''));
  mode text := coalesce(p_amount_mode, 'fixed');
begin
  perform private.require_permission('expenses.manage');
  if p_id is null then
    raise exception 'this form is out of date: reload the page' using errcode = '22023';
  end if;
  if char_length(why) not between 1 and 180 then
    raise exception 'describe the expense (1 to 180 characters)' using errcode = '22023';
  end if;
  if char_length(who) not between 1 and 120 then
    raise exception 'say who it is paid to (1 to 120 characters)' using errcode = '22023';
  end if;
  if coalesce(p_frequency, '') not in ('monthly', 'yearly') then
    raise exception 'choose monthly or yearly' using errcode = '22023';
  end if;
  if mode not in ('fixed', 'split') or (mode = 'split' and p_frequency <> 'monthly') then
    raise exception 'a yearly amount can only be spread over 12 months on a monthly schedule' using errcode = '22023';
  end if;
  if p_amount_minor is null or p_amount_minor <= 0 or p_amount_minor > 99999999999 or (mode = 'split' and p_amount_minor < 12) then
    raise exception 'the amount must be more than zero' using errcode = '22023';
  end if;
  if p_first_date is null or p_first_date <= private.qatar_today() or p_first_date > date '2100-12-31' then
    raise exception 'the first date must be in the future (Qatar date)' using errcode = '22023';
  end if;
  select * into s from private.recurring_expenses where id = p_id;
  if found then
    -- the same form sent again: nothing is saved a second time
    if s.description = why and s.vendor = who and s.amount_minor = p_amount_minor and s.frequency = p_frequency and s.first_date = p_first_date and s.amount_mode = mode then
      return jsonb_build_object('id', s.id, 'replayed', true, 'next_due', s.next_due);
    end if;
    raise exception 'this entry was already used for a different schedule: reload the page' using errcode = '55000';
  end if;
  perform private.set_write_ctx(true);
  insert into private.recurring_expenses (id, description, vendor, frequency, amount_mode, amount_minor, first_date, next_due, created_by)
  values (p_id, why, who, p_frequency, mode, p_amount_minor, p_first_date, p_first_date, (select auth.uid()));
  perform private.audit('expense.schedule_created', 'expense_schedule', p_id::text, jsonb_build_object('description', why, 'vendor', who, 'frequency', p_frequency, 'amount_mode', mode,
                        'amount_minor', p_amount_minor, 'first_date', p_first_date));
  perform private.set_write_ctx(false);
  return jsonb_build_object('id', p_id, 'replayed', false, 'next_due', p_first_date);
end;
$$;

-- Stops a schedule for good. The row lock is the same one the daily run takes, and the run re-checks the status after it has the lock, so no entry can be posted after the stop took effect.
create or replace function admin.stop_recurring_expense(p_id uuid)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  s private.recurring_expenses%rowtype;
begin
  perform private.require_permission('expenses.manage');
  select * into s from private.recurring_expenses where id = p_id for update;
  if not found then
    raise exception 'this recurring expense does not exist' using errcode = '55000';
  end if;
  if s.status = 'stopped' then
    return jsonb_build_object('id', s.id, 'stopped', false);
  end if;
  perform private.set_write_ctx(true);
  update private.recurring_expenses set status = 'stopped', stopped_at = now(), stopped_by = (select auth.uid()), updated_at = now() where id = p_id;
  perform private.audit('expense.schedule_stopped', 'expense_schedule', p_id::text, jsonb_build_object('description', s.description, 'vendor', s.vendor, 'posted_count', s.posted_count, 'next_due_was', s.next_due));
  perform private.set_write_ctx(false);
  return jsonb_build_object('id', p_id, 'stopped', true);
end;
$$;

create or replace function admin.list_recurring_expenses()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  perform private.require_permission('expenses.manage');
  return jsonb_build_object(
    'schedules', coalesce((select jsonb_agg(jsonb_build_object('id', s.id, 'description', s.description, 'vendor', s.vendor, 'frequency', s.frequency, 'amount_mode', s.amount_mode,
                    'amount_minor', s.amount_minor, 'next_amount_minor', case s.amount_mode when 'split' then private.set_aside_amount(s.amount_minor, s.next_index) else s.amount_minor end,
                    'first_date', s.first_date, 'next_due', s.next_due, 'posted_count', s.posted_count) order by s.next_due, s.created_at)
                  from private.recurring_expenses s where s.status = 'active'), '[]'::jsonb),
    'stopped_count', (select count(*) from private.recurring_expenses s where s.status = 'stopped'));
end;
$$;

-- Which expense-log rows came from a schedule (and who they were paid to): a map of expense id to its kind and vendor. A read of its own; admin.list_expenses is unchanged.
create or replace function admin.expense_entry_info(p_year integer default null, p_month integer default null)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  y integer := coalesce(p_year, extract(year from private.qatar_today())::integer);
begin
  perform private.require_permission('expenses.manage');
  return coalesce((select jsonb_object_agg(x.id::text, jsonb_build_object('kind', x.entry_kind, 'vendor', x.vendor))
                     from private.business_expenses x
                    where x.deleted_at is null and (x.entry_kind <> 'expense' or x.vendor is not null)
                      and extract(year from x.expense_date) = y and (p_month is null or extract(month from x.expense_date) = p_month)), '{}'::jsonb);
end;
$$;

-- ---------------------------------------------------------------------------------------------------------------------------------
-- The daily run
-- ---------------------------------------------------------------------------------------------------------------------------------
create or replace function private.post_due_recurring_expenses(p_today date)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  ids uuid[];
  sid uuid;
  r private.recurring_expenses%rowtype;
  d date;
  idx integer;
  amt bigint;
  n integer;
  posted integer := 0;
  touched integer := 0;
  guard integer;
  split boolean;
  new_id uuid;
begin
  -- one run at a time (a second run waits, then finds nothing due)
  perform pg_advisory_xact_lock(hashtextextended('m1.recurring_expenses.run', 0));
  select coalesce(array_agg(s.id order by s.next_due, s.id), array[]::uuid[]) into ids from private.recurring_expenses s where s.status = 'active' and s.next_due <= p_today;
  perform private.set_write_ctx(true);
  foreach sid in array ids loop
    select * into r from private.recurring_expenses where id = sid for update;
    -- the status is checked AFTER the lock: a stop that committed first wins, and nothing is posted
    if r.status <> 'active' then
      continue;
    end if;
    touched := touched + 1;
    guard := 0;
    split := r.amount_mode = 'split';
    while r.next_due <= p_today and guard < 60 loop
      idx := r.next_index;
      d := r.next_due;
      amt := case when split then private.set_aside_amount(r.amount_minor, idx) else r.amount_minor end;
      new_id := gen_random_uuid();
      insert into private.business_expenses (id, expense_type, description, amount_minor, expense_date, schedule_id, occurrence_date, entry_kind, vendor)
      values (new_id, case when split then 'other' else 'subscription' end, case when split then r.description || ' (Set-aside)' else r.description end, amt, d, r.id, d,
              case when split then 'set_aside' else 'recurring' end, r.vendor)
      on conflict (schedule_id, occurrence_date) where schedule_id is not null do nothing;
      get diagnostics n = row_count;
      if n = 1 then
        posted := posted + 1;
        perform private.audit('expense.scheduled_entry_posted', 'expense', new_id::text, jsonb_build_object('schedule_id', r.id, 'occurrence_date', d, 'amount_minor', amt, 'kind', case when split then 'set_aside' else 'recurring' end));
      end if;
      r.next_index := idx + 1;
      r.next_due := private.occurrence_date(r.first_date, r.frequency, idx + 1);
      update private.recurring_expenses set next_index = r.next_index, next_due = r.next_due, posted_count = posted_count + n, updated_at = now() where id = r.id;
      guard := guard + 1;
    end loop;
  end loop;
  perform private.set_write_ctx(false);
  return jsonb_build_object('schedules_due', coalesce(array_length(ids, 1), 0), 'schedules_run', touched, 'entries_posted', posted, 'today', p_today);
end;
$$;
revoke all on function private.post_due_recurring_expenses(date) from public, anon, authenticated, service_role;

create or replace function admin.run_recurring_expenses_job()
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
begin
  -- Only the server's own gateway connection, and only for the call the server marks as the daily job. A staff member, a customer or the Data API cannot run it.
  if not private.via_gateway() or coalesce(current_setting('m1.system_job', true), '') <> 'recurring_expenses' then
    raise exception 'permission denied: the recurring-expense job runs only from the server' using errcode = '42501';
  end if;
  return private.post_due_recurring_expenses(private.qatar_today());
end;
$$;

do $grants$
declare
  f text;
begin
  foreach f in array array['admin.add_recurring_expense(uuid, text, text, bigint, text, date, text)', 'admin.stop_recurring_expense(uuid)', 'admin.list_recurring_expenses()',
                           'admin.expense_entry_info(integer, integer)'] loop
    execute format('revoke all on function %s from public, anon, service_role', f);
    execute format('grant execute on function %s to authenticated, m1_staff_gateway', f);
  end loop;
  -- the job: the gateway role only
  revoke all on function admin.run_recurring_expenses_job() from public, anon, authenticated, service_role;
  grant execute on function admin.run_recurring_expenses_job() to m1_staff_gateway;
end
$grants$;
