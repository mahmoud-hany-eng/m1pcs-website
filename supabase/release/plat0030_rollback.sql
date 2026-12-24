-- PLAT-0030 rollback (an OPERATOR script, one transaction): puts the claim and reversal functions back as they were. It deletes NO data: private.customer_code_history and admin.customer_code_notice stay.
-- A claim made while PLAT-0030 was live stays as it is (reverse it first from the customer's page if needed).
do $back$
declare
  r record;
begin
  for r in select signature, def from private.customer_merge_function_backups where signature like 'plat0030:%' loop
    execute r.def;
  end loop;
end
$back$;
