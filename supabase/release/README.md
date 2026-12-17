# PLAT-0004 release runbook (database)

These files are **operator scripts**. They are deliberately **not** in `supabase/migrations/`: nothing applies them automatically,
and a static test forbids `DROP` in a migration. Read `docs/project-memory/architecture/IDEMPOTENCY.md` for the design and the
exact idempotency semantics.

## The sequence (three steps, in this order)

| Step | What | How | Reversible by |
| --- | --- | --- | --- |
| 1. **Expand** | Apply migrations `20261121120000` (transition order: permission first) and `20261121120100` (idempotency, **additive only**). The deployed PLAT-0003 website keeps working: its three write functions are byte-identical afterwards. | the normal migration path (one migration at a time) | nothing needs to be undone: the old website works with or without the new objects; `idempotency_expand_rollback.sql` exists for the unusual case |
| 2. **Deploy** | Deploy the PLAT-0004 website. During the overlap the old and the new website may both be running; both can write. | the normal Vercel deployment | redeploy the previous deployment |
| 3. **Contract** | Apply `idempotency_contract.sql`. The three old write functions become one-line delegations that the gateway **refuses**, so nothing can bypass the idempotency key. | an operator, **only after** every deployment of the old website (Production **and** every Preview that shares the database) is gone | `idempotency_contract_rollback.sql` |

Steps 1 and 2 can ship together. **Step 3 is optional for safety of the data** (the new website always sends a key and the
expected paid amount) and **required to close the old, key-less path** (a stale old deployment could otherwise still write
without protection). Do it when the old website can no longer be reached.

## The guard on the contract step

`idempotency_contract.sql` **refuses to run** unless the same database session first states what it is about to do:

```sql
set m1.confirm_contract = 'old-website-retired';
```

Without it the script stops with `REFUSED: the contract step would break the PLAT-0003 website. NOTHING WAS CHANGED.` (SQLSTATE
`M1C01`) and a hint naming the exact statement. It also refuses (`M1C02`) when the expand migration is missing. The whole script is
**one statement**, so it is atomic however it is sent. Running it twice is harmless.

```bash
# psql: one session, the confirmation first, then the script (the connection string comes from your own environment)
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -c "set m1.confirm_contract = 'old-website-retired';" -f supabase/release/idempotency_contract.sql
```

In a SQL editor or any tool that runs one multi-statement string, paste the `set` line above the script in the same run.

## Undo scripts (all restore the deployed definitions byte for byte, none deletes data)

| Script | Restores | Refuses when |
| --- | --- | --- |
| `idempotency_contract_rollback.sql` | the three PLAT-0003 write functions exactly as deployed (the old website works again) | never; safe to repeat |
| `idempotency_expand_rollback.sql` | removes the four keyed/evidence functions and the claim helper. **Keeps** `private.idempotency_keys` and its rows (they stop a key from ever being accepted twice; re-running the expand migration reuses them) | `M1C03`: you have not stated `set m1.confirm_expand_rollback = 'new-website-retired';` (the new website calls these functions); `M1C04`: the contract is still applied (run the contract rollback first) |
| `transition_order_rollback.sql` | `admin.transition_order` as deployed in PLAT-0003 (this reintroduces the "order checked before permission" defect that migration `20261121120000` fixes) | never |
| `pricing_rewards_rollback.sql` | the eight functions of migration `20261123120100` exactly as deployed, takes away the right to run the two new staff functions, and puts the two policies of migration `20261123120200` back as new versions (an owner's later edit is left alone) | ANY pricing history exists (an order with a discount, loyalty credit or redeemed points; a discount record; a redemption or restore entry, cancelled ones included): `M1P01`, permanently. Safe ONLY before the first pricing transaction; afterwards there is no database undo (redeploy the previous website, or a forward fix). `M1P02`: the confirmation `set m1.confirm_pricing_rollback = 'new-website-retired';` is missing. It locks orders, points ledger and discount table for up to 10 s while it checks |
| `pricing_legacy_orders_contract.sql` | CONTRACT step (not an undo): takes away the right to run the two EARLIER `admin.create_order` signatures (6 and 7 arguments), which still accept a staff-made discount line, so every new order goes through the 11-argument function. Deletes nothing | `M1P03`: you have not stated `set m1.confirm_legacy_order_contract = 'old-website-retired';` (the website deployed before the pricing release creates orders through those signatures). `M1P04`: the 11-argument function is missing or not callable by the gateway. Undo: the two `grant execute` lines in the script's header |

The normal recovery for a bad website release is **not** a database undo: redeploy the previous website. Because the expand step
only adds, the previous website works against the expanded database.

## If a migration fails

* Applied as **one query** (the Supabase migration API, `psql -c`, the CLI): the failure rolls everything back. Nothing is half-applied. Fix the cause and apply it again.
* Applied **statement by statement** (`psql -f` without a wrapping transaction): the statements before the failure stay applied. The expand migration is **rerunnable** (`create ... if not exists`, `create or replace`, idempotent grants): fix the cause and run the whole file again; the result is identical to a clean run (a test proves this by interrupting it midway).
* The expand migration ends with self-checks (table shape, privileges, `private.security_audit()`, `private.gateway_audit()`). If one fails the migration fails and rolls back; the message names the problem.

## Before step 1 (read-only)

```sql
-- The expand migration reuses version 20261121120100, which an EARLIER draft of this release also used (with different content, as
-- 20261121120100_idempotency_keys.sql). If any database already recorded that version, the migration tool would skip the new file.
-- Expect NO row here. (The hosted development database was checked read-only on 2026-11-22: it holds only m01 to m15.)
select version, name from supabase_migrations.schema_migrations where version >= '20261121' order by version;
-- Expect the three PLAT-0003 write functions to NOT call the claim helper:
select p.oid::regprocedure from pg_proc p where p.pronamespace = 'admin'::regnamespace
 and p.proname in ('record_payment','create_order','adjust_loyalty') and p.prosrc like '%idempotency_claim%';   -- expect 0 rows
```

## Checks after each step (read-only)

```sql
-- after expand: both generations of the write functions exist
select p.oid::regprocedure from pg_proc p where p.pronamespace = 'admin'::regnamespace
 and p.proname in ('record_payment','create_order','adjust_loyalty','similar_orders') order by 1;
select count(*) from private.security_audit();   -- expect 0
select count(*) from private.gateway_audit();    -- expect 0

-- before contract: nothing written since the new website went out should lack a key (a non-zero number means a key-less writer, such as the old
-- website, is still active). Replace the timestamp with the moment the NEW website became live (not "7 days": that would count legitimate old writes).
select count(*) from public.payments p
 where p.entry_type = 'payment' and p.created_at > timestamptz '2026-12-01 00:00:00+03'   -- <- the deployment time
   and not exists (select 1 from private.idempotency_keys k where k.result_id = p.id);
```

(The last query is a hint, not a proof: an owner at a SQL prompt also writes without a key. **An old Vercel Preview deployment that shares this database never disappears on its own.** Before contract, open the project's deployments in Vercel and confirm that no deployment of the old website (Production or Preview, including any with an alias or a stored link) can still reach the admin area; disabling or deleting it is the operational step that makes the confirmation true.)

## What the tests prove

`npm run release:db:test` rehearses this whole sequence on a disposable PostgreSQL server built from the migrations that are
already deployed: old and new websites coexist after expand, the contract refuses without the confirmation, every undo script
restores the deployed definitions byte for byte, a failed migration changes nothing, a half-applied one is repaired by running it
again. Nothing hosted is touched by the tests or by these files until an operator runs them.

---

# Order workflow v2 release (separate from the idempotency release above)

The owner-defined order workflow is **a second, independent expand step**. Read `docs/project-memory/architecture/ORDER_WORKFLOW.md` first (section 7 is the full sequence).
**Nothing here has been applied to any hosted database.**

**Order matters because PLAT-0004 auto-deploys on every push.** Apply the database (steps 2 and 3) **before** pushing; the earlier website keeps working on the expanded database.

| Step | What | Gate |
| --- | --- | --- |
| 1 | Read-only pre-flight (migration list, the fingerprints in ORDER_WORKFLOW.md section 9, no `workflow_version` column, O-2611-00001 as recorded) | owner authorization A |
| 2 | Apply `20261122120000_order_workflow_v2_schema.sql` (atomic; additive; the release switch ships as 1) | A |
| 3 | Apply `20261122120100_order_workflow_v2_functions.sql` (atomic; five functions replaced with the same signatures, four added) | A |
| 4 | Read-only post-flight (checks below), then look at the earlier Preview | A |
| 5 | Push the reviewed commit **once**; CI runs and Vercel builds the new Preview; verify both | owner authorization B |
| 6 | Adopt O-2611-00001 (owner, one order) | owner authorization C |
| 7 | Acceptance testing by adopting synthetic orders (the switch is still 1), then switch to 2: `select admin.set_policy('orders.workflow', '{"default_version": 2}', 'confirmed_by_owner', '<reason>');` | owner authorization D for the switch |

`order_workflow_v2_rollback.sql` is guarded exactly like the contract step: it refuses (`M1W02`) unless the session first runs
`set m1.confirm_workflow_rollback = 'new-website-retired';`, and refuses (`M1W01`) while any order is on the new workflow, because the earlier
functions cannot move or show such an order. It restores the five earlier function definitions byte for byte and sets the switch back to 1; it deletes nothing.
(With only step 2 applied the earlier website already works: the differential test checks that state too.)

Read-only checks after step 3 (expect the stated results):

```sql
select count(*) from private.security_audit();                                           -- 0
select count(*) from private.gateway_audit();                                            -- 0
select count(*) from public.orders where workflow_version <> 1;                          -- 0 (nothing moved)
select value from private.business_policies where key = 'orders.workflow';               -- {"default_version": 1}
select count(*) from public.order_workflow_stages;                                       -- 22
select count(*) from public.order_statuses;                                              -- 17
select order_ref, status, total_minor, deposit_required_minor, amount_paid_minor from public.orders where order_ref = 'O-2611-00001';
                                                                                         -- in_transit, 435055, 108764, 435055 (unchanged)
select count(*) from public.payments where order_id = (select id from public.orders where order_ref = 'O-2611-00001');   -- 2
select count(*) from public.order_tracking_events where order_id = (select id from public.orders where order_ref = 'O-2611-00001');  -- 4
select count(*) from private.order_status_history where order_id = (select id from public.orders where order_ref = 'O-2611-00001');  -- 5
```

Before step 2, the earlier functions must have exactly these fingerprints (`md5(pg_get_functiondef(oid))`, identical on the hosted development database and on a local build of the
migrations up to the idempotency expand): `transition_order` ce5fd8fbaf9c0b0b97ef496b06fdc146, `publish_tracking_event` 43d3ef4b5bc019b15adc26261a9af7f4, `get_order` 6e27cf9b3a4bc4eae8e98410e34378d7,
`list_orders` 01f5bbc4da54cdaad0b314dcbf34c604, `dashboard_summary` a3f45d9ef90cdc16a608c609b3675e1e (the rollback script restores exactly these five).

## Pricing and rewards (PLAT-0005): three migrations, applied in order

`20261123120000` (schema) and `20261123120100` (functions) are additive and safe for the website that is live today; `20261123120200` is DATA ONLY and is the moment the five deposit tiers and the net-payable earning rule start for NEW orders, so it is the last step and can be held back. It stops (changing nothing) if either policy was edited since. The staged sequence and the rollback are in `docs/project-memory/architecture/PRICING_AND_REWARDS.md` section 7. Nothing of this release has been applied to a hosted database.

## Order costs, completion dates and financial reporting (PLAT-0006): two migrations, applied in order

`20261124120000` (schema) and `20261124120100` (functions) are additive, rerunnable and safe for every website that is live today: neither changes an existing order, payment,
loyalty entry, deposit, status or function (the 11-argument `admin.create_order` is untouched; a 12-argument form is added), and no earlier website calls a new function.
The differential test `compat.finance.deployed-statements.db.test.mjs` replays the statements of the website deployed from commit 4916867 before, between and after the two migrations and
requires identical transcripts and reads. There is **no destructive undo script, on purpose**: the new tables hold the owner's cost records and their immutable history. To withdraw the screens, deploy the
previous website. The design, definitions and edge cases are in `docs/project-memory/architecture/FINANCIAL_REPORTING.md`; the owner's acceptance steps are in `FINANCIAL_OWNER_ACCEPTANCE_CHECKLIST.md`.

| Step | Action | Needs |
| --- | --- | --- |
| 1 | Apply `20261124120000` to the DEVELOPMENT database. Read the **backfill report** (below) before going on. | owner approval of the DEV change |
| 2 | Apply `20261124120100` to DEVELOPMENT. | the same |
| 3 | Deploy the website with the new screens to a **Preview**; run the owner acceptance checklist with synthetic orders only. | owner |
| 4 | Owner confirms the completion date of each delivered order flagged *needs historical verification* (or leaves it). | owner |
| 5 | Production: the same two migrations, then the website. Not before the legacy `create_order` overloads Production blocker is resolved (unchanged, separate). | owner authorization |

Read-only checks after step 2 (expect the stated results; the order figures are the hosted synthetic order and must be exactly as before):

```sql
select count(*) from private.security_audit();                                   -- 0
select count(*) from private.gateway_audit();                                    -- 0
select count(*) from private.role_permissions where role_code = 'owner';         -- 26 (was 25: finance.verify)
select count(*) from private.role_permissions where permission_code like 'finance.%' and role_code <> 'owner';  -- 0
select count(*) from public.orders where status = 'delivered' and completed_at is not null;   -- backfilled from status history
select count(*) from public.orders where status = 'delivered' and completed_at is null;      -- "needs historical verification"
select count(*) from private.order_completions;                                  -- equals the first count
select count(*) from private.order_costs;                                        -- 0 (nothing is invented)
select order_ref, status, total_minor, deposit_required_minor, amount_paid_minor, completed_at from public.orders where order_ref = 'O-2611-00001';
```

## Orders list paging and the account menu (PLAT-0007): one migration

`20261125120000_orders_list_paging.sql` is additive and rerunnable: it adds **one function**, `admin.list_orders_page`, and changes nothing else. `admin.list_orders` is **not** touched, so the
website that is live today, the Preview deployed from `f20dbe6` and every earlier build keep working exactly as they do (they never call the new function). A comparison of a database with and
without the migration (`orders-list.db.test.mjs`) shows exactly one function differing, and no table, column, index, constraint, trigger or policy. There is no destructive undo, on purpose: there is
nothing to undo. The design is in `docs/project-memory/architecture/ORDERS_LIST.md`; the header's account menu is in `PUBLIC_HEADER_ACCOUNT_MENU.md`. Nothing here has been applied anywhere.

**The order matters: the database first, then the website.** The new Orders page calls the new function. Pushed first, its list would show an error until the migration is applied (the Financial performance
section would still load, and nothing is lost). Applied first, nothing visible changes until the website is pushed.

| Step | Action | Needs |
| --- | --- | --- |
| 1 | Preflight: the worktree is clean, HEAD is the approved commit, `origin/claude/plat-0004-order-hardening` is `f20dbe6`, DEV is at migration `20261124193717`; record a fresh recovery baseline (a logical export of the business rows, **not** a backup). | owner approval |
| 2 | Apply `20261125120000_orders_list_paging.sql` to DEVELOPMENT only, through the Supabase migration tool, without bypassing any prompt. | the same |
| 3 | Verify: the recorded statement's md5 equals the file's; the function fingerprint differs from before by **exactly one function** and the table fingerprint not at all; the data digest of every table is unchanged; the new function is executable by `authenticated` and `m1_staff_gateway` only. | |
| 4 | One normal, non-force push of the approved commit; wait for CI and the Vercel Preview; confirm the Preview is Ready, in `bom1`, and that no Production deployment occurred. | owner approval |
| 5 | Owner acceptance in a real browser: Part 8 of `FINANCIAL_OWNER_ACCEPTANCE_CHECKLIST.md` (Orders list, filters, sort, paging; the account menu on the Preview; the Production header). | owner |

The Preview already has the customer-account and staff switches on, so the account icon appears after the next Preview build with no variable change. Production is untouched: its header offers nothing, and
the account and admin routes remain closed there. Read-only checks after step 2 (expect the stated results):

```sql
select count(*) from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'admin' and p.proname = 'list_orders_page';   -- 1
select has_function_privilege('anon', 'admin.list_orders_page(text, text, integer, integer, date, date, text, integer, integer)', 'execute');              -- false
select has_function_privilege('authenticated', 'admin.list_orders_page(text, text, integer, integer, date, date, text, integer, integer)', 'execute');     -- true
select count(*) from public.orders;                                              -- unchanged (2 on the hosted synthetic data)
select count(*) from private.security_audit();                                   -- 0
```

## Orders overview and PDF receipts (PLAT-0007-a3): one migration

`20261126120000_orders_overview_and_receipts.sql` is additive and rerunnable. It adds **four staff functions** (`admin.list_orders_overview`, `admin.add_order_receipt`, `admin.remove_order_receipt`,
`admin.get_order_receipt`), **two helpers** in schema `private` (`receipt_file_name`, `guard_order_receipt_identity`) and **one table**, `private.order_receipts` (row-level security on, no privilege for `anon`,
`authenticated` or `service_role`, append-only). It changes nothing that exists: `admin.list_orders` and `admin.list_orders_page` are untouched, so every earlier website and Preview keeps working. A comparison of a
database with and without it (`orders-overview.db.test.mjs`) shows exactly those six functions and that one table differing. There is no destructive undo on purpose: removing the table would destroy financial
records. The design is `docs/project-memory/architecture/ORDERS_PAGE_AND_RECEIPTS.md`. **Nothing here has been applied to any hosted database, and nothing has been pushed.**

**The order matters: the database first, then the website.** The new Orders page calls `admin.list_orders_overview`; pushed first, its list would show an error until the migration is applied (the monthly
report would still load; nothing is lost). Applied first, nothing visible changes until the website is pushed. The website also raises the server-action request limit to 4.5 MB (`next.config.ts`) for the PDF upload.

| Step | Action | Needs |
| --- | --- | --- |
| 1 | Preflight: worktree clean, HEAD is the approved commit, DEV is at `20261125120000_orders_list_paging.sql`; record a recovery baseline (a logical export of the business rows, **not** a backup). | owner authorization |
| 2 | Apply `20261126120000_orders_overview_and_receipts.sql` to DEVELOPMENT only, through the Supabase migration tool, without bypassing any prompt. | the same |
| 3 | Verify: the recorded statement's md5 equals the file's; the function fingerprint differs from before by **exactly six functions**, the table fingerprint by exactly one table; every other table's data digest is unchanged; the four admin functions are executable by `authenticated` and `m1_staff_gateway` and not by `anon`, PUBLIC or `service_role`; `private.order_receipts` has row-level security on and no API privilege. | the same |
| 4 | One normal, non-force push of the approved commit; wait for CI and the Vercel Preview; confirm it is Ready, in `bom1`, and that no Production deployment occurred. | owner approval |
| 5 | Owner acceptance in a real browser: rows 8.1 to 8.30 of `FINANCIAL_OWNER_ACCEPTANCE_CHECKLIST.md` (the simplified Orders page, receipts, the three-entry account menu). | owner |

Read-only checks after step 2 (expect the stated results):

```sql
select count(*) from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'admin' and p.proname in ('list_orders_overview', 'add_order_receipt', 'remove_order_receipt', 'get_order_receipt');   -- 4
select relrowsecurity from pg_class where oid = 'private.order_receipts'::regclass;                                                                  -- true
select has_any_column_privilege('authenticated', 'private.order_receipts', 'select,insert,update,references');                                      -- false
select has_function_privilege('anon', 'admin.add_order_receipt(uuid, uuid, text, bytea)', 'execute');                                               -- false
select count(*) from private.order_receipts;                                                                                                         -- 0 (until the owner attaches one)
select count(*) from private.security_audit();                                                                                                       -- 0
```

## Staff header name (PLAT-0007-a4): one migration

`20261127120000_staff_header_profile.sql` is additive, forward-only and rerunnable. It adds **one staff function**, `admin.my_staff_profile()`: it returns `null` for anyone who is not an active staff member (or, through the gateway, whose
sign-in session is not live and unexpired), and `{ "display_name": name-or-null }` for the caller's own row, nothing else (no role, no permission, no other person). It uses the same gate as `admin.is_staff_member()`, is `security definer` with
`search_path = ''`, and is executable by `authenticated` and `m1_staff_gateway` only (never `anon`, PUBLIC or `service_role`; the migration checks this itself). It changes nothing that exists, creates no table and touches no row. There is no destructive
undo on purpose; leaving the function in place is harmless. The design is `docs/project-memory/architecture/UNIFIED_LOGIN_AND_NAVIGATION.md`. **Nothing here has been applied to any hosted database, and nothing has been pushed.**

**The order matters, a little: the database first, then the website.** The new header asks for the staff name through this function. Website first: a staff member's header would still work, but because the lookup fails it would show the neutral label "My account" and link to the
sign-in router (`/auth/continue`) instead of showing the name and `/admin`. Database first: nothing visible changes until the website is pushed. The sign-in routing itself does not use this function (it uses the existing `is_staff_member`, `permissions` and the second-factor claim), so
signing in works either way.

| Step | Action | Needs |
| --- | --- | --- |
| 1 | Preflight: worktree clean, HEAD is the approved commit, DEV is at `20261126120000_orders_overview_and_receipts.sql`; record a recovery baseline (a logical export of the business rows, **not** a backup). | owner authorization |
| 2 | Apply `20261127120000_staff_header_profile.sql` to DEVELOPMENT only, through the Supabase migration tool, without bypassing any prompt. | the same |
| 3 | Verify (read-only, below): the function exists, the privileges are exactly as stated, every other function's fingerprint and every table's data digest are unchanged. | |
| 4 | One normal, non-force push of the approved commit; wait for CI and the Vercel Preview; confirm it is Ready, in `bom1`, and that no Production deployment occurred. | owner approval |
| 5 | Add the Preview URL to the Supabase Auth redirect list (needed for the e-mail confirmation and password-recovery flows). | owner |
| 6 | Owner acceptance in a real browser: rows 9.1 to 9.12 of `UNIFIED_LOGIN_AND_NAVIGATION.md` (the owner's login with the second factor, the header, the dashboards). | owner |

Read-only checks after step 2 (expect the stated results):

```sql
select count(*) from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'admin' and p.proname = 'my_staff_profile';             -- 1
select has_function_privilege('anon', 'admin.my_staff_profile()', 'execute');                                                                      -- false
select has_function_privilege('public', 'admin.my_staff_profile()', 'execute');                                                                    -- false
select has_function_privilege('service_role', 'admin.my_staff_profile()', 'execute');                                                              -- false
select has_function_privilege('authenticated', 'admin.my_staff_profile()', 'execute');                                                             -- true
select has_function_privilege('m1_staff_gateway', 'admin.my_staff_profile()', 'execute');                                                          -- true
select prosecdef, provolatile from pg_proc where oid = 'admin.my_staff_profile()'::regprocedure;                                                   -- true, s
select count(*) from private.security_audit();                                                                                                     -- 0
```

**Production is not touched by any of this**: the account routes and the new `/auth/continue` and `/auth/header-identity` routes answer the ordinary 404 on a production deployment whatever the variables say, and the Production header draws no account control (tested).

## Historical orders import and retroactive loyalty (PLAT-0008): two migrations

`20261128120000_historical_import_schema.sql` then `20261128120100_historical_import_functions.sql`, applied in that order. Both are **additive, forward-only and rerunnable**. Together they add: **two columns** on `public.orders`
(`origin`, default `platform`, and the generated `order_date`) with an index; **one new permission**, `import.manage`, granted to the owner role only (the migration refuses to finish if any other role holds it); **eight private tables**
(`private.historical_import_batches`, `…_groups`, `…_rows`, `…_resolutions`, `…_attachments`, `private.historical_orders`, `…_customers`, `…_item_revisions`; row-level security on, no privilege for `anon`, `authenticated` or
`service_role`); a handful of guard triggers (the origin never changes, a completed historical order is created only by the import's own transaction, no payment or tracking row on a historical order, a committed batch is append-only,
attachments are validated at the table); **19 new staff functions** (`admin.hist_*` ×18 and `admin.order_origin`); and **four restated staff functions** (`list_orders_overview`, `overview_summary`, `customer_orders`, `get_customer`: the same
signatures, the same keys, with `order_date` and `origin` **added**). It changes no row, drops nothing, changes no policy and does **not** touch the Workflow V2 default. There is **no destructive undo on purpose**: the tables hold financial
provenance once used, and leaving them in place is harmless. The design is `docs/project-memory/architecture/HISTORICAL_IMPORT.md`. **Nothing here has been applied to any hosted database, nothing has been pushed, and no real record has been imported anywhere.**

### Compatibility, and why the order matters

* **Database first, then the website.** The new pages call `admin.order_origin` and `admin.hist_*`; pushed before the migration they would fail on the order page and the import pages. The migration alone changes nothing visible (every existing order is `platform`).
* **The deployed website keeps working against the migrated database** (the existing compatibility suites run the recorded statements of the deployed websites, statement by statement, against a database with the migration: only additive keys differ).
* **Never import before the new website is live.** An older website would list a historical order as "placed" on the import day, show it a deposit tile and tracking, and its customer pages do not accept an `H-` order reference.
* Importing is **irreversible in practice**: a committed historical order, its ledger award and its cost are financial records. Before the commit a batch can be discarded; after it, a mistake is corrected with the existing compensating tools. This is why the first import is a rehearsal.

### The staged plan (each stage needs its own owner authorization; this branch stops before stage 1)

| Stage | Action | Needs |
| --- | --- | --- |
| 0 | **Local (done):** the migrations, website and tests, one local commit. | — |
| 1 | **Preflight on DEV:** worktree clean, HEAD is the approved commit, DEV is at `20261127120000_staff_header_profile.sql`; record a recovery baseline (a logical export of the business rows, **not** a backup); fingerprints of every function and the data digest of every table. | owner authorization |
| 2 | **Apply to DEVELOPMENT only**, through the Supabase migration tool, the two files **unchanged and in order**; verify (below): the recorded statement's md5 equals each file's; the function fingerprint differs by exactly **41** function definitions (**36 new**: 19 staff functions, 12 private helpers and 5 private guards; **5 restated**: the four staff listing functions and the completion guard) and the table fingerprint by exactly the **eight** tables and **two** columns; every other table's data digest is unchanged; no privilege for `anon`, PUBLIC or `service_role`. | the same |
| 3 | **One normal, non-force push** of the approved commit; wait for CI and the Vercel Preview; confirm it is Ready, in `bom1`, and that no Production deployment occurred. | owner approval |
| 4 | **Owner acceptance with synthetic data on DEV:** `HISTORICAL_IMPORT_OWNER_ACCEPTANCE_CHECKLIST.md`, using only `supabase/tests/fixtures/historical/synthetic-historical-orders.csv` (made-up names, phones and a reserved host), **once**. Expected report: 25 orders, 19 customers, QAR 106,334.00 revenue, QAR 91,346.00 cost, QAR 14,988.00 profit, 10,632 points, QAR 495.00 advertising apart. The synthetic orders stay in DEV (they are permanent by design); DEV holds no real customer. | owner |
| 5 | **Production schema, later and separately authorized:** the same recovery baseline and fingerprints on Production; apply the two migrations; verify exactly as in stage 2; deploy the website (the order matters: database first). | a separate owner authorization |
| 6 | **The real import, only after stage 5 and the owner's written acceptance of stage 4:** the owner uploads the real file in the Production Staff Dashboard; reads every decision and the month table; attaches the receipts that still exist (the export's links may have expired: that is expected, not an error); runs **Check without importing**; compares the figures with the source (25 orders / 19 customers / 106,334 / 91,346 / 14,988 / 10,632 for the file described in the brief); only then ticks the three statements, types the phrase and imports. | the owner, in person |
| 7 | **After the import:** the owner issues claim codes one customer at a time, only when they want a customer to see their history; no automatic invitation exists. | owner |

Read-only checks after the migrations (expect the stated results):

```sql
select count(*) from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'admin' and (p.proname like 'hist\_%' or p.proname = 'order_origin');                -- 19
select count(*) from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'private' and c.relname like 'historical\_%' and c.relkind = 'r';                    -- 8
select count(*) from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'private' and c.relname like 'historical\_%' and c.relkind = 'r' and not c.relrowsecurity;             -- 0
select count(*) from private.role_permissions where permission_code = 'import.manage';                                                                                              -- 1 (the owner role)
select count(*) from public.orders where origin <> 'platform';                                                                                                                       -- 0 (until an import)
select has_function_privilege('anon', 'admin.hist_commit_batch(uuid, jsonb, boolean)', 'execute');                                                                                  -- false
select has_function_privilege('service_role', 'admin.hist_commit_batch(uuid, jsonb, boolean)', 'execute');                                                                          -- false
select has_function_privilege('authenticated', 'admin.hist_commit_batch(uuid, jsonb, boolean)', 'execute');                                                                         -- true (and the function refuses without import.manage and the second factor)
select has_any_column_privilege('authenticated', 'private.historical_import_attachments', 'select,insert,update,references');                                                      -- false
select count(*) from private.security_audit();                                                                                                                                       -- 0
```

**Production is not touched by any of this.** A real import needs the Production migrations, the website and the owner in the dashboard; none of them has been authorized.

## The sorted Customers list (PLAT-0007-a7): one migration

`20261129120000_customers_sorted_list.sql` **adds two functions and changes nothing else**: `private.customer_name_key(text)` (the deterministic name key) and `admin.list_customers_page(text, text, integer, integer)` (search, sort, count and one page of customers; customers.read first; total spent only with orders.read). No table, column, index, constraint, trigger or policy is touched; no data is written; it is rerunnable (`create or replace`) and ends with the platform's security audit. `admin.search_customers` is not touched.
Design and rules: `docs/project-memory/architecture/CUSTOMERS_LIST.md`.

### Compatibility, and why the order matters

* **Database first.** The new website calls `admin.list_customers_page`; without the migration the Customers page would show its error screen.
* **The old website keeps working on the migrated database** (it only calls `search_customers`, which is unchanged); the compatibility tests list the new statement among those earlier websites never call.
* **Undo:** nothing to roll back in data. If the website must be reverted, the two new functions are harmless to leave in place.

### The staged plan (each stage needs its own owner authorization; this branch stops before stage 1)

| Stage | Action | Needs |
| --- | --- | --- |
| 0 | **Local (done):** the migration, website and tests, one local commit. | — |
| 1 | **Preflight on DEV:** worktree clean, HEAD is the approved commit, DEV is at `20261128120100_historical_import_functions.sql`; record a recovery baseline (a logical export of the business rows, **not** a backup) and the function fingerprints and data digests of every table. | owner authorization |
| 2 | **Apply to DEVELOPMENT only**, through the Supabase migration tool, the one file **unchanged**; verify (below): the recorded statement's md5 equals the file's; the function fingerprint differs by exactly **two** added definitions and no existing definition; the table fingerprint and every table's data digest are unchanged. | the same |
| 3 | **One normal, non-force push** of the approved commit; wait for CI and the Vercel Preview; confirm it is Ready, in `bom1`, and that no Production deployment occurred. | owner approval |
| 4 | **Owner acceptance on DEV:** open Customers; the default is Historical first; try each of the seven sorts, a search with a sort, and Previous / Next if more than 50 customers match; confirm a customer's Since for a historical customer is the purchase date, not the import day. | owner |
| 5 | **Production, later and separately authorized:** the same baseline and fingerprints; apply the one migration; verify as in stage 2; deploy the website (database first). | a separate owner authorization |

Read-only checks after the migration (expect the stated results):

```sql
select count(*) from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'admin' and p.proname = 'list_customers_page';                                  -- 1
select count(*) from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'private' and p.proname = 'customer_name_key';                                 -- 1
select has_function_privilege('anon', 'admin.list_customers_page(text, text, integer, integer)', 'execute');                                                                  -- false
select has_function_privilege('service_role', 'admin.list_customers_page(text, text, integer, integer)', 'execute');                                                          -- false
select has_function_privilege('authenticated', 'admin.list_customers_page(text, text, integer, integer)', 'execute');                                                         -- true (the function refuses without customers.read and the second factor)
select has_function_privilege('authenticated', 'private.customer_name_key(text)', 'execute');                                                                                 -- false
select prosecdef, proconfig from pg_proc where oid = 'admin.list_customers_page(text, text, integer, integer)'::regprocedure;                                               -- true, {search_path=""}
select count(*) from private.security_audit();                                                                                                                                 -- 0
```

**Production is not touched by any of this.**

## Synthetic test-data cleanup (DEV ONLY): **not a migration**

`supabase/dev-only/synthetic-cleanup/` is a set of scripts for the **synthetic DEV database only**. It is **never a migration**, **never part of a release**, and nothing in this guide's stages for Production includes it:
`supabase db push` and every other path read `supabase/migrations` only, a static test (`synthetic-cleanup.static.test.mjs`) fails if a migration ever mentions it, and the scripts are applied **by hand** by an approved person.
Design, the safety argument, what a deletion means for rows / sign-in accounts / files / audit records, and the expected impact: `docs/project-memory/architecture/SYNTHETIC_CLEANUP.md`. Install / enable / use / disable / uninstall: `supabase/dev-only/README.md`.

### The staged plan (each stage needs its own owner authorization; this branch stops before stage 1: nothing is applied, pushed, deployed or deleted)

| Stage | Action | Needs |
| --- | --- | --- |
| 0 | **Local (done):** the scripts, the website, the tests, one local commit. | — |
| 1 | **Preflight on DEV (read only):** worktree clean, HEAD is the approved commit; the DEV baseline counts (27 orders of which 25 imported, 21 customers of which 19 imported, 27 order items, 27 loyalty entries and 10,632 imported points, 2 payments, 2 sign-in links); a logical recovery export of the business rows (**not** a backup); the function fingerprints; confirm no external storage is used (`storage.objects` / `storage.buckets` are empty) and that the owner has no other session open. | owner approval |
| 2 | **Push the website** (one normal, non-force push), wait for CI and the Preview. The Test data pages stay **closed** (404): the website's switch is off and the database has no tool yet. | owner approval |
| 3 | **Install on DEV only:** run `install.sql` (with its attestation statement, in one transaction). It installs **disabled**; its own self-checks run in the same transaction (the platform security audit, dependency coverage, the capability to switch a guard off and on). Verify: 5 `admin.synthetic_*` functions, the marker table (disabled), the permission held by the owner role only. **No data row changes.** | owner approval |
| 4 | **Dry run only:** set `SYNTHETIC_CLEANUP_ENABLED=true` and `SYNTHETIC_CLEANUP_PROJECT_REF=<the DEV project id>` on the **Preview** only, run `enable.sql`, sign in as the owner with the second factor, and read the batch preview. Compare it with the expected impact (below). Nothing is deleted at this stage. | owner approval |
| 5 | **First real deletion, on a throw-away record:** create one test customer with a throw-away sign-in account on the Preview, preview it, delete it (this proves the individual path, the account deletion and the audit entry end to end on the hosted database before anything of value is touched). | owner approval |
| 6 | **Only after the customer-claiming and loyalty acceptance tests are complete** (the synthetic fixture must be preserved until then): the batch preview again (fresh fingerprint), then the batch deletion with the typed confirmation. Verify the report on screen and the read-only checks below. | a separate owner authorization |
| 7 | **Close:** `disable.sql`, remove the two website variables, and (when no longer needed) `uninstall.sql`. | owner |
| — | **Production is never part of this.** The scripts are not applied there, the permission does not exist there, and the website refuses to show or run the tool on a Production deployment even if the variables are set. | — |

Read-only checks after stage 3 (expect the stated results):

```sql
select count(*) from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'admin' and p.proname like 'synthetic\_%';   -- 5
select enabled from private.synthetic_environment;                                                                                          -- false (until enable.sql)
select string_agg(role_code, ',') from private.role_permissions where permission_code = 'synthetic.cleanup';                                -- owner
select count(*) from private.security_audit();                                                                                              -- 0
select count(*) from pg_trigger where not tgisinternal and tgenabled <> 'O';                                                                -- 0 (every guard is on)
```

Read-only checks after a deletion: the counts above fall by exactly the preview's numbers; the two website orders, their payments, the two sign-in links, their loyalty entries and balances are unchanged; `select count(*) from pg_trigger where not tgisinternal and tgenabled <> 'O'` is 0; one new row in `private.audit_log` with action `synthetic_cleanup.batch_deleted`.

## Order status wording, nested Live Tracking and DEV test-record deletion (PLAT-0015): one migration, two operator scripts

**Migration:** `supabase/migrations/20261210120000_order_status_and_tracking.sql` (additive; no record, column or history row is removed or rewritten). Exactly what it does:

* `order_statuses`: the customer wording of five statuses only (codes, order and terminal flags unchanged, so every order, history row and transition keeps its meaning);
* adds `public.order_package_events.event_kind` (default `update`) and `private.order_package_event_authors.reason`;
* `admin.update_order_package` (6 arguments): a shipment update is accepted while the order is in Live Tracking (earlier-workflow orders keep the permissive behaviour); `admin.correct_package_update` (new, `tracking.correct`, a reason, audited) adds a marked correction after Live Tracking; `admin.order_packages` also returns the event kind;
* a trigger on `public.orders` and `admin.transition_order_override` (new, `tracking.correct`, a reason, audited): an order cannot leave Live Tracking while a package has not arrived unless the owner overrides it;
* `admin.create_simple_order` (both forms): a new simplified order takes workflow version 2 and the branch of its type (Whole PC → build steps, component / bundle → items-arrived steps);
* `private.test_deletion_enabled`, `private.test_order_marks`, `private.is_test_order`, `admin.order_test_mark`, `admin.set_test_order` (all new) and `private.record_plan_checked`: the administrative deletion turns its "financial history is kept" blocker into a named warning **only for an order the owner has explicitly designated as a test order, and only where the DEV marker says the database is the verified DEV test database**. The marker alone changes nothing; a designation alone (marker off) changes nothing; an imported historical order can never be designated; everywhere else the deletion is exactly what it was. Designations are never deleted (a withdrawn one is stamped).

**Existing records are not touched.** No order, payment, shipment event, loyalty entry or official-number counter changes; orders already on the earlier workflow (including cancelled ones) are not rewritten.

**Recovery prerequisites (before applying anywhere hosted):** (1) a fresh in-database snapshot: `supabase/release/order_status_tracking_backup.sql` (writes `backup_v3`, `backup_v3_private`; never overwrites; keeps the earlier `backup_v2`); (2) the rollback script `supabase/release/order_status_tracking_rollback.sql` (restores every earlier function body, drops the new objects and columns, restores the earlier wording; refuses while corrections exist unless `set m1.confirm_status_tracking_rollback = 'discard-new-data'`); (3) the independent, encrypted copy and its restore verification that the owner already requires (an in-database snapshot does not survive the loss of the database). Both scripts are rehearsed on disposable PostgreSQL servers by `supabase/tests/status-tracking.rollback.db.test.mjs`.

**DEV only, after the migration, never a migration:** `supabase/dev-only/test-record-deletion/install.sql` (needs its attestation and the DEV synthetic-cleanup marker; installs **disabled**), `enable.sql`, `disable.sql`, `uninstall.sql`. Nothing here deletes a record; the owner deletes test records through the existing delete icons (owner only, second factor, audited). Never run on operations or production.

## Account unlinking and optional tracking visibility (PLAT-0016): one migration, two operator scripts

**Migration:** `supabase/migrations/20261211120000_account_unlink_and_tracking_visibility.sql` (additive; no row of any customer, order, payment or loyalty table changes).
* `customers.unlink` (owner), `admin.list_customer_accounts`, `admin.unlink_customer_account` (removes ONE account-to-customer link, revokes that customer's unused claim codes, audited; the auth account, the customer's records and the account's other links stay; the used code stays used);
* `order_packages.share_tracking` (existing packages keep what they show, **new packages start private**), `shared_tracking_number` / `shared_carrier` (kept in step by a trigger), the customer role may read only those two plus status/ids (column privileges: `tracking_number`, `carrier` and the flag are no longer selectable by it);
* `admin.set_package_tracking_share`, the 7-argument `admin.update_order_package`, and `admin.order_packages` (also returns the flag).

**Recovery:** `account_unlink_visibility_backup.sql` (writes `backup_v4`), `account_unlink_visibility_rollback.sql` (refuses while a package keeps tracking private unless `set m1.confirm_visibility_rollback = 'expose-private-tracking'`; links removed by an owner are not re-created, the audit log records each), rehearsed by `unlink-visibility.rollback.db.test.mjs`. The independent restore verification is still outstanding: the hosted migration needs its own release approval.

## Customer unification, merge reversal and customer receipts (PLAT-0017): one migration, two operator scripts

**Migration:** `supabase/migrations/20261212120000_customer_unification_and_receipts.sql` (additive; no order, payment, refund, receipt file, loyalty entry or customer row is deleted or has its figures changed). What it does:
* `customers.merged_into / merged_at` (a merged staff profile is archived, never deleted), `private.customer_merges` / `customer_merge_moves` (what each merge moved), a trigger that refuses a new order or quotation on an archived profile;
* `private.merge_customers` (atomic, row-locked): orders, refunds and quotations are **re-assigned**, points are **transferred by two ledger entries** (nothing is copied; the ledger total is unchanged), unused claim codes of the archived profile are revoked;
* `claim_customer_profile`: a code for a staff-created customer, redeemed by an account that has its own website profile, merges it into that profile; a customer already linked to another account is refused (the same silent failure and rate limit as before);
* `admin.customer_merge_overview` / `merge_customer_profiles` (owner reconciliation of an existing duplicate; nothing is merged automatically) / `reverse_customer_merge` (owner + second factor; refuses when ownership or points would be a guess);
* five existing functions are patched in place so an archived profile is not listed or counted (customers list, search, dashboard count), the refund guard allows the merge's own customer re-assignment, and the orders overview returns the receipt kind; the originals are kept in `private.customer_merge_function_backups`;
* receipts: `category` and `visible_to_customer` (every existing file stays private), `admin.add_order_receipt` (6 arguments), `admin.set_receipt_visibility` (audited), and `public.my_attachments` / `public.my_attachment_download` (ownership and visibility checked on every call).

**Recovery:** `customer_unification_backup.sql` (writes `backup_v5`), `customer_unification_rollback.sql` (restores every earlier function, drops the new objects; refuses while any merge is active, and while receipts are shared unless `set m1.confirm_receipts_rollback = 'discard-receipt-settings'`), rehearsed by `unification.rollback.db.test.mjs`. The independent restore verification is still outstanding: the hosted migration needs its own release approval.

**Existing hosted data is not merged by the release.** Duplicate profiles that are already linked to one account stay as they are until the owner opens that customer and chooses "Merge into this profile".

## PLAT-0017 fix: merge reversal (migration 20261213120000_fix_merge_reversal.sql)

Replaces two functions only (`admin.reverse_customer_merge`, `admin.customer_merge_overview`); no table, column or row changes. A reversal no longer restores a claim-based link (it removes one the account holds to
the restored profile) and never writes the customer's own profile or self-signup link. Rollback: `merge_reversal_fix_rollback.sql` (restores the two functions from copies the migration kept; rehearsed in tests).
Optional hosted-DEV data repair, owner approval required: `merge_reversal_repair_dev.sql` (Part A removes the restored claim link; Part B, only with `set m1.repair_restore_selfsignup = 'yes'`, re-creates an
unlinked self-signup link with its original date from the audit log). Take a fresh snapshot first; hosted migrations still need release-specific approval while independent restore verification is outstanding.

## PLAT-0018 flexible deposit confirmation (migration 20261214120000_flexible_deposit_confirmation.sql)

Replaces ONE function (`private.transition_block_reason`): the check that refused a move to Deposit confirmed (or later) while the recorded payments were below the recommended deposit is removed. Nothing else
changes in the database (payments, balances, statuses, permissions, the other transition rules and the optional "paid in full before ..." rule are untouched). The website wording becomes "Recommended deposit".
Snapshot first: `flexible_deposit_backup.sql` (backup_v7). Rollback: `flexible_deposit_rollback.sql` (restores the earlier function from the copy the migration kept in `private.release_function_backups`).

## PLAT-0019 flexible official order numbering (migration 20261215120000_flexible_order_numbering.sql)

Official ORDER numbers only (customer, quotation, receipt, refund and historical H- numbers are untouched). The counter becomes a per-year cursor; the suggestion is the first free number after the highest used or
reserved number at or below it; a deleted unissued or test order's number is free again, an issued one stays reserved; a chosen number is validated in the database. Additive: two tables
(`order_ref_reservations`, `order_ref_ledger`), two triggers, new functions; no order, payment, report or customer row is changed (the nine owner-held numbers 261001 to 261009 are reserved until an order holds each; any other unused older number stays available for a manual choice and is never taken by the automatic suggestion).
Release order: `flexible_order_numbering_backup.sql` (backup_v8) -> the migration -> verify -> `order_reference_reconciliation.sql` (idempotent; renumbers the eight confirmed imported orders by internal id and refuses
if any financial figure or monthly report would change) -> verify. Rollback: `flexible_order_numbering_rollback.sql` (restores the earlier functions, drops the new objects, keeps the counter at or past every issued number).

### PLAT-0019 (Option A): historical payments and the completed order 261008

Migration `20261216120000_historical_payments.sql` adds `admin.record_historical_payments` (owner only: `import.manage` + second factor), `admin.hist_payments` (read) and the marker table
`private.historical_payment_records`. It records the ACTUAL payments (amount, date received, method, purpose) of a settled imported order: 1 to 12 rows that must add up EXACTLY to the order's recorded paid amount, in
one transaction, replay-safe (same payments again = no-op; different or pre-existing payment rows are refused), audited. It never changes the paid amount, balance, status, completion, costs or points, so
revenue, cost, profit, loyalty and outstanding balances are unchanged and only the cash-by-date reporting follows the real dates. The historical guard `private.refuse_on_historical_order` is NOT disabled: its single
exception is a `payments` row for exactly that order written inside that function's own transaction (tracking events and every other write are still refused). The staff interface is the owner's "Record the actual
payments" form on a historical order's page. No other historical order is touched.
`build_import_261008.mjs` builds the one-order import from the owner's verified figures with the website's own CSV reader (stage, review, commit with the owner's attestations) and then records the two actual
payments (QAR 10,000 on 23 November 2026 and QAR 6,790 on 11 December 2026, both Fawran); the customer's name and phone number are personal data given in a local file that is never committed (`--customer-file`).
Release order: backup_v8 -> `20261215120000` -> `20261216120000` -> `order_reference_reconciliation.sql` -> the generated import. Rollbacks (each rehearsed by a test): `rollback_order_261008_import.sql` (removes only what the
import created, restores the reservation of 261008), `rollback_order_reference_reconciliation.sql` (H- references back, numbers re-reserved), `historical_payments_rollback.sql` (earlier guard restored; payments already
recorded stay as data), `flexible_order_numbering_rollback.sql`. Roll back in the reverse order. Sequences (customer codes, audit ids) are not restored.

### PLAT-0020: business expenses

Migration `20261217120000_business_expenses.sql` (additive): `private.business_expenses` (type, description, cost, expense date; removed rows are marked, never destroyed), the owner-only permission `expenses.manage`, and
`admin.list_expenses`, `admin.add_expense` (the caller supplies the row id, so the same form twice saves once), `admin.update_expense`, `admin.delete_expense` (audited with the values before and after) and
`admin.expense_total(year)` (finance.read). No existing table, function or report is changed: the Overview profit is computed by the page as the order profit after refunds MINUS the year's expenses (by expense date),
so revenue, order costs, the Orders tab and every order figure are untouched. Nothing is imported: the owner enters expenses by hand on the new **Expenses** page (below Payments).
Release order: `business_expenses_backup.sql` (backup_v9, verify every checksum) -> the migration -> verify (a test expense is NOT needed: the page is empty until the owner adds one).
Rollback: `business_expenses_rollback.sql` (drops the functions and the permission; the table is dropped only when empty, otherwise renamed `business_expenses_kept` with every expense). Rehearsed by `business-expenses.db.test.mjs`.

### PLAT-0021: customer second step, absolute sessions, staff authenticator freshness (NOT applied anywhere)

Migration `20261218120000_customer_second_step_and_sessions.sql` (additive, enforcement OFF at install: nothing changes for anyone until the owner switches it on). Design, limits and the staged plan: `docs/project-memory/architecture/AUTH_SESSION_SECURITY.md`.
Backup: `customer_second_step_backup.sql` (backup_v10). Rollback: `customer_second_step_rollback.sql` (restores `private.mfa_satisfied()` and the four customer functions from the copies the migration kept; rehearsed by `customer-second-step.db.test.mjs`).
Application settings (none set yet): `CUSTOMER_SECOND_STEP=on` (with the database switch), `RESEND_API_KEY` (a separate restricted sending key; needs approval) and `AUTH_EMAIL_FROM`; optional `AUTH_IP_SALT`.
Operator SQL (project SQL editor): switch on `update private.auth_settings set value = 'true'::jsonb where key = 'customer.second_step_enforced';` and off with `'false'`; staff authenticator age limit `... where key = 'staff.mfa_max_age_hours'` (24 to limit, 0 to remove).
Official-stack tests for the real Auth service: `supabase/tests/real/real-stack.second-step.test.mjs` (`npm run real:test`; needs Docker, NOT run where this was prepared).
PLAT-0023: `plat0023_backup.sql` (backup_v13) before `20261221120000_delete_choices_unlinked_accounts_handoff.sql`; `plat0023_rollback.sql` restores the two deletion-plan functions from that snapshot and drops everything the migration added. See `docs/project-memory/architecture/PLAT_0023_DELETION_AND_SIGNUP_HANDOFF.md`.
