-- PLAT-0018 rollback (an OPERATOR script, not a migration). Puts private.transition_block_reason back exactly as it was before 20261214120000_flexible_deposit_confirmation.sql, from the copy the migration kept:
-- a move to Deposit confirmed (or later) is then refused again while the recorded payments are below the recommended deposit. It changes no order, payment, status, loyalty entry or customer row.
-- Orders that were confirmed with a shortfall while the migration was live stay at the status they reached; they are simply not moved on again until the deposit is paid in full (or the owner moves them).
-- Run in one transaction (psql -1 -f ...), after the website that shows the recommended-deposit wording is no longer deployed (the wording is harmless either way).
do $restore$
declare
  d text;
begin
  select def into d from private.release_function_backups where signature = 'plat0018:private.transition_block_reason(public.orders,text,smallint)';
  if d is null then
    raise exception 'the flexible-deposit migration is not applied (no saved copy): nothing to roll back' using errcode = '55000';
  end if;
  execute d;
end
$restore$;
