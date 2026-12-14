-- PLAT-0020 rollback of 20261217120000_business_expenses.sql (an OPERATOR script, not a migration; run in one transaction: psql -1 -f ...). Drops the five expense functions and the helper, and removes the
-- expenses.manage permission. The table of expenses is the owner's data: it is DROPPED only when it holds no expense; otherwise it is kept (renamed private.business_expenses_kept, with its rows) so nothing
-- the owner entered is lost, and the notice says so. It changes no order, cost, payment, refund, point, customer, number or report: none of them ever referred to an expense.
do $rb$
begin
  if to_regprocedure('admin.add_expense(uuid,text,text,bigint,date)') is null then
    raise exception 'the business expenses migration is not applied: nothing to roll back' using errcode = '55000';
  end if;
end
$rb$;
drop function if exists admin.add_expense(uuid, text, text, bigint, date);
drop function if exists admin.update_expense(uuid, text, text, bigint, date);
drop function if exists admin.delete_expense(uuid);
drop function if exists admin.list_expenses(integer, integer);
drop function if exists admin.expense_total(integer);
drop function if exists private.expense_check(text, text, bigint, date);
delete from private.role_permissions where permission_code = 'expenses.manage';
delete from private.permissions where code = 'expenses.manage';
do $tbl$
begin
  if not exists (select 1 from private.business_expenses) then
    drop table private.business_expenses;
  else
    alter table private.business_expenses rename to business_expenses_kept;
    raise notice 'private.business_expenses holds % expense(s): kept as private.business_expenses_kept', (select count(*) from private.business_expenses_kept);
  end if;
end
$tbl$;
