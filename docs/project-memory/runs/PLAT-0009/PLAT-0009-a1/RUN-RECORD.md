# PLAT-0009 — run record, attempt 1 (DEV synthetic-data cleanup and test-customer deletion)

The owner asked for a safe way to delete **synthetic test records** from the synthetic DEV database: one individually chosen test customer (with the test-only data that belongs to it), and one whole synthetic historical import batch
(its orders, the loyalty awards it created, the customer profiles only it created), each with a complete dry run before anything is deleted. Design, safety argument, what permanent deletion means and the expected impact:
[SYNTHETIC_CLEANUP.md](../../../architecture/SYNTHETIC_CLEANUP.md). Staged DEV plan: `supabase/release/README.md`. Install / switch on / off / uninstall: `supabase/dev-only/README.md`.

Scope: **local implementation and one local commit only**, exactly as authorised. **Nothing was pushed or deployed; no migration was written or applied; no hosted DEV data was changed or deleted; the cleanup was never executed on DEV; Production, `main`, `claude-dev`
and the Instagram files were not touched; no real customer data was imported; the historical import and the financial calculations were not modified; the synthetic fixture is preserved.** The only hosted access was two read-only, aggregate-only
`SELECT` queries on the DEV database (counts, no names or contact details) to confirm the baseline and to see which blockers the real data would raise.

## What was built

| Piece | Result |
| --- | --- |
| `supabase/dev-only/synthetic-cleanup/` | **Not a migration.** `install.sql` (attestation, disabled marker table, permission `synthetic.cleanup` for the owner role only, the registry of 36 ordered deletion steps, the dependency/coverage checks, the planner for one customer and for one batch, the executor, five `admin.synthetic_*` functions, closing self-checks), `enable.sql`, `disable.sql`, `uninstall.sql` |
| Website | `src/lib/staff/synthetic-cleanup.ts` (the four-part environment gate, the form reader, the delete button's rule, the result text), `synthetic-actions.ts` (two server actions), `admin/test-data` (overview, customer preview, batch preview), `synthetic-forms.tsx`, `synthetic-preview.tsx`; five fixed gateway statements (the two deletes are write calls); a "Test data" menu entry and a "Delete test customer…" link, both only when the gate is open **and** the owner permission is held |
| Tests | see below; a shared fixture (`support/synthetic-cleanup-fixture.mjs`) gives the pages test and the browser test the same database |

## Decisions worth a second look

1. **Outside the migrations.** A migration would reach Production at its next release. The cost is a manual, attested install on DEV.
2. **Triggers are switched off by name, not with `session_replication_role`.** The hosted role cannot set it, and it would also disable foreign keys, the safety net against a missed dependency.
3. **One registry drives everything** (counts, fingerprint, delete, dependency checks), plus three independent nets: the live-schema coverage check, the "row outside the selection that points inside it" check, and the delete-trigger allowlist.
4. **Records that do not look synthetic need an extra acknowledgement**, not a hard block (the database cannot prove a record is a test).
5. **Imported points that were spent or adjusted block the batch**; a profile that something else uses **stays** (its imported orders and awards go, its balance after must equal before minus exactly the removed awards).
6. **Defects found while testing and fixed before the commit:** (a) the registry deleted a loyalty entry of *another* customer that merely pointed at a deleted order: now an `outside_reference` blocker; (b) the delete button trimmed any whitespace while the database trims spaces only: now one shared rule, `isDeletionReady`,
   used by the form and unit-tested; (c) the overview's "Preview" links were 15 px tall: now 44 px tap targets.

## Tests that fail when a rule is broken

| File | Count | What it proves |
| --- | --- | --- |
| `synthetic-cleanup.db.test.mjs` | 67 | a real PostgreSQL 16 with the real migrations and the real import: installation and isolation, authorization (nine kinds of caller refused), previews read only and exact, one customer, one batch, repeats / stale previews / two cleanups at once / a busy writer, atomicity (a failure after the deletes rolls everything back), no orphans, no personal data left, dependency failures, Production rejection, audit, and **three fault-injection tests** (a registry that over-deletes a kept profile's loyalty, a delete silently skipped by a rewrite rule, a reporting figure that drifts: each must be refused by the executor's own verification and rolled back) |
| `synthetic-cleanup.pages.db.test.mjs` | 21 | the real pages over the database's answers: closed for each gate reason, "Not available" for ordinary staff, no form on the overview, exact preview numbers, a form that carries only id and fingerprint, blockers close the form, masked contact details, entry points need gate **and** permission |
| `synthetic-cleanup.layout.browser.test.mjs` | 30 (6 checks at each of 5 widths) | a real browser at 1280 / 1024 / 768 / 390 / 360: no sideways scroll (lists opened too), the form is last, the danger button and phrase box whole and tappable, the button disabled, a blocker above the form |
| `synthetic-cleanup-lib.test.mjs` | 20 | the gate, the form reader, the button rule, the result text |
| `synthetic-cleanup.static.test.mjs` | 27 | no migration mentions the tool, the scripts keep their guards, the gateway statements, actions check gate and permission before the database |

Existing lists that enumerate statements and migrations (`compat.deployed-statements`, `compat.finance.deployed-statements`) gained the five new statements. **Three existing tests were adjusted, not weakened** (the full database run found them): `static.test.mjs` (the client-import allowlist gained exactly `synthetic-actions` and `synthetic-cleanup`; the
"every gateway call is defined by a migration" rule gained an exception naming exactly the five DEV-only functions, which also proves no migration defines them and that the DEV-only script does), and `gateway-outcomes.db.test.mjs` (the read/write classification check skips exactly those five and asserts a migrations-only database has none of them; their classification is proved in the new suites).
`customers-sort.static.test.mjs` also failed once, correctly: the overview used `listCustomersPage`, which that test restricts to the Customers page, so the overview now uses the long-standing `searchCustomers`; the test was left untouched.

**Mutation check** (`supabase/tests/mutation/run-synthetic-cleanup-mutations.mjs`, 54 deliberate breaks: 32 in the SQL, 22 in the website): the first run caught 50. The four survivors were examined, not ignored: **S15** (the "account you are signed in with" rule) is an equivalent mutant on its own
(the acting user is always a staff member, which another rule already protects), so it is now mutated together with the staff rule; **S28, S30, S31** are second-line checks inside the executor that only fire when the registry itself has a bug, so three fault-injection tests were added
that break the registry (or the financial helper) inside a rolled-back transaction and require the executor to refuse. Re-run: **54 of 54 caught.**

## Expected impact on DEV and blockers

On a local copy of the DEV baseline: batch removal deletes **25 orders, 19 customer profiles, 365 rows in 15 tables (including 21 attachments)**, removes **QAR 106,334 revenue / 91,346 direct costs / 14,988 profit** and **10,632 loyalty points**, deletes no sign-in account, keeps no profile; the 2 website orders, their customers, 2 payments, 2 sign-in links and their balances are unchanged.
The read-only DEV check confirmed the baseline (27 / 25 / 21 / 19 / 27 / 27 / 10,632 / 2 / 2) and found **no blocker**: the only negative loyalty entry belongs to a website customer; no imported profile has a sign-in link, claim code, note, extra loyalty entry or website order; the one profile that does not
look synthetic is a website customer outside the batch. Full table: SYNTHETIC_CLEANUP.md §7.

Known limits (stated, not hidden): the tool cannot remove files in Supabase Storage (DEV has none; a future feature that uses Storage would need review first); a person with full database-owner credentials can install the scripts anywhere (the layers stop releases, wrong environments and wrong clicks, not a person with the keys);
hosted backups, if the plan keeps any, may still hold older copies of deleted rows; the typed-phrase button logic is proved by unit tests of the shared rule and by the database refusing a wrong phrase, not by a hydrated browser test (the staff area needs a real second factor, so the pages are measured in a browser but not signed in to).

## What was NOT done (all need a separate owner authorization)

Install on DEV, enable, any preview on DEV, any deletion, any push, any deploy, any hosted migration. Stage 1 of the plan is the next step.
