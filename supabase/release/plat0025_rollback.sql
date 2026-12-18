-- PLAT-0025 rollback of 20261223120000_admin_order_improvements.sql (an OPERATOR script; run in ONE transaction). It puts back the earlier definitions that the migration saved in
-- private.release_function_backups and removes the new functions. The three new tables (package labels, archived packages, Amount paid now) are NOT dropped: they hold the owner's own
-- notes and the archived history of deleted packages, and a rollback must never destroy data. Drop them by hand only after exporting them, if they are really not wanted.
-- Switch the application back to the PLAT-0024 build first (the earlier website never calls the new functions, so the order does not matter for safety).
do $rollback$
declare
  r record;
begin
  for r in select signature, def from private.release_function_backups where signature like 'plat0025:%' loop
    execute r.def;
  end loop;
end
$rollback$;
drop function if exists admin.preview_deposit_after_discount(bigint, bigint);
drop function if exists admin.order_package_labels(uuid);
drop function if exists admin.set_package_contents(uuid, text);
drop function if exists admin.delete_order_package(uuid);
drop function if exists admin.add_order_paid_now(uuid, uuid, text, bigint);
drop function if exists admin.void_order_paid_now(uuid, integer, text);
drop function if exists admin.order_paid_now(uuid);
drop function if exists private.deposit_quote(bigint, bigint);
