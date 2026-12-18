-- =====================================================================================================================================================
-- SYNTHETIC DEV ONLY. THIS IS NOT A MIGRATION AND MUST NEVER BECOME ONE.
--
-- Safe, owner-only, dry-run-first deletion of SYNTHETIC test records: (A) one test customer with the test data that belongs to it, (B) one whole
-- synthetic historical import batch with the orders, loyalty awards and customer profiles that only it created, or (C) a SELECTION ticked on the Customers
-- and Orders pages: any mix of customers and orders, imported or not, in one combined, atomic plan. Removing an imported customer or order never needs the
-- whole import to go: only the rows, orders, customers and points of what was selected leave it, and the rest of the import and its provenance stays exactly as it was.
--
-- Why this file is outside supabase/migrations:
--   * `supabase db push` and every release path read ONLY supabase/migrations. Nothing here can ride along to Production by accident, and a static test
--     fails if any migration mentions these functions.
--   * Production keeps its append-only guarantees untouched: no existing trigger, function or policy is changed. The cleanup works by switching off five
--     named, reviewed delete guards for the length of ONE transaction, inside these functions, and proving afterwards that every trigger is back.
--
-- How Production is kept out (every layer is independent; any one of them is enough to stop a run):
--   1. This file is applied by hand to the synthetic DEV database only. It is not in the migration folder, so it is never applied by a release.
--   2. It refuses to install unless the session first states, in words, that it is the synthetic DEV database (see section 0).
--   3. It installs DISABLED. A second, separate statement (enable.sql) switches it on, and disable.sql switches it off again.
--   4. Every function first asks for the permission `synthetic.cleanup` (owner only, second factor, verified gateway session) and then for the enabled marker
--      in private.synthetic_environment. On a database that never ran this file, none of it exists.
--   5. The website shows nothing and calls nothing unless SYNTHETIC_CLEANUP_ENABLED is set and the deployment is not Production (src/lib/staff/synthetic-cleanup.ts).
--
-- What a run does (all in ONE transaction; "all of it or none of it"):
--   preview (read only: every function on that path is STABLE, so PostgreSQL itself refuses a write)
--     -> shows the exact rows, money, loyalty points, sign-in accounts, dependencies and blockers
--   execute (needs: a fresh impact check = the same fingerprint, the typed confirmation, the permission, the second factor)
--     -> one global advisory lock (a second run fails at once, never queues), the affected tables locked against writers,
--        the impact recomputed under that lock, the deletes in child-to-parent order with the database's own foreign keys STILL ENFORCED,
--        the guards put back and proven put back, then a full verification (deleted exactly what the preview said, nothing orphaned,
--        every unrelated record and balance unchanged, reporting totals consistent). Any failure rolls everything back.
--
-- Refunds (PLAT-0011): a refund belongs to its order and goes with it (a selected order, a deleted customer's orders, an imported order of a removed batch). An
-- UNALLOCATED historical refund (no order, no customer) is removed only with the import batch it came from, by its provenance, never with a customer or an
-- order. A refund's own loyalty adjustment goes with the refund, so its points are never taken twice and never left behind. A staged import row that still
-- points at an order being deleted blocks the removal with that explanation. Everything unrelated stays exactly as it was (digests, before and after).
--
-- Not covered by the transaction (said plainly): sign-in tokens already issued stay valid until they expire (they name a user that no longer exists and
-- reach nothing); the platform's schema-cache notification (NOTIFY) fires on commit; sequences (customer codes, audit ids) keep counting. Files are NOT stored
-- outside the database (the project has no storage objects): receipts and import attachments are rows, deleted with their order or batch.
-- =====================================================================================================================================================

-- ---------------------------------------------------------------------------------------------------------------
-- 0. Attestation. Run this FIRST, in the same session, only on the synthetic DEV database:
--      select set_config('m1.install_synthetic_cleanup', 'this-is-the-synthetic-dev-database', true);
--    (is_local = true: it lasts for the transaction that installs, so nothing stays set afterwards.)
-- ---------------------------------------------------------------------------------------------------------------
do $guard$
begin
  if current_setting('m1.install_synthetic_cleanup', true) is distinct from 'this-is-the-synthetic-dev-database' then
    raise exception 'Refusing to install. This script is for the synthetic DEV database only. Run  select set_config(''m1.install_synthetic_cleanup'', ''this-is-the-synthetic-dev-database'', true);  in the same transaction, and only there.' using errcode = '55000';
  end if;
  -- The cleanup must be able to switch off a guard trigger (it must OWN the tables). Refuse early, with a plain reason, rather than fail halfway through a run.
  if exists (
    select 1 from pg_class c
    where c.relnamespace in ('public'::regnamespace, 'private'::regnamespace) and c.relkind = 'r' and not pg_has_role(current_user, c.relowner, 'usage')
  ) then
    raise exception 'the installing role must own the tables of schemas public and private' using errcode = '42501';
  end if;
end
$guard$;

-- ---------------------------------------------------------------------------------------------------------------
-- 1. The marker: this database has been declared a synthetic DEV database, and whether the cleanup may run.
-- ---------------------------------------------------------------------------------------------------------------
create table if not exists private.synthetic_environment (
  singleton boolean primary key default true check (singleton),
  kind text not null check (kind = 'synthetic_dev'),
  enabled boolean not null default false,
  note text not null default '',
  installed_at timestamptz not null default now(),
  changed_at timestamptz not null default now()
);
alter table private.synthetic_environment enable row level security;
revoke all on table private.synthetic_environment from public, anon, authenticated, service_role;
insert into private.synthetic_environment (kind, enabled, note)
values ('synthetic_dev', false, 'installed disabled by supabase/dev-only/synthetic-cleanup/install.sql; run enable.sql to switch it on, disable.sql to switch it off')
on conflict (singleton) do nothing;
-- Installing (or re-installing) always leaves the cleanup switched OFF. Switching it on is a separate, deliberate step (enable.sql).
update private.synthetic_environment set enabled = false, changed_at = now() where singleton;

-- ---------------------------------------------------------------------------------------------------------------
-- 2. The permission: owner only (the owner role is the only one that is given it; a staff role is never given it).
-- ---------------------------------------------------------------------------------------------------------------
insert into private.permissions (code, description) values
  ('synthetic.cleanup', 'Permanently delete synthetic test customers and synthetic import batches (the synthetic DEV database only; owner only)')
on conflict (code) do nothing;
insert into private.role_permissions (role_code, permission_code) values ('owner', 'synthetic.cleanup') on conflict do nothing;

-- ---------------------------------------------------------------------------------------------------------------
-- 3. The guard every function starts with: the permission (owner, second factor, gateway session) and the enabled marker.
-- ---------------------------------------------------------------------------------------------------------------
create or replace function private.synthetic_cleanup_guard()
returns void
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  perform private.require_permission('synthetic.cleanup');
  if not exists (select 1 from private.synthetic_environment where singleton and kind = 'synthetic_dev' and enabled) then
    raise exception 'synthetic test-data cleanup is not enabled in this database' using errcode = '55000';
  end if;
end;
$$;
revoke all on function private.synthetic_cleanup_guard() from public;

-- ---------------------------------------------------------------------------------------------------------------
-- 4. The registry: EVERY table the cleanup may delete from, in deletion order (children before parents), with the exact rows it takes.
--    One list serves the count, the fingerprint, the delete and the dependency checks, so they can never disagree.
--      $1 customers being deleted   $2 orders being deleted   $3 sign-in accounts being deleted   $4 import batch being deleted (or null)
--      $5 loyalty entries that belong to the import (its awards); for a single customer, that customer's own entries. It ALSO carries the ids of the REFUNDS being
--         deleted (and, as loyalty entries, the points adjustments those refunds made): the ids are random uuids of different tables, so an id can only ever match a
--         row of its own table. The refunds are planned once, before anything is deleted, because the refund import provenance that names them is itself deleted first.
--    A loyalty entry is selected ONLY by its owner (customer_id) or by the plan ($5: an award of the import, or an entry that belongs to a deleted order of a
--    profile that stays), never merely because it points at a selected order: an entry of ANOTHER customer that refers to a selected order is an outside
--    reference and blocks the cleanup.
--    The import tables are selected by the whole batch ($4) OR, for a partial removal, by the orders and customers being deleted ($1, $2): an imported order takes
--    its provenance row, its import row and the attachments of that row with it, a deleted customer takes its import groups and their rows, and everything else
--    of the import (the batch, its decisions, the other rows, groups, orders and customers) stays exactly as it was.
--    A table that refers to any of these tables and is not listed here blocks the cleanup (synthetic_coverage_gaps).
-- ---------------------------------------------------------------------------------------------------------------
create or replace function private.synthetic_registry()
returns table (step integer, tbl text, label text, pred text)
language sql
immutable
set search_path = ''
as $$
  select * from (values
    (10, 'private.idempotency_keys',               'Saved request keys of these records',
         'result_id = any($1) or result_id = any($2) or result_id = any($5) or result_id in (select id from public.payments where order_id = any($2)) or result_id in (select id from public.loyalty_ledger where customer_id = any($1) or id = any($5))'),
    (20, 'private.payment_details',                'Payment details (internal reference and notes)', 'payment_id in (select id from public.payments where order_id = any($2))'),
    (21, 'public.payments',                        'Payments', 'order_id = any($2)'),
    (22, 'public.order_refund_items',              'Refund items', 'refund_id = any($5)'),
    (23, 'private.refund_loyalty',                 'Refund loyalty decisions', 'refund_id = any($5)'),
    (24, 'private.order_refund_events',            'Refund history', 'refund_id = any($5)'),
    (25, 'private.order_refund_details',           'Refund reasons and notes (internal)', 'refund_id = any($5)'),
    (26, 'private.refund_import_provenance',       'Refund import provenance', 'refund_id = any($5) or batch_id = $4'),
    (27, 'private.refund_cost_recoveries',         'Refund recoverable product cost (internal)', 'refund_id = any($5)'),
    (30, 'private.order_item_costs',               'Item costs (supplier, internal)', 'item_id in (select id from public.order_items where order_id = any($2))'),
    (31, 'public.order_items',                     'Order items', 'order_id = any($2)'),
    (40, 'private.order_receipts',                 'Receipts (files stored in the database)', 'order_id = any($2)'),
    (41, 'private.order_notes',                    'Order notes', 'order_id = any($2)'),
    (42, 'private.order_discounts',                'Order discounts', 'order_id = any($2)'),
    (43, 'private.order_completions',              'Completion records', 'order_id = any($2)'),
    (44, 'private.order_status_history',           'Status history', 'order_id = any($2)'),
    (45, 'private.order_cost_revisions',           'Cost revisions', 'order_id = any($2)'),
    (46, 'private.order_costs',                    'Cost entries', 'order_id = any($2)'),
    (47, 'private.order_cost_state',               'Cost state', 'order_id = any($2)'),
    (48, 'private.historical_item_revisions',      'Imported item revisions', 'order_id = any($2)'),
    (50, 'private.tracking_event_authors',         'Tracking event authors', 'event_id in (select id from public.order_tracking_events where order_id = any($2))'),
    (51, 'private.tracking_event_corrections',     'Tracking corrections', 'event_id in (select id from public.order_tracking_events where order_id = any($2))'),
    (52, 'private.tracking_event_retractions',     'Tracking retractions', 'event_id in (select id from public.order_tracking_events where order_id = any($2))'),
    (49, 'private.order_paylater',                'PayLater approvals', 'order_id = any($2)'),
    (54, 'private.order_package_event_authors',    'Package author records', 'event_id in (select id from public.order_package_events where package_id in (select id from public.order_packages where order_id = any($2)))'),
    (55, 'public.order_package_events',            'Package tracking updates', 'package_id in (select id from public.order_packages where order_id = any($2))'),
    (56, 'public.order_packages',                  'Packages', 'order_id = any($2)'),
    (53, 'public.order_tracking_events',           'Tracking events', 'order_id = any($2)'),
    (37, 'private.order_amount_paid_now',          'Amount paid now entries', 'order_id = any($2)'),
    (38, 'private.order_package_labels',           'Package contents labels', 'package_id in (select id from public.order_packages where order_id = any($2))'),
    (39, 'private.order_package_archive',          'Archived packages', 'order_id = any($2)'),
    (57, 'private.order_cashback',                 'Cashback entries', 'order_id = any($2)'),
    (60, 'private.loyalty_entry_reasons',          'Loyalty entry reasons', 'entry_id in (select id from public.loyalty_ledger where customer_id = any($1) or id = any($5))'),
    (61, 'private.historical_orders',              'Import order records', 'batch_id = $4 or order_id = any($2)'),
    (62, 'public.loyalty_ledger',                  'Loyalty entries', 'customer_id = any($1) or id = any($5)'),
    (70, 'private.historical_import_attachments',  'Import attachments (files stored in the database)',
         'batch_id = $4 or row_id in (select id from private.historical_import_rows where order_id = any($2) or group_id in (select id from private.historical_import_groups where customer_id = any($1) or existing_customer_id = any($1) or merged_into in (select id from private.historical_import_groups where customer_id = any($1) or existing_customer_id = any($1))))'),
    (71, 'private.historical_import_resolutions',  'Import decisions', 'batch_id = $4'),
    (72, 'private.historical_import_rows',         'Import rows',
         'batch_id = $4 or order_id = any($2) or refund_id = any($5) or group_id in (select id from private.historical_import_groups where customer_id = any($1) or existing_customer_id = any($1) or merged_into in (select id from private.historical_import_groups where customer_id = any($1) or existing_customer_id = any($1)))'),
    (73, 'private.historical_import_groups',       'Import customer groups', 'batch_id = $4 or customer_id = any($1) or existing_customer_id = any($1) or merged_into in (select id from private.historical_import_groups where customer_id = any($1) or existing_customer_id = any($1))'),
    (74, 'private.historical_customers',           'Import customer provenance', 'batch_id = $4 or customer_id = any($1)'),
    (75, 'public.order_refunds',                   'Refunds', 'id = any($5)'),
    (80, 'public.orders',                          'Orders', 'id = any($2)'),
    (81, 'public.quotation_lines',                 'Quotation lines', 'quotation_id in (select id from public.quotations where customer_id = any($1))'),
    (82, 'private.quotation_internal',             'Quotation internal data', 'quotation_id in (select id from public.quotations where customer_id = any($1))'),
    (83, 'public.quotations',                      'Quotations', 'customer_id = any($1)'),
    (90, 'private.customer_claim_codes',           'Claim codes', 'customer_id = any($1)'),
    (91, 'private.customer_notes',                 'Customer notes', 'customer_id = any($1)'),
    (92, 'public.customer_accounts',               'Sign-in links', 'customer_id = any($1)'),
    (93, 'private.claim_attempts',                 'Claim attempts of the deleted sign-in accounts', 'user_id = any($3)'),
    (95, 'private.historical_import_batches',      'Import batch record', 'id = $4'),
    (99, 'public.customers',                       'Customer profiles', 'id = any($1)')
  ) v(step, tbl, label, pred)
$$;
revoke all on function private.synthetic_registry() from public;

-- The only functions behind delete triggers that this cleanup may switch off (reviewed one by one):
--   forbid_mutation (append-only), require_write_ctx (writes only through staff functions), guard_historical_purge (an import is never deleted),
--   guard_order_cost_identity and guard_order_receipt_identity (a cost / receipt is never deleted), and order_costs_recovery_guard (a cost may not fall below the product
--   cost that refunds recovered: the recoveries (step 27) are removed with their refunds before any cost entry (step 46), so nothing is left for it to protect).
-- A delete trigger on a listed table that is NOT one of these (a future guard, or a trigger that keeps a summary) blocks the cleanup until it is reviewed.
create or replace function private.synthetic_allowed_guards()
returns text[]
language sql
immutable
set search_path = ''
as $$
  select array['private.forbid_mutation()', 'private.require_write_ctx()', 'private.guard_historical_purge()',
               'private.guard_order_cost_identity()', 'private.guard_order_receipt_identity()', 'private.order_costs_recovery_guard()']::text[]
$$;
revoke all on function private.synthetic_allowed_guards() from public;

-- Static dependency check (no data needed): a table that refers to a listed table but is not itself listed.
create or replace function private.synthetic_coverage_gaps()
returns table (child text, parent text)
language sql
stable
security definer
set search_path = ''
as $$
  select c.conrelid::regclass::text, c.confrelid::regclass::text
  from pg_constraint c
  where c.contype = 'f'
    and c.confrelid::regclass::text in (select tbl from private.synthetic_registry())
    and c.conrelid::regclass::text not in (select tbl from private.synthetic_registry())
$$;
revoke all on function private.synthetic_coverage_gaps() from public;

-- ---------------------------------------------------------------------------------------------------------------
-- 5. The scope: exact rows per table (count + a digest of the rows), every dependency that would be broken, every guard that would be switched off.
--    Read only (STABLE). The fingerprint is built from this, so the execute step can prove the impact has not changed since the preview.
-- ---------------------------------------------------------------------------------------------------------------
create or replace function private.synthetic_scope(p_customers uuid[], p_orders uuid[], p_users uuid[], p_batch uuid, p_ledger uuid[])
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  reg record;
  fk record;
  g record;
  n bigint;
  dg text;
  tables jsonb := '[]'::jsonb;
  blockers jsonb := '[]'::jsonb;
  guards jsonb := '[]'::jsonb;
  reg_tables text[] := array(select tbl from private.synthetic_registry());
  child_pred text;
  parent_pred text;
begin
  for reg in select * from private.synthetic_registry() order by step loop
    execute format(
      'select count(*), coalesce(md5(string_agg(md5((to_jsonb(t) - ''content'')::text), '','' order by md5((to_jsonb(t) - ''content'')::text))), '''') from %s t where %s',
      reg.tbl, reg.pred)
      into n, dg using p_customers, p_orders, p_users, p_batch, p_ledger;
    tables := tables || jsonb_build_array(jsonb_build_object('step', reg.step, 'table', reg.tbl, 'label', reg.label, 'rows', n, 'digest', dg));
  end loop;

  -- (a) a table the cleanup does not know refers to one it deletes from
  for g in select * from private.synthetic_coverage_gaps() loop
    blockers := blockers || jsonb_build_array(jsonb_build_object('code', 'unreviewed_table', 'rows', 0,
      'message', 'The table ' || g.child || ' refers to ' || g.parent || ' and is not covered by the cleanup. It has to be reviewed before anything is deleted.'));
  end loop;

  -- (b) a row OUTSIDE the selection that refers to a row INSIDE it (it would be orphaned, or the deletion would be refused)
  for fk in
    select c.conname::text as conname, c.conrelid::regclass::text as child, c.confrelid::regclass::text as parent,
           (select string_agg('c.' || quote_ident(a.attname) || ' = p.' || quote_ident(b.attname), ' and ' order by k.ord)
              from unnest(c.conkey, c.confkey) with ordinality as k(ck, pk, ord)
              join pg_attribute a on a.attrelid = c.conrelid and a.attnum = k.ck
              join pg_attribute b on b.attrelid = c.confrelid and b.attnum = k.pk) as join_cond
    from pg_constraint c
    where c.contype = 'f' and c.confrelid::regclass::text = any(reg_tables) and c.conrelid::regclass::text = any(reg_tables)
    order by 2, 3, 1
  loop
    select r.pred into child_pred from private.synthetic_registry() r where r.tbl = fk.child;
    select r.pred into parent_pred from private.synthetic_registry() r where r.tbl = fk.parent;
    execute format('select count(*) from %s c where not coalesce((%s), false) and exists (select 1 from %s p where (%s) and %s)',
                   fk.child, child_pred, fk.parent, parent_pred, fk.join_cond)
      into n using p_customers, p_orders, p_users, p_batch, p_ledger;
    if n > 0 then
      blockers := blockers || jsonb_build_array(jsonb_build_object('code', 'outside_reference', 'rows', n,
        'message', n || ' row(s) in ' || fk.child || ' that are NOT part of this selection still refer to ' || fk.parent || ' rows that would be deleted.'));
    end if;
  end loop;

  -- (c) a sign-in account selected for deletion that something else still uses (a staff row, a profile outside the selection)
  for fk in
    select c.conrelid::regclass::text as child, (select a.attname::text from pg_attribute a where a.attrelid = c.conrelid and a.attnum = c.conkey[1]) as col
    from pg_constraint c
    where c.contype = 'f' and c.confrelid = 'auth.users'::regclass and c.connamespace in ('public'::regnamespace, 'private'::regnamespace)
    order by 1, 2
  loop
    select r.pred into child_pred from private.synthetic_registry() r where r.tbl = fk.child;
    execute format('select count(*) from %s c where c.%I = any($3) and not coalesce((%s), false)', fk.child, fk.col, coalesce(child_pred, 'false'))
      into n using p_customers, p_orders, p_users, p_batch, p_ledger;
    if n > 0 then
      blockers := blockers || jsonb_build_array(jsonb_build_object('code', 'account_in_use', 'rows', n,
        'message', 'A sign-in account selected for deletion is still used by ' || fk.child || ' (' || n || ' row(s)).'));
    end if;
  end loop;

  -- (d) the guards that will be switched off for the transaction; an unreviewed one blocks
  for g in
    select t.tgrelid::regclass::text as tbl, t.tgname::text as trg, p.oid::regprocedure::text as fn
    from pg_trigger t join pg_proc p on p.oid = t.tgfoid
    where not t.tgisinternal and (t.tgtype & 8) <> 0 and t.tgrelid::regclass::text = any(reg_tables)
    order by 1, 2
  loop
    guards := guards || jsonb_build_array(jsonb_build_object('table', g.tbl, 'trigger', g.trg, 'function', g.fn));
    if g.fn <> all (private.synthetic_allowed_guards()) then
      blockers := blockers || jsonb_build_array(jsonb_build_object('code', 'unreviewed_trigger', 'rows', 0,
        'message', 'The delete trigger ' || g.trg || ' on ' || g.tbl || ' (' || g.fn || ') has not been reviewed for the cleanup.'));
    end if;
  end loop;

  return jsonb_build_object('tables', tables, 'blockers', blockers, 'guards', guards);
end;
$$;
revoke all on function private.synthetic_scope(uuid[], uuid[], uuid[], uuid, uuid[]) from public;

-- ---------------------------------------------------------------------------------------------------------------
-- 6. Money, points and reporting totals of a set of orders and loyalty entries. Additive on purpose: every key is a count or a sum, so
--    "everything after = everything before - what was removed" can be checked key by key.
-- ---------------------------------------------------------------------------------------------------------------
create or replace function private.synthetic_financials(p_orders uuid[], p_ledger uuid[])
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select jsonb_build_object(
    'orders',                     (select count(*) from public.orders o where o.id = any(p_orders)),
    'historical_orders',          (select count(*) from public.orders o where o.id = any(p_orders) and o.origin = 'historical_import'),
    'platform_orders',            (select count(*) from public.orders o where o.id = any(p_orders) and o.origin <> 'historical_import'),
    'cancelled_orders',           (select count(*) from public.orders o where o.id = any(p_orders) and o.status = 'cancelled'),
    'gross_minor',                (select coalesce(sum(o.total_minor), 0) from public.orders o where o.id = any(p_orders) and o.status <> 'cancelled'),
    'net_payable_minor',          (select coalesce(sum(o.net_payable_minor), 0) from public.orders o where o.id = any(p_orders) and o.status <> 'cancelled'),
    'paid_minor',                 (select coalesce(sum(o.amount_paid_minor), 0) from public.orders o where o.id = any(p_orders)),
    'recognised_revenue_minor',   (select coalesce(sum(c.net_revenue_minor), 0) from private.order_completions c where c.order_id = any(p_orders)),
    'direct_cost_minor',          (select coalesce(sum(r.actual_minor + r.estimated_minor), 0) from private.order_cost_rollup() r
                                   where r.order_id = any(p_orders) and exists (select 1 from private.order_completions c where c.order_id = r.order_id)),
    'profit_minor',               (select coalesce(sum(c.net_revenue_minor), 0) from private.order_completions c where c.order_id = any(p_orders))
                                  - (select coalesce(sum(r.actual_minor + r.estimated_minor), 0) from private.order_cost_rollup() r
                                     where r.order_id = any(p_orders) and exists (select 1 from private.order_completions c where c.order_id = r.order_id)),
    'payment_rows',               (select count(*) from public.payments p where p.order_id = any(p_orders)),
    'payments_minor',             (select coalesce(sum(p.amount_minor), 0) from public.payments p where p.order_id = any(p_orders)),
    'loyalty_entries',            (select count(*) from public.loyalty_ledger l where l.id = any(p_ledger)),
    'loyalty_points_net',         (select coalesce(sum(l.points), 0) from public.loyalty_ledger l where l.id = any(p_ledger)),
    'loyalty_points_awarded',     (select coalesce(sum(l.points), 0) from public.loyalty_ledger l where l.id = any(p_ledger) and l.points > 0),
    'loyalty_points_deducted',    (select coalesce(sum(l.points), 0) from public.loyalty_ledger l where l.id = any(p_ledger) and l.points < 0),
    -- refunds (their ids travel in p_ledger, see the registry): every figure is a count or a sum, so "after = before - removed" holds key by key; net revenue and profit
    -- after refunds are differences of sums
    'refund_rows',                (select count(*) from public.order_refunds r where r.id = any(p_ledger)),
    'refunds_confirmed_minor',    (select coalesce(sum(r.amount_minor), 0) from public.order_refunds r where r.id = any(p_ledger) and r.status = 'confirmed'),
    'refunds_pending_minor',      (select coalesce(sum(r.amount_minor), 0) from public.order_refunds r where r.id = any(p_ledger) and r.status = 'pending'),
    'refunds_unallocated_minor',  (select coalesce(sum(r.amount_minor), 0) from public.order_refunds r where r.id = any(p_ledger) and r.status = 'confirmed' and r.allocation = 'unallocated'),
    'refunds_revenue_minor',      (select coalesce(sum(r.amount_minor), 0) from public.order_refunds r where r.id = any(p_ledger) and r.status = 'confirmed' and r.revenue_effect),
    'net_revenue_minor',          (select coalesce(sum(c.net_revenue_minor), 0) from private.order_completions c where c.order_id = any(p_orders))
                                  - (select coalesce(sum(r.amount_minor), 0) from public.order_refunds r where r.id = any(p_ledger) and r.status = 'confirmed' and r.revenue_effect),
    -- the refunds that count against profit (an order with no recorded cost is left out, like its revenue; a refund that belongs to no order always counts), the product cost
    -- the owner says came back with the confirmed refunds (an unallocated refund's only once the owner verified it), and the figures built from them. All are sums.
    'refunds_in_profit_minor',    (select coalesce(sum(rf.amount_minor), 0) from public.order_refunds rf
                                   where rf.id = any(p_ledger) and rf.status = 'confirmed' and rf.revenue_effect
                                     and (rf.allocation = 'unallocated' or exists (select 1 from private.order_cost_rollup() cr where cr.order_id = rf.order_id and cr.cost_state <> 'missing'))),
    'recovered_minor',            (select coalesce(sum(c.amount_minor), 0) from private.refund_cost_recoveries c join public.order_refunds rf on rf.id = c.refund_id
                                   where rf.id = any(p_ledger) and rf.status = 'confirmed' and (rf.allocation = 'order' or c.verified)),
    'recoveries_stated',          (select count(*) from private.refund_cost_recoveries c join public.order_refunds rf on rf.id = c.refund_id
                                   where rf.id = any(p_ledger) and rf.status = 'confirmed' and c.amount_minor is not null),
    'recoveries_not_stated',      (select count(*) from public.order_refunds rf left join private.refund_cost_recoveries c on c.refund_id = rf.id
                                   where rf.id = any(p_ledger) and rf.status = 'confirmed' and c.amount_minor is null),
    'proposed_recovery_minor',    (select coalesce(sum(c.amount_minor), 0) from private.refund_cost_recoveries c join public.order_refunds rf on rf.id = c.refund_id
                                   where rf.id = any(p_ledger) and rf.status = 'pending'),
    'adjusted_direct_cost_minor', (select coalesce(sum(r.actual_minor + r.estimated_minor), 0) from private.order_cost_rollup() r
                                   where r.order_id = any(p_orders) and exists (select 1 from private.order_completions c where c.order_id = r.order_id))
                                  - (select coalesce(sum(c.amount_minor), 0) from private.refund_cost_recoveries c join public.order_refunds rf on rf.id = c.refund_id
                                     where rf.id = any(p_ledger) and rf.status = 'confirmed' and (rf.allocation = 'order' or c.verified)),
    'profit_after_refunds_minor', (select coalesce(sum(c.net_revenue_minor), 0) from private.order_completions c where c.order_id = any(p_orders))
                                  - (select coalesce(sum(r.actual_minor + r.estimated_minor), 0) from private.order_cost_rollup() r
                                     where r.order_id = any(p_orders) and exists (select 1 from private.order_completions c where c.order_id = r.order_id))
                                  - (select coalesce(sum(rf.amount_minor), 0) from public.order_refunds rf
                                     where rf.id = any(p_ledger) and rf.status = 'confirmed' and rf.revenue_effect
                                       and (rf.allocation = 'unallocated' or exists (select 1 from private.order_cost_rollup() cr where cr.order_id = rf.order_id and cr.cost_state <> 'missing')))
                                  + (select coalesce(sum(c.amount_minor), 0) from private.refund_cost_recoveries c join public.order_refunds rf on rf.id = c.refund_id
                                     where rf.id = any(p_ledger) and rf.status = 'confirmed' and (rf.allocation = 'order' or c.verified))
  )
$$;
revoke all on function private.synthetic_financials(uuid[], uuid[]) from public;

-- Every unrelated record, as a digest. Taken before and after a run: they must be identical.
--   $1 the customers a run may touch (deleted, or kept with their imported orders removed)   $2 the orders being deleted   $3 the sign-in accounts being deleted
create or replace function private.synthetic_unrelated_digest(p_affected uuid[], p_orders uuid[], p_users uuid[])
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  r record;
  res jsonb := '{}'::jsonb;
  dg text;
begin
  for r in select * from (values
      ('customers',             'public.customers',              'id <> all($1)',                                   'to_jsonb(t)'),
      ('orders',                'public.orders',                 'id <> all($2)',                                   'to_jsonb(t)'),
      ('order_items',           'public.order_items',            'order_id <> all($2)',                             'to_jsonb(t)'),
      ('payments',              'public.payments',               'order_id <> all($2)',                             'to_jsonb(t)'),
      ('payment_details',       'private.payment_details',       'payment_id not in (select id from public.payments where order_id = any($2))', 'to_jsonb(t)'),
      ('loyalty_ledger',        'public.loyalty_ledger',         'customer_id <> all($1)',                          'to_jsonb(t)'),
      ('customer_accounts',     'public.customer_accounts',      'customer_id <> all($1)',                          'to_jsonb(t)'),
      ('order_completions',     'private.order_completions',     'order_id <> all($2)',                             'to_jsonb(t)'),
      ('order_costs',           'private.order_costs',           'order_id <> all($2)',                             'to_jsonb(t)'),
      ('order_status_history',  'private.order_status_history',  'order_id <> all($2)',                             'to_jsonb(t)'),
      ('order_tracking_events', 'public.order_tracking_events',  'order_id <> all($2)',                             'to_jsonb(t)'),
      ('order_receipts',        'private.order_receipts',        'order_id <> all($2)',                             'to_jsonb(t) - ''content'''),
      ('quotations',            'public.quotations',             'customer_id <> all($1)',                          'to_jsonb(t)'),
      ('historical_orders',     'private.historical_orders',     'order_id <> all($2)',                             'to_jsonb(t)'),
      ('staff_members',         'private.staff_members',         'true',                                            'jsonb_build_object(''u'', t.user_id, ''r'', t.role_code, ''a'', t.is_active)'),
      ('sign_in_accounts',      'auth.users',                    'id <> all($3)',                                   'jsonb_build_object(''id'', t.id, ''email'', t.email)')
    ) v(name, tbl, pred, expr)
  loop
    execute format('select coalesce(md5(string_agg(md5((%s)::text), '','' order by md5((%s)::text))), '''') from %s t where %s', r.expr, r.expr, r.tbl, r.pred)
      into dg using p_affected, p_orders, p_users;
    res := res || jsonb_build_object(r.name, dg);
  end loop;
  -- every unrelated customer's loyalty balance, as its own digest
  select coalesce(md5(string_agg(x.customer_id::text || ':' || x.balance::text, ',' order by x.customer_id::text)), '') into dg
  from (select l.customer_id, sum(l.points) as balance from public.loyalty_ledger l where l.customer_id <> all(p_affected) group by l.customer_id) x;
  return res || jsonb_build_object('loyalty_balances', dg);
end;
$$;
revoke all on function private.synthetic_unrelated_digest(uuid[], uuid[], uuid[]) from public;

-- Every row of every table the cleanup may delete from that is NOT being deleted, as one digest per table (the registry's own predicates, so it can never disagree
-- with the deletes). Taken before and after a run: they must be identical. This is what proves that the part of a historical import that stays (its other rows,
-- groups, orders, customers and attachments), the other orders of a profile that stays and every other record are exactly as they were.
create or replace function private.synthetic_remainder_digest(p_customers uuid[], p_orders uuid[], p_users uuid[], p_batch uuid, p_ledger uuid[])
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  reg record;
  dg text;
  res jsonb := '{}'::jsonb;
begin
  for reg in select * from private.synthetic_registry() order by step loop
    execute format(
      'select coalesce(md5(string_agg(md5((to_jsonb(t) - ''content'')::text), '','' order by md5((to_jsonb(t) - ''content'')::text))), '''') from %s t where not coalesce((%s), false)',
      reg.tbl, reg.pred)
      into dg using p_customers, p_orders, p_users, p_batch, p_ledger;
    res := res || jsonb_build_object(reg.tbl, dg);
  end loop;
  return res;
end;
$$;
revoke all on function private.synthetic_remainder_digest(uuid[], uuid[], uuid[], uuid, uuid[]) from public;

-- Rows that refer to a missing row, per foreign key (all foreign keys of schemas public and private). Taken before and after: no key may get worse.
create or replace function private.synthetic_orphan_counts()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  fk record;
  n bigint;
  total bigint := 0;
  res jsonb := '{}'::jsonb;
begin
  for fk in
    select c.conrelid::regclass::text as child, c.confrelid::regclass::text as parent, c.conname::text as conname,
           (select string_agg('c.' || quote_ident(a.attname) || ' = p.' || quote_ident(b.attname), ' and ' order by k.ord)
              from unnest(c.conkey, c.confkey) with ordinality as k(ck, pk, ord)
              join pg_attribute a on a.attrelid = c.conrelid and a.attnum = k.ck
              join pg_attribute b on b.attrelid = c.confrelid and b.attnum = k.pk) as join_cond,
           (select string_agg('c.' || quote_ident(a.attname) || ' is not null', ' and ')
              from unnest(c.conkey) as k(ck) join pg_attribute a on a.attrelid = c.conrelid and a.attnum = k.ck) as not_null
    from pg_constraint c
    where c.contype = 'f' and c.connamespace in ('public'::regnamespace, 'private'::regnamespace)
    order by 1, 3
  loop
    execute format('select count(*) from %s c where %s and not exists (select 1 from %s p where %s)', fk.child, fk.not_null, fk.parent, fk.join_cond) into n;
    if n > 0 then
      res := res || jsonb_build_object(fk.child || '.' || fk.conname, n);
      total := total + n;
    end if;
  end loop;
  return jsonb_build_object('total', total, 'by_foreign_key', res);
end;
$$;
revoke all on function private.synthetic_orphan_counts() from public;

-- The state of every trigger of schemas public and private, as one digest.
create or replace function private.synthetic_trigger_state()
returns text
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce(md5(string_agg(t.tgrelid::regclass::text || ':' || t.tgname::text || ':' || t.tgenabled::text, ',' order by t.tgrelid::regclass::text, t.tgname::text)), '')
  from pg_trigger t
  where not t.tgisinternal and t.tgrelid::regclass::text ~ '^(public|private)[.]'
$$;
revoke all on function private.synthetic_trigger_state() from public;

create or replace function private.synthetic_uuids(p_plan jsonb, p_path text[])
returns uuid[]
language sql
immutable
set search_path = ''
as $$ select coalesce(array(select jsonb_array_elements_text(p_plan #> p_path)::uuid), '{}'::uuid[]) $$;
revoke all on function private.synthetic_uuids(jsonb, text[]) from public;

-- A sign-in address or phone number as the owner may see it on screen: enough to recognise it, not enough to copy it.
create or replace function private.synthetic_mask_email(p_email text)
returns text
language sql
immutable
set search_path = ''
as $$ select case when p_email is null then null else regexp_replace(p_email, '^(.).*(@.*)$', '\1***\2') end $$;
create or replace function private.synthetic_mask_phone(p_phone text)
returns text
language sql
immutable
set search_path = ''
as $$ select case when p_phone is null then null when length(p_phone) <= 7 then repeat('*', length(p_phone)) else left(p_phone, 4) || repeat('*', length(p_phone) - 7) || right(p_phone, 3) end $$;
revoke all on function private.synthetic_mask_email(text) from public;
revoke all on function private.synthetic_mask_phone(text) from public;

-- Does a customer (and the accounts linked to them) look like synthetic data? (+9745555xxxx phone numbers, example.test / .com / .org addresses). Information only:
-- a record that does NOT look synthetic needs the owner's extra, explicit acknowledgement before it can be deleted.
create or replace function private.synthetic_looks_synthetic(p_phone text, p_email text, p_account_emails text[])
returns boolean
language sql
immutable
set search_path = ''
as $$
  select (p_phone is null or p_phone ~ '^[+]9745555[0-9]{3,4}$')
     and (p_email is null or p_email ~* '@example[.](test|com|org)$')
     and not exists (select 1 from unnest(coalesce(p_account_emails, '{}'::text[])) e where e is not null and e !~* '@example[.](test|com|org)$')
$$;
revoke all on function private.synthetic_looks_synthetic(text, text, text[]) from public;

-- What the refunds of a plan look like (for the preview): counts and sums by kind. Identifiers and amounts only; no name, reason or note.
create or replace function private.synthetic_refund_summary(p_refunds uuid[])
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select jsonb_build_object(
    'total', count(*),
    'confirmed', count(*) filter (where r.status = 'confirmed'), 'confirmed_minor', coalesce(sum(r.amount_minor) filter (where r.status = 'confirmed'), 0),
    'pending', count(*) filter (where r.status = 'pending'), 'pending_minor', coalesce(sum(r.amount_minor) filter (where r.status = 'pending'), 0),
    'other_status', count(*) filter (where r.status not in ('confirmed', 'pending')),
    'unallocated', count(*) filter (where r.allocation = 'unallocated'), 'unallocated_minor', coalesce(sum(r.amount_minor) filter (where r.allocation = 'unallocated'), 0),
    'imported', count(*) filter (where r.source = 'historical_import'),
    'with_points_adjustment', (select count(*) from private.refund_loyalty rl where rl.refund_id = any(p_refunds) and rl.entry_id is not null),
    -- the recoverable product cost recorded on these refunds (internal): how many state one (0 included), how many do not, and the sum of the confirmed ones
    'recoveries_stated', (select count(*) from private.refund_cost_recoveries c where c.refund_id = any(p_refunds) and c.amount_minor is not null),
    'recoveries_not_stated', (select count(*) from public.order_refunds x left join private.refund_cost_recoveries c on c.refund_id = x.id where x.id = any(p_refunds) and c.amount_minor is null),
    'recovered_minor', (select coalesce(sum(c.amount_minor), 0) from private.refund_cost_recoveries c join public.order_refunds x on x.id = c.refund_id where x.id = any(p_refunds) and x.status = 'confirmed'))
  from public.order_refunds r where r.id = any(p_refunds)
$$;
revoke all on function private.synthetic_refund_summary(uuid[]) from public;

-- ---------------------------------------------------------------------------------------------------------------
-- 7. The plan for ONE customer.
-- ---------------------------------------------------------------------------------------------------------------
create or replace function private.synthetic_plan_customer(p_customer uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  c public.customers%rowtype;
  v_orders uuid[];
  v_ledger uuid[];
  v_refunds uuid[];
  v_users uuid[] := '{}';
  blockers jsonb := '[]'::jsonb;
  accounts jsonb := '[]'::jsonb;
  account_emails text[] := '{}';
  u record;
  scope jsonb;
  fin jsonb;
  looks boolean;
  needs_ack boolean;
  phrase text;
  fp text;
  audit_ids text[];
  ids jsonb;
begin
  select * into c from public.customers where id = p_customer;
  if not found then
    raise exception 'customer not found' using errcode = 'P0002';
  end if;

  if exists (select 1 from private.historical_customers h where h.customer_id = c.id)
     or exists (select 1 from public.orders o where o.customer_id = c.id and o.origin = 'historical_import')
     or exists (select 1 from private.historical_import_groups g where g.customer_id = c.id or g.existing_customer_id = c.id) then
    blockers := blockers || jsonb_build_array(jsonb_build_object('code', 'import_customer', 'rows', 1,
      'message', 'This customer was created by, or took part in, a historical import. Remove it together with its import batch, not on its own.'));
  end if;

  v_orders := array(select o.id from public.orders o where o.customer_id = c.id order by o.id);
  -- ONLY the customer's own entries. An entry of ANOTHER customer that merely refers to one of these orders is not theirs to delete: it is an outside reference, and it blocks.
  v_ledger := array(select l.id from public.loyalty_ledger l where l.customer_id = c.id order by l.id);
  -- the customer's refunds: those of the customer, and those of its orders
  v_refunds := array(select rf.id from public.order_refunds rf where rf.customer_id = c.id or rf.order_id = any(v_orders) order by rf.id);

  for u in
    select ca.user_id, ca.linked_via, au.email,
           exists (select 1 from private.staff_members s where s.user_id = ca.user_id) as is_staff,
           (select count(*) from public.customer_accounts x where x.user_id = ca.user_id and x.customer_id <> c.id) as other_links,
           ca.user_id = (select auth.uid()) as is_self
    from public.customer_accounts ca left join auth.users au on au.id = ca.user_id
    where ca.customer_id = c.id
    order by ca.user_id
  loop
    account_emails := account_emails || u.email;
    if not u.is_staff and u.other_links = 0 and not u.is_self then
      v_users := v_users || u.user_id;
      accounts := accounts || jsonb_build_array(jsonb_build_object('user_id', u.user_id, 'email_masked', private.synthetic_mask_email(u.email), 'linked_via', u.linked_via,
        'action', 'delete', 'why', 'Sign-in account used only by this customer: it is deleted with its sessions and sign-in identities.'));
    else
      accounts := accounts || jsonb_build_array(jsonb_build_object('user_id', u.user_id, 'email_masked', private.synthetic_mask_email(u.email), 'linked_via', u.linked_via,
        'action', 'keep',
        'why', case when u.is_staff then 'Staff account: it is NEVER deleted. Only its link to this customer is removed.'
                    when u.is_self then 'This is the account you are signed in with: it is never deleted. Only its link to this customer is removed.'
                    else 'This account is also linked to ' || u.other_links || ' other customer profile(s): it is kept. Only its link to this customer is removed.' end));
    end if;
  end loop;

  scope := private.synthetic_scope(array[c.id], v_orders, v_users, null, v_ledger || v_refunds);
  blockers := blockers || (scope -> 'blockers');
  fin := private.synthetic_financials(v_orders, v_ledger || v_refunds);
  looks := private.synthetic_looks_synthetic(c.phone, c.email, account_emails);
  needs_ack := not looks;
  phrase := case when needs_ack then 'DELETE NON-SYNTHETIC CUSTOMER ' else 'DELETE TEST CUSTOMER ' end || c.customer_code;

  ids := jsonb_build_object('customers', to_jsonb(array[c.id]), 'affected', to_jsonb(array[c.id]), 'orders', to_jsonb(v_orders), 'users', to_jsonb(v_users),
                            'ledger', to_jsonb(v_ledger), 'awards', '[]'::jsonb, 'refunds', to_jsonb(v_refunds));
  fp := md5(jsonb_build_object('v', 1, 'kind', 'customer', 'ids', ids, 'tables', scope -> 'tables', 'needs_ack', needs_ack, 'accounts', accounts)::text);

  audit_ids := array[c.id::text] || array(select x::text from unnest(v_orders) x) || array(select p.id::text from public.payments p where p.order_id = any(v_orders));
  return jsonb_build_object(
    'kind', 'customer',
    'target', jsonb_build_object('id', c.id, 'code', c.customer_code, 'name', c.full_name, 'phone_masked', private.synthetic_mask_phone(c.phone),
                                 'email_masked', private.synthetic_mask_email(c.email), 'source', c.source, 'created_at', c.created_at),
    'ids', ids,
    'customers', jsonb_build_array(jsonb_build_object('id', c.id, 'code', c.customer_code, 'name', c.full_name, 'action', 'delete', 'looks_synthetic', looks, 'reasons', '[]'::jsonb)),
    'accounts', accounts,
    'orders_total', cardinality(v_orders),
    'orders', coalesce((select jsonb_agg(jsonb_build_object('order_ref', o.order_ref, 'status', o.status, 'origin', o.origin, 'total_minor', o.total_minor,
                          'net_payable_minor', o.net_payable_minor, 'paid_minor', o.amount_paid_minor,
                          'items', (select count(*) from public.order_items i where i.order_id = o.id),
                          'payments', (select count(*) from public.payments p where p.order_id = o.id)) order by o.created_at, o.id)
                        from (select * from public.orders where id = any(v_orders) order by created_at, id limit 100) o), '[]'::jsonb),
    'financials', fin,
    'refunds', private.synthetic_refund_summary(v_refunds),
    'loyalty', jsonb_build_object('balance_points', coalesce((select sum(l.points) from public.loyalty_ledger l where l.customer_id = c.id), 0), 'entries', cardinality(v_ledger)),
    'scope', scope,
    'audit', jsonb_build_object(
      'entries_kept', (select count(*) from private.audit_log a where a.entity_id = any(audit_ids)),
      'entries_with_typed_text', (select count(*) from private.audit_log a where a.entity_id = any(audit_ids) and (a.details ? 'reason' or a.details ? 'file_name'))),
    'blockers', blockers,
    'needs_ack', needs_ack,
    'confirm_phrase', phrase,
    'fingerprint', fp,
    'can_execute', jsonb_array_length(blockers) = 0);
end;
$$;
revoke all on function private.synthetic_plan_customer(uuid) from public;

-- ---------------------------------------------------------------------------------------------------------------
-- 8. The plan for ONE import batch.
--    Identified by provenance (private.historical_orders / private.historical_customers of THIS batch), never by a name or an order-number prefix.
--    A profile is DELETED only if this batch created it and nothing outside the batch uses it; otherwise it is KEPT (its imported orders and awards still go).
-- ---------------------------------------------------------------------------------------------------------------
create or replace function private.synthetic_plan_batch(p_batch uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  b private.historical_import_batches%rowtype;
  v_orders uuid[];
  v_awards uuid[];
  v_led uuid[];
  v_refunds uuid[];
  v_refund_ledger uuid[];
  v_affected uuid[];
  v_del uuid[] := '{}';
  v_keep uuid[] := '{}';
  v_users uuid[] := '{}';
  blockers jsonb := '[]'::jsonb;
  people jsonb := '[]'::jsonb;
  accounts jsonb := '[]'::jsonb;
  account_emails text[];
  c record;
  u record;
  reasons jsonb;
  action text;
  looks boolean;
  any_unlooking boolean := false;
  scope jsonb;
  fin jsonb;
  needs_ack boolean;
  phrase text;
  fp text;
  ids jsonb;
  audit_ids text[];
  redeemed integer := 0;
  adjusted integer;
begin
  select * into b from private.historical_import_batches where id = p_batch;
  if not found then
    raise exception 'import batch not found' using errcode = 'P0002';
  end if;
  if b.status <> 'committed' then
    blockers := blockers || jsonb_build_array(jsonb_build_object('code', 'batch_not_committed', 'rows', 1,
      'message', 'This import is ' || b.status || ', not committed. A staged import is discarded in the import wizard; there are no imported orders to remove here.'));
  end if;

  v_orders := array(select h.order_id from private.historical_orders h where h.batch_id = b.id order by h.order_id);
  v_awards := array(select h.loyalty_entry_id from private.historical_orders h where h.batch_id = b.id and h.loyalty_entry_id is not null order by h.loyalty_entry_id);
  -- every customer this batch touched: the profiles it CREATED, and the existing profiles that own its orders
  v_affected := array(select x from (
    select hc.customer_id as x from private.historical_customers hc where hc.batch_id = b.id
    union select o.customer_id from public.orders o where o.id = any(v_orders)) s order by x);

  -- The refunds that go with this import: those of its orders, and EVERY refund this import recorded (by provenance), including an unallocated one and one tied to an
  -- order that stays. Their own loyalty adjustments go with them (a refund is never deleted while its points stay deducted, and never twice).
  v_refunds := array(select rf.id from public.order_refunds rf
                      where rf.order_id = any(v_orders) or rf.id in (select p.refund_id from private.refund_import_provenance p where p.batch_id = b.id) order by rf.id);
  v_refund_ledger := array(select x from (select rl.entry_id as x from private.refund_loyalty rl where rl.refund_id = any(v_refunds) and rl.entry_id is not null
                                           union select rl.reversal_entry_id from private.refund_loyalty rl where rl.refund_id = any(v_refunds) and rl.reversal_entry_id is not null) s order by x);
  v_led := v_awards || v_refund_ledger;

  -- Imported points that were spent or changed afterwards: block, never guess.
  select count(*) into adjusted from public.loyalty_ledger l
   where l.order_id = any(v_orders) and l.id <> all(v_led);
  if adjusted > 0 then
    blockers := blockers || jsonb_build_array(jsonb_build_object('code', 'imported_points_adjusted', 'rows', adjusted,
      'message', adjusted || ' loyalty entr(ies) were recorded against imported orders after the import (a reversal or an adjustment). The points cannot be removed safely.'));
  end if;

  for c in
    select cu.*, (hc.customer_id is not null) as created_here
    from public.customers cu left join private.historical_customers hc on hc.customer_id = cu.id and hc.batch_id = b.id
    where cu.id = any(v_affected)
    order by cu.created_at, cu.id
  loop
    reasons := '[]'::jsonb;
    if not c.created_here then
      reasons := reasons || to_jsonb('Existing profile: the import attached orders to it, it did not create it.'::text);
    end if;
    if exists (select 1 from public.orders o where o.customer_id = c.id and o.id <> all(v_orders)) then
      reasons := reasons || to_jsonb('Has orders that do not belong to this import.'::text);
    end if;
    if exists (select 1 from public.quotations q where q.customer_id = c.id) then
      reasons := reasons || to_jsonb('Has quotations.'::text);
    end if;
    if exists (select 1 from public.loyalty_ledger l where l.customer_id = c.id and l.id <> all(v_led)) then
      reasons := reasons || to_jsonb('Has loyalty entries that are not awards of this import.'::text);
    end if;
    if exists (select 1 from private.historical_customers h2 where h2.customer_id = c.id and h2.batch_id <> b.id)
       or exists (select 1 from private.historical_import_groups g where (g.customer_id = c.id or g.existing_customer_id = c.id) and g.batch_id <> b.id)
       or exists (select 1 from private.historical_orders h3 join public.orders o3 on o3.id = h3.order_id where o3.customer_id = c.id and h3.batch_id <> b.id) then
      reasons := reasons || to_jsonb('Is also used by another import.'::text);
    end if;
    action := case when jsonb_array_length(reasons) = 0 then 'delete' else 'keep' end;

    -- imported points spent or reversed: any negative entry that is not part of the import
    if exists (select 1 from public.loyalty_ledger l where l.customer_id = c.id and l.id <> all(v_led) and l.points < 0) then
      redeemed := redeemed + 1;
      reasons := reasons || to_jsonb('Points were spent or deducted after the import.'::text);
    end if;

    account_emails := array(select au.email from public.customer_accounts ca join auth.users au on au.id = ca.user_id where ca.customer_id = c.id);
    looks := private.synthetic_looks_synthetic(c.phone, c.email, account_emails);
    if action = 'delete' then
      v_del := v_del || c.id;
      if not looks then any_unlooking := true; end if;
    else
      v_keep := v_keep || c.id;
    end if;

    -- the sign-in accounts of this profile
    for u in
      select ca.user_id, ca.linked_via, au.email,
             exists (select 1 from private.staff_members s where s.user_id = ca.user_id) as is_staff,
             (select count(*) from public.customer_accounts x where x.user_id = ca.user_id and x.customer_id <> c.id) as other_links
      from public.customer_accounts ca left join auth.users au on au.id = ca.user_id
      where ca.customer_id = c.id
      order by ca.user_id
    loop
      if action = 'keep' then
        blockers := blockers || jsonb_build_array(jsonb_build_object('code', 'kept_profile_has_account', 'rows', 1,
          'message', 'A profile that stays (' || c.customer_code || ') is linked to a sign-in account. Removing its imported orders would change what that customer sees. Resolve the account first.'));
        accounts := accounts || jsonb_build_array(jsonb_build_object('user_id', u.user_id, 'email_masked', private.synthetic_mask_email(u.email), 'customer_code', c.customer_code,
          'action', 'blocked', 'why', 'Linked to a profile that stays.'));
      elsif u.is_staff or u.other_links > 0 then
        blockers := blockers || jsonb_build_array(jsonb_build_object('code', 'account_not_exclusive', 'rows', 1,
          'message', 'A sign-in account linked to ' || c.customer_code || ' is a staff account or is also linked to another profile. It must not be affected.'));
        accounts := accounts || jsonb_build_array(jsonb_build_object('user_id', u.user_id, 'email_masked', private.synthetic_mask_email(u.email), 'customer_code', c.customer_code,
          'action', 'blocked', 'why', case when u.is_staff then 'Staff account.' else 'Also linked to another profile.' end));
      else
        v_users := v_users || u.user_id;
        accounts := accounts || jsonb_build_array(jsonb_build_object('user_id', u.user_id, 'email_masked', private.synthetic_mask_email(u.email), 'customer_code', c.customer_code,
          'action', 'delete', 'why', 'Sign-in account used only by a profile this import created: deleted with its sessions and sign-in identities.'));
      end if;
    end loop;

    people := people || jsonb_build_array(jsonb_build_object('id', c.id, 'code', c.customer_code, 'name', c.full_name, 'action', action, 'looks_synthetic', looks, 'reasons', reasons,
      'balance_points', coalesce((select sum(l.points) from public.loyalty_ledger l where l.customer_id = c.id), 0),
      'award_points', coalesce((select sum(l.points) from public.loyalty_ledger l where l.customer_id = c.id and l.id = any(v_led)), 0)));
  end loop;
  if redeemed > 0 then
    blockers := blockers || jsonb_build_array(jsonb_build_object('code', 'imported_points_redeemed', 'rows', redeemed,
      'message', redeemed || ' customer(s) of this import have loyalty points that were spent or deducted after the import, so the imported points cannot be removed without corrupting a balance.'));
  end if;

  scope := private.synthetic_scope(v_del, v_orders, v_users, b.id, v_led || v_refunds);
  blockers := blockers || (scope -> 'blockers');
  fin := private.synthetic_financials(v_orders, v_led || v_refunds);
  needs_ack := any_unlooking;
  phrase := case when needs_ack then 'DELETE NON-SYNTHETIC IMPORT ' else 'DELETE IMPORT ' end || cardinality(v_orders) || ' ORDERS ' || cardinality(v_del) || ' CUSTOMERS';

  ids := jsonb_build_object('customers', to_jsonb(v_del), 'affected', to_jsonb(v_affected), 'orders', to_jsonb(v_orders), 'users', to_jsonb(v_users),
                            'ledger', to_jsonb(v_led), 'awards', to_jsonb(v_awards), 'batch', to_jsonb(b.id), 'refunds', to_jsonb(v_refunds));
  fp := md5(jsonb_build_object('v', 1, 'kind', 'batch', 'ids', ids, 'tables', scope -> 'tables', 'needs_ack', needs_ack, 'people', people, 'accounts', accounts)::text);

  audit_ids := array[b.id::text] || array(select x::text from unnest(v_orders) x) || array(select x::text from unnest(v_del) x);
  return jsonb_build_object(
    'kind', 'batch',
    'target', jsonb_build_object('id', b.id, 'label', b.source_label, 'status', b.status, 'created_at', b.created_at, 'committed_at', b.committed_at),
    'ids', ids,
    'customers', people,
    'customers_deleted', cardinality(v_del),
    'customers_kept', cardinality(v_keep),
    'accounts', accounts,
    'orders_total', cardinality(v_orders),
    'orders', coalesce((select jsonb_agg(jsonb_build_object('order_ref', o.order_ref, 'customer_code', cu.customer_code, 'completed_at', o.completed_at,
                          'net_payable_minor', o.net_payable_minor) order by o.completed_at, o.id)
                        from (select * from public.orders where id = any(v_orders) order by completed_at, id limit 100) o join public.customers cu on cu.id = o.customer_id), '[]'::jsonb),
    'financials', fin,
    'refunds', private.synthetic_refund_summary(v_refunds),
    'loyalty', jsonb_build_object('awards', cardinality(v_awards), 'points_awarded', (fin ->> 'loyalty_points_awarded')::bigint),
    'scope', scope,
    'audit', jsonb_build_object(
      'entries_kept', (select count(*) from private.audit_log a where a.entity_id = any(audit_ids)),
      'entries_with_typed_text', (select count(*) from private.audit_log a where a.entity_id = any(audit_ids) and (a.details ? 'reason' or a.details ? 'file_name'))),
    'blockers', blockers,
    'needs_ack', needs_ack,
    'confirm_phrase', phrase,
    'fingerprint', fp,
    'can_execute', jsonb_array_length(blockers) = 0);
end;
$$;
revoke all on function private.synthetic_plan_batch(uuid) from public;

-- ---------------------------------------------------------------------------------------------------------------
-- 8b. The plan for a SELECTION: any mix of customers and orders the owner ticked on the Customers and Orders pages (plan, preview and delete are one unit).
--     * A selected CUSTOMER is deleted with everything that belongs to it, including ALL of its orders (they are listed, never hidden). An imported customer is
--       allowed: only ITS rows, groups, orders and points leave the import; the rest of the import and its provenance stays.
--     * A selected ORDER is deleted with its own payments, items, costs, receipts, tracking and status history, the loyalty entries recorded against it, and (when it was
--       imported) its provenance row, its import row and that row's attachments. Its customer profile and every other order of that profile STAY. The profile's points
--       balance changes by exactly the entries removed, and a balance that would go negative blocks.
--     * Nothing is deleted that was not named, except what cannot exist without it (the customer's own orders, loyalty entries, sign-in links, claim codes, notes and
--       quotations; the order's own children). Every such record is in the preview.
--     * One combined plan, no double counting: every id is de-duplicated first, and a record shared by two selected items is counted once.
--     * If anything blocks, nothing is deleted at all (never a partial deletion).
-- ---------------------------------------------------------------------------------------------------------------
create or replace function private.synthetic_plan_selection(p_customers uuid[], p_orders uuid[])
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  c_max constant integer := 500;
  v_sel_customers uuid[];
  v_sel_orders uuid[];
  v_cust uuid[];
  v_orders uuid[];
  v_kept uuid[];
  v_affected uuid[];
  v_ledger uuid[];
  v_refunds uuid[];
  v_groups uuid[];
  v_users uuid[] := '{}';
  blockers jsonb := '[]'::jsonb;
  warnings jsonb := '[]'::jsonb;
  people jsonb := '[]'::jsonb;
  accounts jsonb := '[]'::jsonb;
  imports jsonb;
  c record;
  u record;
  reasons jsonb;
  looks boolean;
  any_unlooking boolean := false;
  scope jsonb;
  fin jsonb;
  needs_ack boolean;
  phrase text;
  subject text;
  fp text;
  ids jsonb;
  audit_ids text[];
  removed_points bigint;
  balance bigint;
  n_orders integer;
  n_cust integer;
  n_own integer;
  missing integer;
begin
  v_sel_customers := coalesce(array(select distinct x from unnest(p_customers) x where x is not null order by x), '{}'::uuid[]);
  v_sel_orders := coalesce(array(select distinct x from unnest(p_orders) x where x is not null order by x), '{}'::uuid[]);
  if cardinality(v_sel_customers) + cardinality(v_sel_orders) = 0 then
    raise exception 'nothing is selected' using errcode = '22023';
  end if;
  if cardinality(v_sel_customers) > c_max or cardinality(v_sel_orders) > c_max then
    raise exception 'too many records are selected at once (at most % customers and % orders). Narrow the selection and try again. Nothing was deleted.', c_max, c_max using errcode = '22023';
  end if;

  v_cust := array(select cu.id from public.customers cu where cu.id = any(v_sel_customers) order by cu.id);
  missing := (cardinality(v_sel_customers) - cardinality(v_cust)) + (cardinality(v_sel_orders) - (select count(*) from public.orders o where o.id = any(v_sel_orders))::integer);
  if missing > 0 then
    raise exception '% of the selected records no longer exist (someone may already have deleted them). Reload the page and select again. Nothing was deleted.', missing using errcode = 'P0002';
  end if;

  -- the orders that go: the ones ticked, and every order of a customer that goes
  v_orders := array(select o.id from public.orders o where o.id = any(v_sel_orders) or o.customer_id = any(v_cust) order by o.id);
  -- the profiles that STAY although one of their orders goes
  v_kept := array(select distinct o.customer_id from public.orders o where o.id = any(v_orders) and o.customer_id <> all(v_cust) order by o.customer_id);
  v_affected := array(select x from (select unnest(v_cust) as x union select unnest(v_kept)) s order by x);

  -- loyalty entries that go: ALL entries of a customer that goes; of a profile that stays, only the entries recorded against a deleted order (and the entries that reverse them)
  v_ledger := array(
    with recursive l(id) as (
      select e.id from public.loyalty_ledger e
       where e.customer_id = any(v_cust) or (e.order_id = any(v_orders) and e.customer_id = any(v_kept))
      union
      select r.id from public.loyalty_ledger r join l on r.reverses_entry_id = l.id where r.customer_id = any(v_affected))
    select id from l order by id);

  -- the refunds that go: those of every order that goes (an unallocated historical refund belongs to no order and no customer, so a selection never touches it)
  v_refunds := array(select rf.id from public.order_refunds rf where rf.order_id = any(v_orders) or rf.customer_id = any(v_cust) order by rf.id);

  -- the import customer groups that go with the customers that go (and the groups merged into them)
  v_groups := array(
    select g.id from private.historical_import_groups g
     where g.customer_id = any(v_cust) or g.existing_customer_id = any(v_cust)
        or g.merged_into in (select g2.id from private.historical_import_groups g2 where g2.customer_id = any(v_cust) or g2.existing_customer_id = any(v_cust))
     order by g.id);

  -- the sign-in accounts of the customers that go: deleted only when nothing else uses them (never a staff account, never the account in use, never one linked to a profile that stays)
  for u in
    select ca.user_id,
           (array_agg(au.email))[1] as email,
           array_agg(distinct cu.customer_code order by cu.customer_code) as codes,
           exists (select 1 from private.staff_members s where s.user_id = ca.user_id) as is_staff,
           (select count(*) from public.customer_accounts x where x.user_id = ca.user_id and x.customer_id <> all(v_cust)) as other_links,
           ca.user_id = (select auth.uid()) as is_self
    from public.customer_accounts ca
    join public.customers cu on cu.id = ca.customer_id
    left join auth.users au on au.id = ca.user_id
    where ca.customer_id = any(v_cust)
    group by ca.user_id
    order by ca.user_id
  loop
    if not u.is_staff and u.other_links = 0 and not u.is_self then
      v_users := v_users || u.user_id;
      accounts := accounts || jsonb_build_array(jsonb_build_object('user_id', u.user_id, 'email_masked', private.synthetic_mask_email(u.email), 'customer_code', array_to_string(u.codes, ', '),
        'action', 'delete', 'why', 'Sign-in account used only by the customer(s) being deleted: it is deleted with its sessions and sign-in identities.'));
    else
      accounts := accounts || jsonb_build_array(jsonb_build_object('user_id', u.user_id, 'email_masked', private.synthetic_mask_email(u.email), 'customer_code', array_to_string(u.codes, ', '),
        'action', 'keep',
        'why', case when u.is_staff then 'Staff account: it is NEVER deleted. Only its link to the customer is removed.'
                    when u.is_self then 'This is the account you are signed in with: it is never deleted. Only its link to the customer is removed.'
                    else 'This account is also linked to ' || u.other_links || ' other customer profile(s) that stay: it is kept. Only its link to the deleted customer is removed.' end));
    end if;
  end loop;

  -- the customers that go
  for c in select cu.* from public.customers cu where cu.id = any(v_cust) order by cu.created_at, cu.id loop
    reasons := '[]'::jsonb;
    n_own := (select count(*) from public.orders o where o.customer_id = c.id)::integer;
    if n_own > 0 then
      reasons := reasons || to_jsonb(n_own || ' order(s) of this customer are deleted with it.');
    end if;
    if exists (select 1 from private.historical_customers h where h.customer_id = c.id)
       or exists (select 1 from public.orders o where o.customer_id = c.id and o.origin = 'historical_import')
       or exists (select 1 from private.historical_import_groups g where g.customer_id = c.id or g.existing_customer_id = c.id) then
      reasons := reasons || to_jsonb('Part of a historical import: only this customer''s rows, orders and points leave the import. The rest of the import stays.'::text);
    end if;
    looks := private.synthetic_looks_synthetic(c.phone, c.email,
      array(select au.email from public.customer_accounts ca join auth.users au on au.id = ca.user_id where ca.customer_id = c.id));
    if not looks then any_unlooking := true; end if;
    people := people || jsonb_build_array(jsonb_build_object('id', c.id, 'code', c.customer_code, 'name', c.full_name, 'action', 'delete', 'looks_synthetic', looks, 'reasons', reasons,
      'orders', n_own, 'balance_points', coalesce((select sum(l.points) from public.loyalty_ledger l where l.customer_id = c.id), 0)));
  end loop;

  -- the profiles that stay: what changes for them (points) and what to know before confirming
  for c in select cu.* from public.customers cu where cu.id = any(v_kept) order by cu.created_at, cu.id loop
    n_own := (select count(*) from public.orders o where o.customer_id = c.id and o.id = any(v_orders))::integer;
    removed_points := coalesce((select sum(l.points) from public.loyalty_ledger l where l.customer_id = c.id and l.id = any(v_ledger)), 0);
    balance := coalesce((select sum(l.points) from public.loyalty_ledger l where l.customer_id = c.id), 0);
    reasons := jsonb_build_array('The profile stays: only ' || n_own || ' order(s) are removed from it. Its other orders, payments and details are not touched.');
    if balance - removed_points < 0 then
      blockers := blockers || jsonb_build_array(jsonb_build_object('code', 'kept_balance_negative', 'rows', 1,
        'message', 'Removing the loyalty entries of the selected order(s) would leave ' || c.customer_code || ' with a negative points balance (' || (balance - removed_points) || '). Nothing can be deleted.'));
    end if;
    if exists (select 1 from public.customer_accounts ca where ca.customer_id = c.id) then
      warnings := warnings || jsonb_build_array(jsonb_build_object('code', 'kept_profile_has_account', 'rows', 1,
        'message', c.customer_code || ' is linked to a sign-in account: the selected order(s) will no longer appear in that customer''s account.'));
    end if;
    if removed_points > 0 and exists (select 1 from public.loyalty_ledger l where l.customer_id = c.id and l.points < 0 and l.id <> all(v_ledger)) then
      warnings := warnings || jsonb_build_array(jsonb_build_object('code', 'points_spent_elsewhere', 'rows', 1,
        'message', c.customer_code || ' has spent or lost points on other records. The balance stays at or above zero after this deletion, but part of the removed points may already have been used.'));
    end if;
    looks := private.synthetic_looks_synthetic(c.phone, c.email,
      array(select au.email from public.customer_accounts ca join auth.users au on au.id = ca.user_id where ca.customer_id = c.id));
    if not looks then any_unlooking := true; end if;
    people := people || jsonb_build_array(jsonb_build_object('id', c.id, 'code', c.customer_code, 'name', c.full_name, 'action', 'keep', 'looks_synthetic', looks, 'reasons', reasons,
      'orders', n_own, 'balance_points', balance, 'award_points', removed_points));
  end loop;

  scope := private.synthetic_scope(v_cust, v_orders, v_users, null, v_ledger || v_refunds);
  blockers := blockers || (scope -> 'blockers');
  fin := private.synthetic_financials(v_orders, v_ledger || v_refunds);
  needs_ack := any_unlooking;

  n_orders := cardinality(v_orders);
  n_cust := cardinality(v_cust);
  subject := case
    when cardinality(v_sel_customers) = 1 and cardinality(v_sel_orders) = 0 then 'CUSTOMER ' || (select cu.customer_code from public.customers cu where cu.id = v_cust[1])
    when cardinality(v_sel_customers) = 0 and cardinality(v_sel_orders) = 1 then 'ORDER ' || (select o.order_ref from public.orders o where o.id = v_orders[1])
    when n_cust = 0 then n_orders || case when n_orders = 1 then ' ORDER' else ' ORDERS' end
    when n_orders = 0 then n_cust || case when n_cust = 1 then ' CUSTOMER' else ' CUSTOMERS' end
    else n_orders || case when n_orders = 1 then ' ORDER ' else ' ORDERS ' end || n_cust || case when n_cust = 1 then ' CUSTOMER' else ' CUSTOMERS' end end;
  phrase := 'DELETE ' || case when needs_ack then 'NON-SYNTHETIC ' else '' end || subject;

  -- what each historical import loses (and keeps): a removal never needs the whole import to go
  imports := coalesce((
    select jsonb_agg(jsonb_build_object(
             'batch_id', b.id, 'label', b.source_label, 'status', b.status,
             'orders_removed', (select count(*) from private.historical_orders h where h.batch_id = b.id and h.order_id = any(v_orders)),
             'orders_remaining', (select count(*) from private.historical_orders h where h.batch_id = b.id and h.order_id <> all(v_orders)),
             'customers_removed', (select count(*) from private.historical_customers hc where hc.batch_id = b.id and hc.customer_id = any(v_cust)),
             'customers_remaining', (select count(*) from private.historical_customers hc where hc.batch_id = b.id and hc.customer_id <> all(v_cust)),
             'rows_removed', (select count(*) from private.historical_import_rows r where r.batch_id = b.id and (r.order_id = any(v_orders) or r.group_id = any(v_groups) or r.refund_id = any(v_refunds))),
             'rows_remaining', (select count(*) from private.historical_import_rows r where r.batch_id = b.id and not (coalesce(r.order_id = any(v_orders), false) or coalesce(r.group_id = any(v_groups), false) or coalesce(r.refund_id = any(v_refunds), false))),
             'refunds_removed', (select count(*) from private.refund_import_provenance p where p.batch_id = b.id and p.refund_id = any(v_refunds)),
             'refunds_remaining', (select count(*) from private.refund_import_provenance p where p.batch_id = b.id and p.refund_id <> all(v_refunds)),
             'groups_removed', (select count(*) from private.historical_import_groups g where g.batch_id = b.id and g.id = any(v_groups))) order by b.created_at, b.id)
    from private.historical_import_batches b
    where b.id in (
      select h.batch_id from private.historical_orders h where h.order_id = any(v_orders)
      union select hc.batch_id from private.historical_customers hc where hc.customer_id = any(v_cust)
      union select r.batch_id from private.historical_import_rows r where r.order_id = any(v_orders) or r.group_id = any(v_groups) or r.refund_id = any(v_refunds)
      union select g.batch_id from private.historical_import_groups g where g.id = any(v_groups))), '[]'::jsonb);

  ids := jsonb_build_object('customers', to_jsonb(v_cust), 'affected', to_jsonb(v_affected), 'orders', to_jsonb(v_orders), 'users', to_jsonb(v_users),
                            'ledger', to_jsonb(v_ledger), 'awards', '[]'::jsonb, 'refunds', to_jsonb(v_refunds));
  fp := md5(jsonb_build_object('v', 1, 'kind', 'selection', 'ids', ids, 'tables', scope -> 'tables', 'needs_ack', needs_ack, 'people', people, 'accounts', accounts,
                               'imports', imports, 'warnings', warnings)::text);

  audit_ids := array(select x::text from unnest(v_affected) x) || array(select x::text from unnest(v_orders) x)
               || array(select p.id::text from public.payments p where p.order_id = any(v_orders));
  return jsonb_build_object(
    'kind', 'selection',
    'target', jsonb_build_object('customers_selected', cardinality(v_sel_customers), 'orders_selected', cardinality(v_sel_orders), 'orders_total', n_orders, 'customers_total', n_cust),
    'ids', ids,
    'customers', people,
    'customers_deleted', n_cust,
    'customers_kept', cardinality(v_kept),
    'accounts', accounts,
    'orders_total', n_orders,
    'orders', coalesce((select jsonb_agg(jsonb_build_object('order_ref', o.order_ref, 'status', o.status, 'origin', o.origin, 'customer_code', cu.customer_code, 'customer_name', cu.full_name,
                          'completed_at', o.completed_at, 'total_minor', o.total_minor, 'net_payable_minor', o.net_payable_minor, 'paid_minor', o.amount_paid_minor,
                          'items', (select count(*) from public.order_items i where i.order_id = o.id),
                          'payments', (select count(*) from public.payments p where p.order_id = o.id),
                          'with_customer', o.customer_id = any(v_cust)) order by o.created_at, o.id)
                        from (select * from public.orders where id = any(v_orders) order by created_at, id limit 100) o join public.customers cu on cu.id = o.customer_id), '[]'::jsonb),
    'imports', imports,
    'audit_imports', coalesce((select jsonb_agg(e - 'label') from jsonb_array_elements(imports) e), '[]'::jsonb),
    'financials', fin,
    'refunds', private.synthetic_refund_summary(v_refunds),
    'loyalty', jsonb_build_object('entries', cardinality(v_ledger), 'points_net', (fin ->> 'loyalty_points_net')::bigint,
                                  'points_awarded', (fin ->> 'loyalty_points_awarded')::bigint, 'points_deducted', (fin ->> 'loyalty_points_deducted')::bigint),
    'scope', scope,
    'audit', jsonb_build_object(
      'entries_kept', (select count(*) from private.audit_log a where a.entity_id = any(audit_ids)),
      'entries_with_typed_text', (select count(*) from private.audit_log a where a.entity_id = any(audit_ids) and (a.details ? 'reason' or a.details ? 'file_name'))),
    'blockers', blockers,
    'warnings', warnings,
    'needs_ack', needs_ack,
    'confirm_phrase', phrase,
    'fingerprint', fp,
    'can_execute', jsonb_array_length(blockers) = 0);
end;
$$;
revoke all on function private.synthetic_plan_selection(uuid[], uuid[]) from public;

-- ---------------------------------------------------------------------------------------------------------------
-- 9. The execution. ONE transaction (the caller's), all of it or none of it.
-- ---------------------------------------------------------------------------------------------------------------
create or replace function private.synthetic_run(p_kind text, p_target uuid, p_customers uuid[], p_orders uuid[], p_fingerprint text, p_confirm text, p_ack boolean)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  plan jsonb;
  v_customers uuid[];
  v_affected uuid[];
  v_orders uuid[];
  v_users uuid[];
  v_ledger uuid[];
  v_awards uuid[];
  v_refunds uuid[];
  v_batch uuid;
  tbl_list text;
  reg record;
  trg record;
  n bigint;
  expected bigint;
  disabled jsonb := '[]'::jsonb;
  deleted jsonb := '[]'::jsonb;
  trig_before text;
  trig_after text;
  orphans_before jsonb;
  orphans_after jsonb;
  unrelated_before jsonb;
  unrelated_after jsonb;
  totals_before jsonb;
  totals_after jsonb;
  removed jsonb;
  scope_after jsonb;
  all_orders uuid[];
  all_ledger uuid[];
  balances_before jsonb;
  balances_after jsonb;
  remainder_before jsonb;
  remainder_after jsonb;
  kept_rows_before text;
  kept_rows_after text;
  extra jsonb;
  kept jsonb := '[]'::jsonb;
  k text;
  fk text;
  p record;
  bad text;
  reporting jsonb := '{}'::jsonb;
  summary jsonb;
begin
  perform private.synthetic_cleanup_guard();
  if p_kind not in ('customer', 'batch', 'selection') then
    raise exception 'unknown cleanup kind' using errcode = '22023';
  end if;
  -- ONE cleanup at a time, in the whole database: a second one does not wait, it is told.
  if not pg_try_advisory_xact_lock(hashtextextended('m1.synthetic_cleanup', 0)) then
    raise exception 'another cleanup is running right now. Nothing was deleted.' using errcode = '55000';
  end if;
  perform set_config('lock_timeout', '5s', true);
  select string_agg(distinct r.tbl, ', ' order by r.tbl) into tbl_list from private.synthetic_registry() r;
  begin
    execute 'lock table ' || tbl_list || ' in share row exclusive mode';
  exception when lock_not_available then
    raise exception 'the database is busy with other changes. Nothing was deleted; try again in a moment.' using errcode = '55000';
  end;

  -- the impact, recomputed UNDER the lock: nobody can change these tables until this transaction ends
  plan := case p_kind when 'customer' then private.synthetic_plan_customer(p_target) when 'batch' then private.synthetic_plan_batch(p_target)
                      else private.synthetic_plan_selection(p_customers, p_orders) end;
  if jsonb_array_length(plan -> 'blockers') > 0 then
    raise exception 'this cleanup is blocked: %', (select string_agg(distinct e ->> 'message', ' | ') from jsonb_array_elements(plan -> 'blockers') e) using errcode = '55000';
  end if;
  if p_fingerprint is distinct from (plan ->> 'fingerprint') then
    raise exception 'the impact has changed since the preview (or the preview is not current). Nothing was deleted; run the preview again.' using errcode = '55000';
  end if;
  if (plan ->> 'needs_ack')::boolean and coalesce(p_ack, false) is not true then
    raise exception 'this record does not look like synthetic data: the extra acknowledgement is required' using errcode = '22023';
  end if;
  if btrim(coalesce(p_confirm, '')) is distinct from (plan ->> 'confirm_phrase') then
    raise exception 'the confirmation does not match: type exactly  %', plan ->> 'confirm_phrase' using errcode = '22023';
  end if;

  v_customers := private.synthetic_uuids(plan, '{ids,customers}');
  v_affected  := private.synthetic_uuids(plan, '{ids,affected}');
  v_orders    := private.synthetic_uuids(plan, '{ids,orders}');
  v_users     := private.synthetic_uuids(plan, '{ids,users}');
  v_ledger    := private.synthetic_uuids(plan, '{ids,ledger}');
  v_awards    := private.synthetic_uuids(plan, '{ids,awards}');
  v_refunds   := private.synthetic_uuids(plan, '{ids,refunds}');
  v_batch     := nullif(plan #>> '{ids,batch}', '')::uuid;
  -- the ids that go as "$5": the loyalty entries and the refunds (see the registry)
  v_ledger    := v_ledger || v_refunds;

  -- before: everything that must still be true afterwards
  trig_before := private.synthetic_trigger_state();
  orphans_before := private.synthetic_orphan_counts();
  unrelated_before := private.synthetic_unrelated_digest(v_affected, v_orders, v_users);
  -- and every row of every listed table that is NOT being deleted (the part of an import that stays, the other orders of a profile that stays, ...)
  remainder_before := private.synthetic_remainder_digest(v_customers, v_orders, v_users, v_batch, v_ledger);
  select coalesce(md5(string_agg(md5(to_jsonb(cu)::text), ',' order by cu.id)), '') into kept_rows_before
    from public.customers cu where cu.id = any(v_affected) and cu.id <> all(v_customers);
  all_orders := array(select o.id from public.orders o);
  all_ledger := array(select l.id from public.loyalty_ledger l) || array(select rf.id from public.order_refunds rf);
  totals_before := private.synthetic_financials(all_orders, all_ledger);
  removed := private.synthetic_financials(v_orders, v_ledger);
  select coalesce(jsonb_object_agg(x.id::text, x.bal), '{}'::jsonb) into balances_before
    from (select cu.id, coalesce((select sum(l.points) from public.loyalty_ledger l where l.customer_id = cu.id), 0) as bal
          from public.customers cu where cu.id = any(v_affected) and cu.id <> all(v_customers)) x;

  -- switch off ONLY the reviewed delete guards on the listed tables (each one by name); the foreign keys stay enforced
  for trg in
    select t.tgrelid::regclass::text as tbl, t.tgname::text as name, t.tgenabled::text as state
    from pg_trigger t join pg_proc pr on pr.oid = t.tgfoid
    where not t.tgisinternal and (t.tgtype & 8) <> 0 and t.tgenabled <> 'D'
      and t.tgrelid::regclass::text in (select r.tbl from private.synthetic_registry() r)
      and pr.oid::regprocedure::text = any (private.synthetic_allowed_guards())
    order by 1, 2
  loop
    execute format('alter table %s disable trigger %I', trg.tbl, trg.name);
    disabled := disabled || jsonb_build_array(jsonb_build_object('t', trg.tbl, 'n', trg.name, 's', trg.state));
  end loop;

  -- delete, children before parents; every step must remove exactly what the preview promised
  for reg in select * from private.synthetic_registry() order by step loop
    execute format('delete from %s t where %s', reg.tbl, reg.pred) using v_customers, v_orders, v_users, v_batch, v_ledger;
    get diagnostics n = row_count;
    expected := (select (e ->> 'rows')::bigint from jsonb_array_elements(plan -> 'scope' -> 'tables') e where (e ->> 'step')::integer = reg.step);
    if n is distinct from expected then
      raise exception 'deleted % row(s) from % but the preview promised %. Everything was rolled back.', n, reg.tbl, expected using errcode = '55000';
    end if;
    if n > 0 then
      deleted := deleted || jsonb_build_array(jsonb_build_object('table', reg.tbl, 'label', reg.label, 'rows', n));
    end if;
  end loop;

  -- put every guard back, exactly as it was, and prove it
  for trg in select e ->> 't' as tbl, e ->> 'n' as name, e ->> 's' as state from jsonb_array_elements(disabled) e loop
    if trg.state not in ('O', 'R', 'A') then
      raise exception 'cannot restore trigger % on %', trg.name, trg.tbl using errcode = '55000';
    end if;
    execute format('alter table %s %s trigger %I', trg.tbl, case trg.state when 'O' then 'enable' when 'R' then 'enable replica' else 'enable always' end, trg.name);
  end loop;
  trig_after := private.synthetic_trigger_state();
  if trig_after is distinct from trig_before then
    raise exception 'a guard trigger was not restored. Everything was rolled back.' using errcode = '55000';
  end if;

  -- the sign-in accounts, with the database's own cascades (identities, sessions, tokens)
  if cardinality(v_users) > 0 then
    delete from auth.users where id = any(v_users);
    get diagnostics n = row_count;
    if n <> cardinality(v_users) then
      raise exception 'deleted % sign-in account(s) but % were planned. Everything was rolled back.', n, cardinality(v_users) using errcode = '55000';
    end if;
  end if;

  -- ---- verification: failing any of it raises, which rolls everything back ----
  scope_after := private.synthetic_scope(v_customers, v_orders, v_users, v_batch, v_ledger);
  if exists (select 1 from jsonb_array_elements(scope_after -> 'tables') e where (e ->> 'rows')::bigint <> 0) then
    raise exception 'some selected rows are still there. Everything was rolled back.' using errcode = '55000';
  end if;
  orphans_after := private.synthetic_orphan_counts();
  for fk in select jsonb_object_keys(orphans_after -> 'by_foreign_key') loop
    if coalesce((orphans_after -> 'by_foreign_key' ->> fk)::bigint, 0) > coalesce((orphans_before -> 'by_foreign_key' ->> fk)::bigint, 0) then
      raise exception 'the cleanup would leave orphaned rows (%). Everything was rolled back.', fk using errcode = '55000';
    end if;
  end loop;
  unrelated_after := private.synthetic_unrelated_digest(v_affected, v_orders, v_users);
  if unrelated_after is distinct from unrelated_before then
    select string_agg(x.key, ', ') into bad from jsonb_each_text(unrelated_before) x where unrelated_after ->> x.key is distinct from x.value;
    raise exception 'an unrelated record changed (%). Everything was rolled back.', bad using errcode = '55000';
  end if;
  remainder_after := private.synthetic_remainder_digest(v_customers, v_orders, v_users, v_batch, v_ledger);
  if remainder_after is distinct from remainder_before then
    select string_agg(x.key, ', ') into bad from jsonb_each_text(remainder_before) x where remainder_after ->> x.key is distinct from x.value;
    raise exception 'an unrelated record changed (%). Everything was rolled back.', bad using errcode = '55000';
  end if;
  -- a profile that stays is the same profile: its own row is untouched (only its points balance moves, by exactly the removed entries, checked next)
  select coalesce(md5(string_agg(md5(to_jsonb(cu)::text), ',' order by cu.id)), '') into kept_rows_after
    from public.customers cu where cu.id = any(v_affected) and cu.id <> all(v_customers);
  if kept_rows_after is distinct from kept_rows_before then
    raise exception 'a customer profile that stays was changed. Everything was rolled back.' using errcode = '55000';
  end if;
  -- profiles that stay: balance after = balance before - the awards that were removed (exactly)
  select coalesce(jsonb_object_agg(x.id::text, x.bal), '{}'::jsonb) into balances_after
    from (select cu.id, coalesce((select sum(l.points) from public.loyalty_ledger l where l.customer_id = cu.id), 0) as bal
          from public.customers cu where cu.id = any(v_affected) and cu.id <> all(v_customers)) x;
  for p in select e ->> 'id' as id, e ->> 'code' as code, (e ->> 'award_points')::bigint as awards from jsonb_array_elements(plan -> 'customers') e where e ->> 'action' = 'keep' loop
    if (balances_before ->> p.id)::bigint - p.awards is distinct from (balances_after ->> p.id)::bigint then
      raise exception 'the balance of a profile that stays changed by more than its removed awards. Everything was rolled back.' using errcode = '55000';
    end if;
    kept := kept || jsonb_build_array(jsonb_build_object('code', p.code, 'balance_before', (balances_before ->> p.id)::bigint, 'awards_removed', p.awards,
                                                          'balance_after', (balances_after ->> p.id)::bigint));
  end loop;
  -- reporting: everything after = everything before - what was removed
  totals_after := private.synthetic_financials(array(select o.id from public.orders o), array(select l.id from public.loyalty_ledger l) || array(select rf.id from public.order_refunds rf));
  for k in select jsonb_object_keys(totals_before) loop
    if (totals_before ->> k)::bigint - (removed ->> k)::bigint is distinct from (totals_after ->> k)::bigint then
      raise exception 'the reporting total % does not add up (before %, removed %, after %). Everything was rolled back.', k, totals_before ->> k, removed ->> k, totals_after ->> k using errcode = '55000';
    end if;
  end loop;
  reporting := jsonb_build_object('before', totals_before, 'removed', removed, 'after', totals_after);

  extra := case when p_kind = 'selection'
                then jsonb_build_object('customers_selected', plan #> '{target,customers_selected}', 'orders_selected', plan #> '{target,orders_selected}', 'imports', plan -> 'audit_imports')
                else '{}'::jsonb end;
  summary := jsonb_build_object('kind', p_kind, 'fingerprint', plan ->> 'fingerprint', 'rows_deleted', (select coalesce(sum((e ->> 'rows')::bigint), 0) from jsonb_array_elements(deleted) e),
                                'tables', jsonb_array_length(deleted), 'orders', cardinality(v_orders), 'customers_deleted', cardinality(v_customers),
                                'customers_kept', cardinality(v_affected) - cardinality(v_customers), 'accounts_deleted', cardinality(v_users),
                                'revenue_minor', removed ->> 'recognised_revenue_minor', 'cost_minor', removed ->> 'direct_cost_minor', 'profit_minor', removed ->> 'profit_minor',
                                'refunds', cardinality(v_refunds), 'refunds_minor', removed ->> 'refunds_confirmed_minor', 'net_revenue_minor', removed ->> 'net_revenue_minor',
                                'points_removed', removed ->> 'loyalty_points_net');
  -- the audit evidence: identifiers and counts only. No name, phone number or address of anyone.
  perform private.audit('synthetic_cleanup.' || p_kind || '_deleted', case p_kind when 'customer' then 'customer' when 'batch' then 'import_batch' else 'selection' end,
                        coalesce(p_target::text, left(plan ->> 'fingerprint', 32)), summary || extra);

  return jsonb_build_object('ok', true, 'kind', p_kind, 'summary', summary || extra, 'deleted', deleted,
    'verification', jsonb_build_object('rows_match_preview', true, 'selected_rows_remaining', 0, 'new_orphans', 0, 'guards_restored', true,
                                       'unrelated_unchanged', true, 'unrelated_tables_checked', (select jsonb_agg(x order by x) from jsonb_object_keys(unrelated_after) x),
                                       'remainder_tables_checked', (select count(*) from jsonb_object_keys(remainder_after)), 'kept_profile_rows_unchanged', true,
                                       'kept_profiles', kept, 'reporting', reporting));
end;
$$;
revoke all on function private.synthetic_run(text, uuid, uuid[], uuid[], text, text, boolean) from public;

-- The original executor, now a thin wrapper: one customer or one whole import batch, exactly as before (the same plan, the same checks, the same answer).
create or replace function private.synthetic_execute(p_kind text, p_target uuid, p_fingerprint text, p_confirm text, p_ack boolean)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
begin
  perform private.synthetic_cleanup_guard();
  if p_kind not in ('customer', 'batch') then
    raise exception 'unknown cleanup kind' using errcode = '22023';
  end if;
  return private.synthetic_run(p_kind, p_target, '{}'::uuid[], '{}'::uuid[], p_fingerprint, p_confirm, p_ack);
end;
$$;
revoke all on function private.synthetic_execute(text, uuid, text, text, boolean) from public;

-- ---------------------------------------------------------------------------------------------------------------
-- 10. The staff-facing functions (schema admin). Previews are STABLE: PostgreSQL itself refuses any write inside them.
-- ---------------------------------------------------------------------------------------------------------------
create or replace function admin.synthetic_cleanup_status()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  perform private.require_permission('synthetic.cleanup');
  return jsonb_build_object('installed', true, 'enabled', coalesce((select e.enabled from private.synthetic_environment e where e.singleton and e.kind = 'synthetic_dev'), false),
                            'selection', true);
end;
$$;

create or replace function admin.synthetic_customer_preview(p_customer_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  perform private.synthetic_cleanup_guard();
  return private.synthetic_plan_customer(p_customer_id) - 'ids';
end;
$$;

create or replace function admin.synthetic_batch_preview(p_batch_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  perform private.synthetic_cleanup_guard();
  return private.synthetic_plan_batch(p_batch_id) - 'ids';
end;
$$;

create or replace function admin.synthetic_customer_delete(p_customer_id uuid, p_fingerprint text, p_confirm text, p_ack_non_synthetic boolean default false)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
begin
  return private.synthetic_execute('customer', p_customer_id, p_fingerprint, p_confirm, p_ack_non_synthetic);
end;
$$;

create or replace function admin.synthetic_batch_delete(p_batch_id uuid, p_fingerprint text, p_confirm text, p_ack_non_synthetic boolean default false)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
begin
  return private.synthetic_execute('batch', p_batch_id, p_fingerprint, p_confirm, p_ack_non_synthetic);
end;
$$;

-- The Customers and Orders pages: a preview and a deletion of a SELECTION (any mix of customers and orders, at most 500 of each).
create or replace function admin.synthetic_selection_preview(p_customer_ids uuid[], p_order_ids uuid[])
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  perform private.synthetic_cleanup_guard();
  return private.synthetic_plan_selection(p_customer_ids, p_order_ids) - 'ids';
end;
$$;

create or replace function admin.synthetic_selection_delete(p_customer_ids uuid[], p_order_ids uuid[], p_fingerprint text, p_confirm text, p_ack_non_synthetic boolean default false)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
begin
  return private.synthetic_run('selection', null, p_customer_ids, p_order_ids, p_fingerprint, p_confirm, p_ack_non_synthetic);
end;
$$;

do $grants$
declare
  f text;
begin
  foreach f in array array[
    'admin.synthetic_cleanup_status()', 'admin.synthetic_customer_preview(uuid)', 'admin.synthetic_batch_preview(uuid)',
    'admin.synthetic_customer_delete(uuid, text, text, boolean)', 'admin.synthetic_batch_delete(uuid, text, text, boolean)',
    'admin.synthetic_selection_preview(uuid[], uuid[])', 'admin.synthetic_selection_delete(uuid[], uuid[], text, text, boolean)'] loop
    execute format('revoke all on function %s from public, anon, service_role', f);
    execute format('grant execute on function %s to authenticated, m1_staff_gateway', f);
  end loop;
end
$grants$;

-- ---------------------------------------------------------------------------------------------------------------
-- 11. Self-checks. A mistake here fails the installation (one transaction), so nothing is left half-installed.
-- ---------------------------------------------------------------------------------------------------------------
do $check$
declare
  scope jsonb;
  f text;
begin
  if exists (select 1 from private.synthetic_environment where enabled) then
    raise exception 'the cleanup must be installed disabled';
  end if;
  -- every table that refers to a listed table is listed, and every delete trigger on a listed table is a reviewed one
  scope := private.synthetic_scope('{}', '{}', '{}', null, '{}');
  if jsonb_array_length(scope -> 'blockers') > 0 then
    raise exception 'the installed database has dependencies the cleanup does not cover: %', scope -> 'blockers';
  end if;
  -- the capability the executor needs: switch a guard off and on again, inside this very transaction
  perform 1 from pg_trigger t where t.tgrelid = 'public.payments'::regclass and t.tgname = 'payments_append_only';
  if found then
    alter table public.payments disable trigger payments_append_only;
    alter table public.payments enable trigger payments_append_only;
  end if;
  foreach f in array array[
    'admin.synthetic_cleanup_status()', 'admin.synthetic_customer_preview(uuid)', 'admin.synthetic_batch_preview(uuid)',
    'admin.synthetic_customer_delete(uuid, text, text, boolean)', 'admin.synthetic_batch_delete(uuid, text, text, boolean)',
    'admin.synthetic_selection_preview(uuid[], uuid[])', 'admin.synthetic_selection_delete(uuid[], uuid[], text, text, boolean)'] loop
    if has_function_privilege('anon', f, 'execute') or has_function_privilege('service_role', f, 'execute') or not has_function_privilege('m1_staff_gateway', f, 'execute') then
      raise exception '% has the wrong privileges', f;
    end if;
    if not (select prosecdef from pg_proc where oid = f::regprocedure) then
      raise exception '% must be security definer', f;
    end if;
  end loop;
  foreach f in array array['admin.synthetic_cleanup_status()', 'admin.synthetic_customer_preview(uuid)', 'admin.synthetic_batch_preview(uuid)', 'admin.synthetic_selection_preview(uuid[], uuid[])'] loop
    if (select provolatile from pg_proc where oid = f::regprocedure) <> 's' then
      raise exception '% must be STABLE (a preview can never write)', f;
    end if;
  end loop;
  if exists (select 1 from private.security_audit()) then
    raise exception 'security audit failed after installing the cleanup: %', (select string_agg(check_name || ' ' || detail, '; ') from private.security_audit());
  end if;
end
$check$;
