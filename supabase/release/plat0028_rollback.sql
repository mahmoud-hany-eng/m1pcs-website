-- PLAT-0028 rollback of 20261224120000_recurring_expenses.sql (an OPERATOR script; run in ONE transaction). It removes the new functions and stops every schedule so that nothing can post again.
-- It does NOT delete any expense that was posted, the schedule table, or the new columns: they hold real entries and their history, and a rollback must never destroy data. Run
-- "drop table private.recurring_expenses" and drop the four columns of private.business_expenses by hand only after exporting them, if they are really not wanted.
-- Switch the application back to the PLAT-0027 build first (it never calls these functions), and remove RECURRING_EXPENSES_ENABLED / CRON_SECRET (or the cron entry) so that the route stays inert.
select private.set_write_ctx(true);
update private.recurring_expenses set status = 'stopped', stopped_at = coalesce(stopped_at, now()) where status = 'active';
select private.set_write_ctx(false);
drop function if exists admin.run_recurring_expenses_job();
drop function if exists private.post_due_recurring_expenses(date);
drop function if exists admin.expense_entry_info(integer, integer);
drop function if exists admin.list_recurring_expenses();
drop function if exists admin.stop_recurring_expense(uuid);
drop function if exists admin.add_recurring_expense(uuid, text, text, bigint, text, date, text);
drop function if exists private.set_aside_amount(bigint, integer);
drop function if exists private.occurrence_date(date, text, integer);
