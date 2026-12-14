-- PLAT-0019 (Option A) rollback of 20261216120000_historical_payments.sql (an OPERATOR script, not a migration; run in one transaction: psql -1 -f ...).
-- Puts the historical-order guard back EXACTLY as it was (from the copy the migration kept), drops admin.record_historical_payments and admin.hist_payments, and drops the marker table when it is
-- empty. Payment rows already recorded for a historical order are DATA and stay (the ledger is append-only); the marker table is kept when it holds rows, so what was recorded stays attributable.
-- It changes no order, amount, report or customer.
do $rb$
declare
  def text;
begin
  if to_regprocedure('admin.record_historical_payments(uuid,jsonb,text)') is null then
    raise exception 'the historical payments migration is not applied: nothing to roll back' using errcode = '55000';
  end if;
  select b.def into def from private.release_function_backups b where b.signature = 'plat0019b:private.refuse_on_historical_order()';
  if def is null then
    raise exception 'the saved earlier guard is missing: nothing rolled back' using errcode = '55000';
  end if;
  execute def;
end
$rb$;
drop function if exists admin.record_historical_payments(uuid, jsonb, text);
drop function if exists admin.hist_payments(uuid);
do $tbl$
begin
  if not exists (select 1 from private.historical_payment_records) then
    drop table private.historical_payment_records;
  else
    raise notice 'private.historical_payment_records holds % row(s): it is kept, with the payments it describes', (select count(*) from private.historical_payment_records);
  end if;
end
$tbl$;
