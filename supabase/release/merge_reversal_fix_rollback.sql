-- PLAT-0017 merge-reversal fix: rollback (an OPERATOR script, not a migration). Puts back the two functions exactly as 20261212120000 left them
-- (admin.reverse_customer_merge restoring a dropped claim link, and admin.customer_merge_overview without 'merge_here'), from the copies 20261213120000 kept.
-- It changes no customer, order, link, receipt or ledger row. Run in one transaction (psql -1 -f ...).
do $restore$
declare
  rec record;
  n integer := 0;
begin
  for rec in select signature, def from private.customer_merge_function_backups where signature like 'fix1:%' loop
    execute rec.def;
    n := n + 1;
  end loop;
  if n <> 2 then
    raise exception 'the fix has not been applied (or its copies are missing): nothing to roll back' using errcode = '55000';
  end if;
end
$restore$;
