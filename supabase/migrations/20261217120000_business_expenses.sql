-- Business expenses (PLAT-0020). Money the BUSINESS spends that belongs to no order (advertising, subscriptions, licences, transport, equipment, other). They are stored in their OWN table and
-- never touch an order, a cost, a payment, a refund, a discount, a cashback, a loyalty point, a customer or an order number: no existing table, function or report is changed by this migration.
--   * private.business_expenses: one row per expense (type, description, amount in minor units, the expense DATE); a removed expense is marked (never destroyed), so its history stays in the audit log.
--   * Owner only (permission expenses.manage): admin.list_expenses (a year, optionally a month), admin.add_expense (the caller supplies the row's id, so sending the same form twice cannot save it twice),
--     admin.update_expense and admin.delete_expense. Every change is audited with the values before and after.
--   * admin.expense_total(year): the total of the year's expenses by expense date (finance.read), which the Overview subtracts from the order profit; the Orders tab is untouched.
-- Rollback: supabase/release/business_expenses_rollback.sql. Nothing here deletes or rewrites existing data.
insert into private.permissions (code, description) values ('expenses.manage', 'Record, correct and remove business expenses that belong to no order (owner only)')
on conflict (code) do nothing;
insert into private.role_permissions (role_code, permission_code) values ('owner', 'expenses.manage') on conflict do nothing;

create table if not exists private.business_expenses (
  id uuid primary key,
  expense_type text not null check (expense_type in ('advertising', 'subscription', 'licensing', 'transportation', 'equipment', 'other')),
  description text not null check (char_length(description) between 1 and 200 and description = btrim(description)),
  amount_minor bigint not null check (amount_minor > 0 and amount_minor <= 99999999999),
  expense_date date not null check (expense_date >= date '2020-01-01'),
  created_at timestamptz not null default now(),
  created_by uuid,
  updated_at timestamptz not null default now(),
  updated_by uuid,
  deleted_at timestamptz,
  deleted_by uuid
);
create index if not exists business_expenses_date_idx on private.business_expenses (expense_date) where deleted_at is null;
alter table private.business_expenses enable row level security;
revoke all on table private.business_expenses from public, anon, authenticated, service_role;
create or replace trigger business_expenses_write_guard before insert or update on private.business_expenses
  for each row execute function private.require_write_ctx();
create or replace trigger business_expenses_no_delete before delete on private.business_expenses
  for each row execute function private.forbid_mutation();
create or replace trigger business_expenses_no_truncate before truncate on private.business_expenses
  for each statement execute function private.forbid_mutation();

-- Checks the four fields of an expense; the same sentences for a new and a corrected one.
create or replace function private.expense_check(p_type text, p_description text, p_amount_minor bigint, p_date date)
returns void
language plpgsql
stable
set search_path = ''
as $$
begin
  if coalesce(p_type, '') not in ('advertising', 'subscription', 'licensing', 'transportation', 'equipment', 'other') then
    raise exception 'choose the type of expense' using errcode = '22023';
  end if;
  if p_description is null or char_length(btrim(p_description)) not between 1 and 200 then
    raise exception 'describe the expense (1 to 200 characters)' using errcode = '22023';
  end if;
  if p_amount_minor is null or p_amount_minor <= 0 or p_amount_minor > 99999999999 then
    raise exception 'the cost must be more than zero' using errcode = '22023';
  end if;
  if p_date is null or p_date < date '2020-01-01' or p_date > private.qatar_today() then
    raise exception 'the expense date cannot be in the future or before 2020' using errcode = '22023';
  end if;
end;
$$;
revoke all on function private.expense_check(text, text, bigint, date) from public;

create or replace function admin.add_expense(p_id uuid, p_type text, p_description text, p_amount_minor bigint, p_date date)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  e private.business_expenses%rowtype;
  why text := btrim(coalesce(p_description, ''));
begin
  perform private.require_permission('expenses.manage');
  if p_id is null then
    raise exception 'this form is out of date: reload the page' using errcode = '22023';
  end if;
  perform private.expense_check(p_type, why, p_amount_minor, p_date);
  select * into e from private.business_expenses where id = p_id;
  if found then
    -- the same form sent again: nothing is saved a second time
    if e.expense_type = p_type and e.description = why and e.amount_minor = p_amount_minor and e.expense_date = p_date then
      return jsonb_build_object('id', e.id, 'replayed', true);
    end if;
    raise exception 'this entry was already used for a different expense: reload the page' using errcode = '55000';
  end if;
  perform private.set_write_ctx(true);
  insert into private.business_expenses (id, expense_type, description, amount_minor, expense_date, created_by, updated_by)
  values (p_id, p_type, why, p_amount_minor, p_date, (select auth.uid()), (select auth.uid()));
  perform private.audit('expense.added', 'expense', p_id::text, jsonb_build_object('type', p_type, 'description', why, 'amount_minor', p_amount_minor, 'expense_date', p_date));
  perform private.set_write_ctx(false);
  return jsonb_build_object('id', p_id, 'replayed', false);
end;
$$;

create or replace function admin.update_expense(p_id uuid, p_type text, p_description text, p_amount_minor bigint, p_date date)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  e private.business_expenses%rowtype;
  why text := btrim(coalesce(p_description, ''));
begin
  perform private.require_permission('expenses.manage');
  perform private.expense_check(p_type, why, p_amount_minor, p_date);
  select * into e from private.business_expenses where id = p_id for update;
  if not found or e.deleted_at is not null then
    raise exception 'this expense does not exist or was already removed' using errcode = '55000';
  end if;
  if e.expense_type = p_type and e.description = why and e.amount_minor = p_amount_minor and e.expense_date = p_date then
    return jsonb_build_object('id', e.id, 'changed', false);
  end if;
  perform private.set_write_ctx(true);
  update private.business_expenses set expense_type = p_type, description = why, amount_minor = p_amount_minor, expense_date = p_date, updated_at = now(), updated_by = (select auth.uid())
   where id = p_id;
  perform private.audit('expense.corrected', 'expense', p_id::text, jsonb_build_object(
    'before', jsonb_build_object('type', e.expense_type, 'description', e.description, 'amount_minor', e.amount_minor, 'expense_date', e.expense_date),
    'after', jsonb_build_object('type', p_type, 'description', why, 'amount_minor', p_amount_minor, 'expense_date', p_date)));
  perform private.set_write_ctx(false);
  return jsonb_build_object('id', p_id, 'changed', true);
end;
$$;

create or replace function admin.delete_expense(p_id uuid)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  e private.business_expenses%rowtype;
begin
  perform private.require_permission('expenses.manage');
  select * into e from private.business_expenses where id = p_id for update;
  if not found then
    raise exception 'this expense does not exist' using errcode = '55000';
  end if;
  if e.deleted_at is not null then
    return jsonb_build_object('id', e.id, 'removed', false);
  end if;
  perform private.set_write_ctx(true);
  update private.business_expenses set deleted_at = now(), deleted_by = (select auth.uid()), updated_at = now(), updated_by = (select auth.uid()) where id = p_id;
  perform private.audit('expense.removed', 'expense', p_id::text, jsonb_build_object('type', e.expense_type, 'description', e.description, 'amount_minor', e.amount_minor, 'expense_date', e.expense_date));
  perform private.set_write_ctx(false);
  return jsonb_build_object('id', p_id, 'removed', true);
end;
$$;

-- The expenses of one year (and optionally one month) by their expense date, newest first, with the total of exactly the rows shown.
create or replace function admin.list_expenses(p_year integer default null, p_month integer default null)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  y integer := coalesce(p_year, extract(year from private.qatar_today())::integer);
  rows_ jsonb;
  tot bigint;
  cnt integer;
begin
  perform private.require_permission('expenses.manage');
  if y not between 2020 and 2100 or (p_month is not null and p_month not between 1 and 12) then
    raise exception 'choose a valid year and month' using errcode = '22023';
  end if;
  select coalesce(sum(x.amount_minor), 0), count(*) into tot, cnt
    from private.business_expenses x
   where x.deleted_at is null and extract(year from x.expense_date) = y and (p_month is null or extract(month from x.expense_date) = p_month);
  select coalesce(jsonb_agg(jsonb_build_object('id', r.id, 'expense_type', r.expense_type, 'description', r.description, 'amount_minor', r.amount_minor,
                                               'expense_date', r.expense_date, 'created_at', r.created_at) order by r.expense_date desc, r.created_at desc), '[]'::jsonb) into rows_
    from (select * from private.business_expenses x
           where x.deleted_at is null and extract(year from x.expense_date) = y and (p_month is null or extract(month from x.expense_date) = p_month)
           order by x.expense_date desc, x.created_at desc limit 500) r;
  return jsonb_build_object('year', y, 'month', p_month, 'total_minor', tot, 'count', cnt, 'rows', rows_,
    'years', coalesce((select jsonb_agg(d.yr order by d.yr desc) from (select distinct extract(year from x.expense_date)::integer yr from private.business_expenses x where x.deleted_at is null
                                                                        union select extract(year from private.qatar_today())::integer) d), '[]'::jsonb));
end;
$$;

-- What the Overview subtracts from the order profit: the year's expenses by expense date. Read only.
create or replace function admin.expense_total(p_year integer default null)
returns bigint
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  y integer := coalesce(p_year, extract(year from private.qatar_today())::integer);
begin
  perform private.require_permission('finance.read');
  return coalesce((select sum(x.amount_minor) from private.business_expenses x where x.deleted_at is null and extract(year from x.expense_date) = y), 0);
end;
$$;

do $grants$
declare
  f text;
begin
  foreach f in array array['admin.add_expense(uuid, text, text, bigint, date)', 'admin.update_expense(uuid, text, text, bigint, date)', 'admin.delete_expense(uuid)',
                           'admin.list_expenses(integer, integer)', 'admin.expense_total(integer)'] loop
    execute format('revoke all on function %s from public, anon, service_role', f);
    execute format('grant execute on function %s to authenticated, m1_staff_gateway', f);
  end loop;
end
$grants$;
