# PLAT-0028: one-off and recurring expenses

Migration `20261224120000_recurring_expenses.sql` (additive: `private.recurring_expenses`, four columns on `private.business_expenses`, new functions). Backup `supabase/release/plat0028_backup.sql` (`backup_v16`), rollback `supabase/release/plat0028_rollback.sql`.

- **One-off** is the existing flow (one entry). **Recurring**: Description, Paid to / Vendor, Frequency (Monthly or Yearly), First occurrence date (must be in the future, Qatar date), and the amount, or (monthly only) a yearly amount spread over 12 months.
  Saving a schedule creates NO expense. The preview shows the next occurrence and, in split mode, the 12 monthly amounts; the 12 entries add up exactly (the first `yearly mod 12` months of each cycle carry one extra minor unit). Split entries are `entry_kind = 'set_aside'`, described "... (Set-aside)"; no yearly expense is created.
- **Calendar**: the k-th date is always computed from the first date (`private.occurrence_date`, TypeScript twin `occurrenceDate`): a missing day becomes the month's last day and the original day returns (31st, 29 February).
- **The daily job**: Vercel Cron, one call a day (`0 21 * * *` UTC = midnight in Qatar) to `GET /api/cron/recurring-expenses`; Hobby-compatible; Vercel runs crons on Production deployments only. The route is inert (404) unless `RECURRING_EXPENSES_ENABLED=true`
  AND `CRON_SECRET` are set; it requires `Authorization: Bearer <CRON_SECRET>` (constant-time compare, bare 401), takes no input, and answers counts only. It calls `admin.run_recurring_expenses_job()` on the server's gateway connection with a one-call marker
  (`m1.system_job`); nobody else can run it. Posting is one transaction: per schedule it takes the row lock, re-checks the status, posts each due date once (unique index on schedule + occurrence date) and advances `next_due` in the same transaction; a missed run catches up with the original dates.
  A stop takes the same lock, so a stop and a run cannot interleave into an entry after the stop.
- **Production**: nothing is switched on. To enable it after approval: set `CRON_SECRET` (random, sensitive) and `RECURRING_EXPENSES_ENABLED=true` for Production in Vercel and redeploy; the cron entry in `vercel.json` then starts calling the route.
- The expense forms (one-off, correct, remove, schedule, stop) no longer revalidate inside their answer (the same cause as PLAT-0025/0026): the page is drawn again by a separate step after the save has settled.
