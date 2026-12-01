# Synthetic test-data cleanup (DEV only): deleting test customers, test orders, or a whole synthetic import batch

Status: implemented locally on `claude/plat-0004-order-hardening`; **nothing is applied to a hosted database, pushed, deployed or deleted.** There is **no migration**: the database side is a set of
hand-applied scripts under `supabase/dev-only/synthetic-cleanup/`. The website side only shows the tool when its own gate is open. Staged DEV plan: `supabase/release/README.md`. How to install,
switch on, switch off and uninstall: `supabase/dev-only/README.md`.

It exists for one job: after the customer-claiming and loyalty acceptance tests are finished, remove the **synthetic** historical import (25 orders, 19 customers, 10,632 loyalty points) and any test customers
from the **synthetic DEV database**, completely and verifiably, **without** weakening any protection that Production relies on.

## 1. What it can do (and the two things only)

| Action | Who | What it takes away |
| --- | --- | --- |
| **Delete one test customer** | owner, second factor | the profile; its sign-in account (only if nothing else uses it); its orders and everything that belongs to them (items, costs, completion records, payments and their internal details, receipts, notes, tracking, discounts, status history, quotations); its loyalty entries; its claim codes and notes; the saved request keys of these records |
| **Remove one synthetic import batch** | owner, second factor | the batch's imported orders (and all that belongs to them); the loyalty awards that import created; the customer profiles **created only by that batch** (with a sign-in account only they use); the import's rows, groups, attachments, resolutions, provenance and the batch record |

Both are **one record per call**. There is no "delete all", no way to name a table, a column or a set of ids, and no cleanup by name, date or position in a list: what is removed is decided by **relationships and
provenance in the database** (`private.historical_orders`, `private.historical_customers`, `customer_accounts`, foreign keys), never by a name, an order-number prefix or a date.

## 2. Why it cannot run on Production (independent layers; each is enough on its own to stop the automated and accidental paths)

| # | Layer | Enforced by |
| --- | --- | --- |
| 1 | **It is not a migration.** `supabase db push` and every release path read `supabase/migrations` only. A database that never ran `install.sql` has no `synthetic_*` function, no `synthetic.cleanup` permission, no marker table. | the folder layout; `synthetic-cleanup.static.test.mjs` fails if a migration mentions the objects, or a script is moved into `migrations` |
| 2 | **Installing needs a deliberate statement** in the same transaction (`set_config('m1.install_synthetic_cleanup', 'this-is-the-synthetic-dev-database', true)`). Without it `install.sql` refuses. A speed bump against running the file on the wrong database, not a lock. | `install.sql` |
| 3 | **It installs DISABLED.** The marker table `private.synthetic_environment` (one row, `kind = 'synthetic_dev'`, `enabled = false`, RLS on, no API privilege) must be switched on by `enable.sql` for the cleanup window. Re-running the installer always sets it back to disabled. | the guard function every staff function calls first |
| 4 | **Owner only, with a second factor.** The permission `synthetic.cleanup` is granted to the role `owner` and to no other role; the database checks it (aal2 and the staff gateway session) before it does anything. | `private.has_permission` |
| 5 | **The website gate has four parts, all required:** `SYNTHETIC_CLEANUP_ENABLED` is exactly `true`; the deployment is **not** `VERCEL_ENV=production` (Production wins over everything); a project is named in `SYNTHETIC_CLEANUP_PROJECT_REF`; and it is the project the website is connected to (the id in `NEXT_PUBLIC_SUPABASE_URL`). Otherwise every Test data address answers the site's ordinary 404 and no action reaches the database. | `src/lib/staff/synthetic-cleanup.ts`, the three pages, the server actions |
| 6 | **No generic delete.** The only delete entry points are `admin.synthetic_customer_delete(id, …)` and `admin.synthetic_batch_delete(id, …)`; the deletion list is a fixed registry of tables in the script, not an input. Anonymous callers and the service role cannot execute any of the five functions. | grants; tests |
| 7 | **The append-only guarantees are not weakened for anyone else.** No trigger, policy, privilege or function of the platform is changed. During ONE deletion the executor switches off, **by name**, only the delete triggers of the tables it deletes from (each one runs one of five reviewed guard functions; any other delete trigger **blocks** the cleanup), keeps every foreign key enforced, puts each trigger back in exactly its recorded state and compares a digest of all trigger states before and after. If anything differs, the transaction rolls back. `session_replication_role` is not used (a hosted `postgres` role may not set it, and it would switch off foreign keys too). | `synthetic_execute`; tests G |

What these layers do **not** claim: a person who already holds full owner credentials of a database can run any SQL on it, this tool included. The layers stop a release, a migration, a wrong environment variable
or a click on the wrong deployment; they do not replace access control of the database itself.

## 3. What the owner sees

* **Admin → Test data** (shown in the menu only when the gate is open and the person holds the permission): a warning that deletion is permanent, what it means for rows, sign-in accounts, files and audit records, the
  import batches with a link to **preview removal**, and a customer search with a link to **preview deletion**. The overview contains **no deletion form**.
* **A preview** (`/admin/test-data/batches/<id>`, `/admin/test-data/customers/<id>`): read-only (PostgreSQL itself refuses a write inside a `STABLE` function). It shows the rows per table, the orders, each customer profile
  with **Deleted** or **Stays** and why, each sign-in account with what happens to it (contact details masked), the money and loyalty points removed (revenue, direct costs, profit, points awarded and deducted),
  the number of audit entries that stay (and how many contain text staff typed), the delete protections that will be switched off for the transaction, and **every blocker** with its reason. A blocker closes the form.
* **The confirmation form** carries only the record id, the preview's **fingerprint** and the words typed (plus one acknowledgement when asked). The phrase to type comes from the database
  (`DELETE TEST CUSTOMER C-2611-00007`, `DELETE IMPORT 25 ORDERS 19 CUSTOMERS`). A record that does **not look synthetic** (phone not `+9745555xxxx`, email not on an `example.*` domain, or a linked sign-in account that is not)
  shows an extra acknowledgement and a different phrase (`DELETE NON-SYNTHETIC …`), because the database cannot know for certain that a record is test data.
* **After a deletion** the screen lists one true sentence per fact the database **verified** (it raises, and rolls everything back, when any is false): rows deleted per table, orders / profiles / accounts removed, the money and
  points removed, "every unrelated record and loyalty balance is identical", "no orphaned record", "the protections were switched back on", "the reporting totals add up (after = before − removed)".

## 4. The rules (what is deleted, what stays, what blocks)

Individual customer:

* A customer **created by, or part of, a historical import cannot be deleted alone** (`import_customer`): its orders and loyalty awards belong to the batch. Remove the batch.
* A sign-in account is deleted **only if** it is not a staff account, is not the account the owner is signed in with, and is linked to no other profile. Otherwise **only the link** goes and the account stays.
* A row of **another** customer that refers to a row being deleted (an order that refers to this customer's quotation; a loyalty entry of someone else that points at one of these orders; a payment of another order that reverses
  one of these payments) is an **outside reference**: it blocks the cleanup and names the table. It is never silently deleted and never orphaned.

Import batch:

* Only a **committed** batch has anything to remove (`batch_not_committed`).
* Profiles are deleted **only if the batch created them** (`private.historical_customers`) **and** nothing outside the batch uses them (no other import, no other loyalty entry, no non-imported order). A profile used by anything else **stays**; its imported orders and
  awards still go, and its balance after must equal its balance before minus exactly the removed awards.
* Blockers: `imported_points_redeemed` (a negative loyalty entry that is not part of the import exists for an affected customer: points were spent or deducted, removing the imported points would corrupt a balance),
  `imported_points_adjusted` (a later entry refers to an imported order), `kept_profile_has_account` (a profile that stays is linked to a sign-in account, so removing its orders would change what a signed-in customer sees),
  `account_not_exclusive` (a staff account, or an account that also belongs to another profile, is linked to a profile of the import).

Always: `unreviewed_table` (a table that refers to a listed table is not in the registry: a future migration cannot make the cleanup leave an orphan, it blocks it), `unreviewed_trigger` (a delete trigger that is not one of
the five reviewed guards), `outside_reference`, `account_in_use` (a sign-in account selected for deletion is still used by a staff row or by a profile outside the selection).

## 5. How a deletion runs (all inside ONE database transaction, by one function call)

1. **Guard:** the permission (owner, second factor, gateway session) and the enabled marker.
2. **One cleanup at a time, in the whole database:** `pg_try_advisory_xact_lock` that does **not** queue; a second cleanup is told "another cleanup is running".
3. **Writers kept out:** `lock table … in share row exclusive mode` on every table of the registry with a 5 second `lock_timeout` ("the database is busy; nothing was deleted").
4. **The impact is recomputed under the lock**, and refused if there are blockers, if the **fingerprint** differs from the one the person previewed (anything that changed since: the delete does nothing and asks for a new preview), if the
   extra acknowledgement is missing, or if the typed words do not match the database's own phrase.
5. **Snapshots:** trigger states, orphan counts per foreign key, a digest of every unrelated table (what is not selected), reporting totals, the balances of the profiles that stay.
6. **Delete** in the registry's order (children before parents), the foreign keys **enforced**; each step must remove **exactly** the number of rows the preview promised, otherwise everything rolls back. Then the guards are restored and proven restored.
7. **The sign-in accounts** are deleted with `delete from auth.users` (identities, sessions and tokens cascade natively).
8. **Verification** (any failure raises): no selected row is left; no new orphan; every unrelated table is identical; every profile that stays has balance after = balance before − removed awards; every reporting figure is after = before − removed.
9. **One audit entry** (`synthetic_cleanup.customer_deleted` / `…batch_deleted`) holding identifiers and counts only, written in the same transaction.

The registry (`private.synthetic_registry()`, 36 ordered steps) is the single list behind the counts, the fingerprint, the delete and the dependency checks, so they can never disagree. Its coverage is checked against the live schema
(`synthetic_coverage_gaps()`), against rows outside the selection that point inside it, and against the delete triggers present.

## 6. What "permanent deletion" means

| Thing | What happens | Can it be undone? |
| --- | --- | --- |
| **Database rows** | removed with `DELETE` inside the transaction; no recycle bin, no "deleted" flag; the identifiers (order references, customer codes) are never reused (sequences keep counting). | **No**, not from this website. The only way back is a restore from a database backup, if the hosted plan keeps one, or from the logical recovery export taken before stage 1 of the plan (a business-row export, **not** a backup). Check the project's backup settings before relying on a provider backup. |
| **Authentication users** | `auth.users` rows of the listed accounts, with their identities, sessions and refresh tokens, are deleted in the same transaction. The e-mail address becomes free to register again. A token already issued stays cryptographically valid until it expires, but it names an account that no longer exists and reaches nothing (no staff row, no customer link). Staff accounts, the account the owner is signed in with, and accounts linked to another profile are **never** deleted. | **No** (a new account would be a different user id). |
| **Stored files** | This project keeps **no file outside the database**: receipts and import attachments are `bytea` rows, deleted with their order or batch (the preview counts them: receipts and "import attachments (files stored in the database)"). On DEV `storage.buckets` and `storage.objects` are empty. The cleanup does not touch Supabase Storage. **If a future feature stores files in Storage, this tool would not remove them** (its dependency check sees tables, not buckets): review before relying on it. | **No.** |
| **Audit records** | **Never edited or removed** (the audit log is append-only and stays so). Earlier entries about the deleted records remain: identifiers, amounts, statuses; some also hold text a staff member typed (a reason, a file name), counted in the preview as "contain typed text". The cleanup adds **one** entry with identifiers and counts, no name, phone number or address. | Not applicable. |
| **Not transactional / outside the transaction** | Switching a trigger off and on is DDL, which makes the platform notify the API layer to reload its schema cache when the transaction commits (harmless). Sequences are not rolled back. The website's cache refresh runs after the database answered. If the connection drops after the commit the person may not see the success screen: previewing again shows the records gone, and repeating the delete is refused as "not found". | Not applicable. |

**Atomicity, stated precisely:** everything the cleanup does inside the database is all-or-nothing (one transaction; any failed check rolls everything back, including the audit entry). It is **not** atomic with anything outside the database
(the items in the last row above); nothing else is claimed.

## 7. Expected impact on DEV (computed on a local copy of the DEV baseline; **not** yet measured on DEV)

The numbers below come from a local PostgreSQL 16 with this repository's migrations and the repository's synthetic import file (the same file imported to DEV), plus the baseline the owner gave for DEV. The DEV preview, which is read-only,
is the real measurement; stage 4 of the plan compares it with this table before anything is deleted.

| | DEV before | Batch removal removes | DEV after (expected) |
| --- | --- | --- | --- |
| Orders | 27 (25 imported) | 25 | **2** (the website orders) |
| Customer profiles | 21 (19 historical) | 19 | **2** |
| Order items | 27 | 25 | 2 |
| Loyalty entries | 27 | 25 | 2 |
| Imported loyalty points | 10,632 | 10,632 | 0 (the website customers' balances unchanged) |
| Payments | 2 | 0 | 2 |
| Sign-in links | 2 | 0 | 2 |
| Reported revenue / direct costs / profit of the import | QAR 106,334 / 91,346 / 14,988 | −106,334 / −91,346 / −14,988 | the two website orders' own figures, unchanged |
| Rows in the batch scope | | **365 in 15 tables** (25 order items, 25 completion records, 50 cost revisions, 25 cost entries, 25 cost states, 25 loyalty-entry reasons, 25 import order records, 25 loyalty entries, 21 attachments, 36 import rows, 19 import groups, 19 provenance rows, 25 orders, 1 batch record, 19 profiles) | |
| Sign-in accounts deleted | | 0 on the local copy (none of the 19 profiles has an account); any account found on DEV that only a created profile uses is deleted with it and listed first | |
| Profiles that stay | | 0 on the local copy | |

**Read-only confirmation on the real DEV database** (counts only, no names or contact details; nothing was changed; taken while preparing this record) — the baseline above is exactly what DEV holds:
27 orders (25 imported, 2 website), 21 customers (19 created by the import, 2 website), 27 order items, 27 loyalty entries (imported points 10,632), 2 payments, 2 sign-in links, 3 sign-in accounts (1 staff),
1 committed import batch, 0 claim codes, 0 customer notes, 58 audit entries, `storage.buckets` and `storage.objects` empty, every trigger in its default state, and **none of the cleanup installed**.
What that means for the batch removal: **no blocker is expected.** The only negative loyalty entry belongs to a website customer, not to an imported profile; no imported order or imported profile has any
loyalty entry other than the import's own award; no sign-in link, claim code or note points at an imported profile; no website order belongs to an imported profile; and the one profile that does not match
the synthetic phone/e-mail pattern is a **website** customer outside the batch (so the batch asks for no extra acknowledgement; deleting that customer on its own would). The two website orders are the only
orders that remain, and their customers and the one sign-in link for each stay untouched.

On the real DEV database the preview may differ in exactly these ways, and says so: a profile of the import that was later linked to a sign-in account, given a claim code or a note (deleted with the profile: listed), used by another
import or an order that is not imported (the profile **stays**); points that were spent or adjusted after the import (**blocks**); a staff account linked to an imported profile (**blocks**); a profile that does not look synthetic (asks for the extra acknowledgement).

## 8. Tests

| File | Count | What it proves |
| --- | --- | --- |
| `synthetic-cleanup.db.test.mjs` | 67 | a real PostgreSQL 16 with the real migrations and the real import: **A** installation and isolation (attestation, installs disabled, security audit stays clean, previews STABLE, registry complete and ordered, uninstall) · **B** authorization (signed-in customers, anonymous, forged admin claims, ordinary staff, a deactivated staff member, the owner without the second factor, the service role, and the owner while the marker is disabled: every function refuses, nothing is deleted) · **C** previews are read only (every row of every table identical) and exact (equal to an independent count: 25 orders, QAR 106,334 / 91,346 / 14,988, 10,632 points) · **D** one customer (everything that belongs to them and nothing else, byte-for-byte; other customers' orders, payments, links and loyalty balances identical, measured independently; wrong phrase, stale fingerprint, missing acknowledgement; shared and staff accounts kept; the owner's own account kept; outside references block) · **E** one batch (exactly the batch; website orders, payments, links, unrelated balances untouched; reports add up; redeemed or adjusted points block; kept profiles; staff accounts block; two imports) · **F** repeats, stale previews, two cleanups at once, a busy writer · **G** atomicity (a failure after the deletes rolls back everything), guards restored, no orphans, no personal data left anywhere · **H** dependency failures (a new table, an unreviewed trigger, an outside reference block) · **I** a database built from the migrations only (what Production is) has none of it · **J** audit |
| `synthetic-cleanup.pages.db.test.mjs` | 21 | the real pages rendered over the database's own answers: closed (404) for each of the four gate reasons with the database never called; "Not available" for ordinary staff; the overview holds no deletion form; the preview numbers; the form carries only id and fingerprint and its button is disabled; a blocker closes the form; masked contact details; the extra acknowledgement; the entry points appear only with gate **and** permission |
| `synthetic-cleanup.layout.browser.test.mjs` | 30 (6 checks at each of 5 widths) | a real browser at 1280, 1024, 768, 390 and 360: nothing scrolls sideways (with every list opened), the form is last, the danger button and phrase box are whole and tall enough to tap and the button is disabled, a blocker is above the form, the acknowledgement precedes the phrase, links are tappable |
| `synthetic-cleanup-lib.test.mjs` | 20 | the website's pure rules: the gate (every closed reason, never on Production), the form reader, the delete button's rule, what the screen says after a deletion |
| `synthetic-cleanup.static.test.mjs` | 27 | no migration mentions the tool; the scripts keep their guards; the gateway statements; the actions check gate and permission before the database; no table name or `where` in the website; the env example names only |
| `mutation/run-synthetic-cleanup-mutations.mjs` | 65 breaks (40 in the SQL, 25 in the website; 11 added by PLAT-0010): **65 of 65 caught** | deliberately breaks one safety rule at a time in a copy of the tree and requires a suite to fail |

The database suite also holds **three fault-injection tests**: inside a rolled-back transaction the registry is patched to over-delete a kept profile's loyalty, a rewrite rule silently skips a delete, and a reporting helper is made to drift. The executor's own verification must refuse each one with its own message and roll everything back (they are the only tests that reach those second-line checks, because with a correct registry they can never fire).

**Mutation check, honestly reported:** the first run caught 50 of 54. The four survivors were examined, not ignored. S15 (the "account you are signed in with" rule) is an *equivalent mutant* on its own: the acting user always holds a staff row, which another rule already protects, so the rule is a second line that can only be exercised together with the staff rule (it is now mutated together with it). S28, S30 and S31 are second-line checks inside the executor that fire only when the registry itself has a bug: the three fault-injection tests were added for them. Re-run: 54 of 54.

Three existing tests were **adjusted, not weakened**, because they compare the gateway's statements with the migrations, and these five functions are deliberately in no migration: `static.test.mjs` (the client-import allowlist gained exactly the two new modules, and the "defined by a migration" rule gained an exception that names exactly the five functions, proves no migration defines them and proves the DEV-only script does), and `gateway-outcomes.db.test.mjs` (the classification check skips exactly those five, and asserts that a migrations-only database has none of them). The compat lists (`compat.*`) gained the five statements.

## 9. Decisions worth a second look

1. **Outside the migrations, on purpose.** Putting this in a migration would mean Production receives it at its next release. The cost is that installing is a manual step with an attestation and a record in the run notes.
2. **Triggers are switched off by name, not with `session_replication_role`.** The hosted role cannot set it, and it would also switch off foreign keys, which are the cleanup's safety net against a missed dependency.
3. **Non-synthetic-looking records are not blocked, they need a second acknowledgement.** The database cannot prove a record is a test (one website customer on DEV does not match the synthetic phone/e-mail pattern). A hard block would make the tool useless on DEV; a silent pass would be unsafe.
4. **The website gate and the database gate are independent.** Either one closing stops the tool; neither is a substitute for the other.
5. **Only a committed import can be removed with this tool.** A staged import is discarded in the import wizard.

## 10. PLAT-0010: Select and Delete on the Customers and Orders pages

Status: implemented locally on `claude/plat-0010-integrated-deletion` (from the approved `4633d1d`); **nothing is applied to a hosted database, pushed, deployed or deleted.** The Test data pages and the two
original deletions (one customer, one whole import) are unchanged and keep working; this adds the everyday way to do it, where the records are.

### 10.1 What the owner gets

* **Customers page and Orders page** (owner only, only while the cleanup is switched on, only on the synthetic DEV database; anywhere else both pages are byte-for-byte what they were):
  a **delete icon** on every row, a **Select** button next to *New customer* / *New order*.
* **Select mode:** a box on every row (the delete icons give way), a bar with the counter, **Select all on this page (N)**, **Select all N matching**, **Deselect all**, a red **Delete selected (n)** and **Exit selection**. On a phone the
  bar is a normal block and a compact strip with the count and the red button stays at the bottom of the screen.
* **A confirmation dialog** for one record and for a selection, the same dialog: it first asks the database what would happen and shows it (orders, customer profiles deleted and kept, payments, reported revenue, direct costs, profit, loyalty
  points and the new balance of every profile that stays, sign-in accounts, the part of a historical import that leaves and the part that stays, every order with the ones that go *with their customer* marked, every table's row count) and
  anything that **blocks**. Then the typed words (the database chooses them: `DELETE ORDER O-2611-00003`, `DELETE CUSTOMER C-2611-00004`, `DELETE 4 ORDERS 2 CUSTOMERS`, with `NON-SYNTHETIC` and an extra acknowledgement for a record that does not
  look like test data). The words, the acknowledgement and the red button stay pinned at the bottom of the dialog. Escape, Cancel and closing delete nothing.
* **Predictable selection:** changing the page or the sort keeps what is ticked (the counter says how many are on the page you are looking at); a new search reloads the page and clears it; a changed filter clears it and says so;
  a reload clears it (ids live in memory only, so a selection can never come back unseen; only "Select mode is on" is remembered). **Select all on this page** and **Select all N matching** are two different buttons with their numbers.
  "Select all N matching" fetches the ids of the records the list shows (through the page's own database function, page by page) and keeps them as an explicit list; more than **500** is refused with the number and a hint to narrow the search.
* After a deletion the lists, totals, reports, loyalty balances and the import detail are refreshed (every list path is revalidated and the page re-renders).

### 10.2 What a selection deletes (and keeps)

One combined plan for any mix of customers and orders, de-duplicated first (a record shared by two selected items is counted once), **all or none**.

| Selected | Deleted | Stays |
| --- | --- | --- |
| a **customer** | the profile, **all of its orders** (listed, never hidden) and everything that belongs to them, its own loyalty entries, claim codes, notes, quotations, sign-in links; its sign-in account only when nothing else uses it (never staff, never the account in use) | everything else |
| an **order** | the order, its items, costs and cost revisions, payments and their internal details, receipts, notes, tracking, discounts, status history, completion record, the saved request keys, **the loyalty entries recorded against it** (an award, a redemption, and entries that reverse them), and, for an imported order, its provenance row, its import row and that row's attachments | **the customer profile and every other order, payment, note and detail of that profile**; the profile's points balance moves by exactly the entries removed |
| an **imported customer** | as for a customer, plus its import groups (and groups merged into them), their rows, orders, awards and the provenance of the customer | **the import itself**: its batch record, decisions, other rows, groups, orders, customers, attachments and provenance |

Blockers (nothing at all is deleted if there is one): an outside reference (a record not in the selection still refers to one that would go: for example another customer's loyalty entry that points at a selected order), an unreviewed table
or delete trigger, a profile that stays whose balance would become negative, a selection of more than 500 customers or 500 orders, a record that no longer exists. A profile that stays and is linked to a sign-in account is a **warning**, not a
blocker (the order will no longer appear in that customer's account), and so is "points were spent elsewhere".

### 10.3 How it is built

* **One executor.** `private.synthetic_run(kind, target, customers, orders, fingerprint, confirm, ack)` is the original executor, generalised: the same advisory lock, table locks, recompute under the lock, fingerprint, phrase and acknowledgement
  checks, allowlisted guard switch-off, exact row count per registry step, FK enforcement, guard restoration, verification and audit. `private.synthetic_execute(...)` (customer, batch) is now a thin wrapper, so the original deletions are the same
  code path. `private.synthetic_plan_selection(customers, orders)` is the new planner; `admin.synthetic_selection_preview` (STABLE) and `admin.synthetic_selection_delete` are the two new staff functions (owner, second factor, marker).
* **Partial import removal needs no new tables:** the registry (still 36 steps, same order) learned that the import tables can be matched by the orders and customers being deleted *or* by the whole batch (`batch_id = $4 or ...`). A full-batch
  deletion therefore matches exactly the rows it always matched.
* **Two new verifications:** a digest of **every row of every registry table that is not being deleted**, before and after (this is what proves the rest of an import, the other orders of a profile that stays and every other record are
  unchanged), and a digest of the profiles that stay (their own rows are untouched; only the points balance moves, by exactly the entries removed).
* **Audit:** one entry, `synthetic_cleanup.selection_deleted`, entity `selection`, identifiers and counts only (which imports were touched, by id, with counts; no name, phone, address or file label).
* **Website:** two fixed gateway statements (`synthetic_selection_preview/delete`, ids as bound `uuid[]` parameters; the delete is a write call and never replayed), three server actions behind the same `requireStaff` -> gate -> permission order
  (`previewSelectionAction`, `resolveMatchingAction`, `deleteSelectionAction`), `deletion-controls.ts` (the pages draw the controls only if the gate, the permission **and** the database status say yes, including `selection: true` so an install from before
  PLAT-0010 simply shows nothing), and client components that can reach only the actions (the boxes, icons and bar only open the dialog; only the dialog's own form submits).

### 10.4 Releasing it to DEV Preview (each step needs the owner's separate authorization; none is part of this change)

1. Push `claude/plat-0010-integrated-deletion`; CI runs the new suites. The Preview of that branch needs the two `SYNTHETIC_CLEANUP_*` variables scoped to that branch (they are scoped to `claude/plat-0004-order-hardening` today).
2. On the synthetic DEV database, **re-install** the upgraded `install.sql` (one transaction, with the attestation). It is a **replacement**, not a migration: it re-creates the functions (the original five admin functions are unchanged), keeps the
   marker, the permission and every audit entry, and installs **disabled**; the in-transaction self-checks must pass. Compare the function-body digests with the reviewed ones (the 21 originals; the changed ones are `synthetic_registry`,
   `synthetic_execute`, `synthetic_cleanup_status`; the new ones are `synthetic_run`, `synthetic_plan_selection`, `synthetic_remainder_digest`, `admin.synthetic_selection_preview`, `admin.synthetic_selection_delete`).
3. `enable.sql` for the window, test on the Customers and Orders pages, `disable.sql` when done.

#### Updating the installed PLAT-0009 functions, and the simplest way back (rehearsed on a throw-away PostgreSQL 17.12, never on DEV)

*What the update is.* Applying the PLAT-0010 `install.sql` over the PLAT-0009 one changes **functions only**: 18 of the 21 installed functions are byte-identical, 3 are replaced (`private.synthetic_registry`, `private.synthetic_execute`,
`admin.synthetic_cleanup_status`, with unchanged signatures) and 5 are added (`private.synthetic_run`, `private.synthetic_plan_selection`, `private.synthetic_remainder_digest`, `admin.synthetic_selection_preview`,
`admin.synthetic_selection_delete`). The only row it touches is the marker's own `changed_at` (and `enabled` is set to false: it is already false). It inserts the permission and its owner grant with `on conflict do nothing`, which
already exist. No business record, audit entry, sign-in account or database privilege other than those of the five new functions is touched; the new functions are closed to `anon` and `service_role` and open to the staff gateway.
It runs in one transaction, so a failure part-way leaves DEV exactly as it was.

*What was checked on the rehearsal database* (20 checks, all passing): the PLAT-0009 function bodies built from the approved installer are **identical (md5 of `pg_get_functiondef`) to what the hosted DEV database held when this was prepared**, so DEV
is exactly the reviewed state; after the update no row of any table differs except the marker row; the update leaves the cleanup disabled; a deliberately failed update leaves the 21 functions untouched; the permission rows are identical.

*The way back* (no backup application is needed, because nothing but functions changes; the previous installation is in git as commit `4633d1d`). In one transaction on the same database, with the same attestation:

```sql
begin;
select set_config('m1.install_synthetic_cleanup', 'this-is-the-synthetic-dev-database', true);
-- the whole PLAT-0009 installer:  git show 4633d1d:supabase/dev-only/synthetic-cleanup/install.sql
drop function admin.synthetic_selection_delete(uuid[], uuid[], text, text, boolean);
drop function admin.synthetic_selection_preview(uuid[], uuid[]);
drop function private.synthetic_run(text, uuid, uuid[], uuid[], text, text, boolean);
drop function private.synthetic_plan_selection(uuid[], uuid[]);
drop function private.synthetic_remainder_digest(uuid[], uuid[], uuid[], uuid, uuid[]);
commit;
```

Rehearsed: after it, all 21 functions equal the PLAT-0009 ones again (none extra), no row differs from before the update except the marker row, and the cleanup is disabled. `uninstall.sql` remains the way to remove everything.
Before updating DEV, take the same read-only function digests (`md5(pg_get_functiondef(oid))` of the `synthetic%` functions in `admin` and `private`) as the "before" record, and compare after.

### 10.5 Tests

| File | Count | What it proves |
| --- | --- | --- |
| `synthetic-cleanup.selection.db.test.mjs` | 60 | PostgreSQL 17, the independent row-hash oracle: **A** installation, **B** authorization (every refused caller, the marker), **C** previews read only, deterministic, strict, **D** one order of a customer who stays (rows exact, loyalty award and redemption, balance, payments, other orders untouched, negative-balance blocker), **E** one customer equals the original deletion row for row, **F** partial historical imports (an imported customer, an imported order, attachments, an existing profile that took part in an import, the rest of the import untouched, whole-import deletion afterwards, the original batch tool unchanged), **G** bulk (combined plan, counted once, independent financial reconciliation, balances), **H** all or none (a blocker deletes nothing), stale previews, words, acknowledgement, **I** four fault injections (a failure after the deletes, a side effect on a profile that stays, an unreviewed trigger, a silently skipped delete, a bystander), guards restored, no orphans, audit without personal data |
| `synthetic-cleanup.selection.pages.db.test.mjs` | 17 | the real pages and server actions over the real database: controls drawn only for the owner with the gate open and the cleanup installed and on (byte-identical pages otherwise), every action refuses before a database call when the gate is closed or the person is not the owner, "select all matching" returns exactly the ids the list shows, the deletion takes only ids, fingerprint and words |
| `synthetic-cleanup.selection.browser.test.mjs` | 16 | Chromium runs the real page code and client components, answered by the real database: select mode, counter, this page vs all matching, selection kept across page and sort and cleared by a changed filter or search, single and bulk deletion through the dialog, a blocker, a customer with its orders, an imported customer leaving its import, a phone (390): nothing sideways, targets tall enough, the confirm button on screen |
| `synthetic-cleanup.selection.static.test.mjs` | 15 | no migration mentions the new functions, the registry is still 36 tables, grants, the gateway statements, the actions' order of checks, the pages draw controls only when allowed, the client components reach only the actions |
| `selection-lib.test.mjs` | 11 | the pure rules: id cleaning, the 500 limit, the scope key, the words, the deletion form reader |

Existing tests were **adjusted, not weakened**: the status answer now also says `selection: true`; the executor's static checks now read `synthetic_run` (the shared executor) and gained the new tokens; the DEV-only function list and the client-import
allowlist gained exactly the new functions and the one pure `selection` module.

The PLAT-0010 mutations (`P01`..`P12`, `P07` was dropped as a pure duplicate of the exact per-step row counts) break one rule each in a copy of the tree. Two of the deletion-time checks are
deliberately **layered** (the comparison of every row that stays, plus a check of its own for the profile or its points): removing one layer alone cannot be noticed by any test, by design, so
`P03` and `P04` remove both layers of the same guarantee and the tests must fail. The first run of the new mutations found five rules that no test noticed; each now has a test (a side effect
on an unrelated staff note, on another order's loyalty entry, the spent-elsewhere warning, a list that changes while "all matching" is read), and all of them are caught.

### 10.6 Limitations (said plainly)

* The committed report of a historical import (`result`, "what the commit did") is a snapshot and is **not rewritten** by a partial removal; the import's rows, groups, orders and customers shown on its page are live and correct. The removal is in the audit log.
* One deletion is capped at 500 customers and 500 orders and, like every staff call, at the gateway's 10 s statement limit; a larger or slower one is refused or cancelled **whole**, never partly done.
* Permanent deletion is for synthetic test data only. It is not an operational cancellation, refund or correction; real business records need those workflows, which do not exist yet and are out of scope.
* Sign-in sessions already issued to a deleted account stay valid until they expire (they reach nothing), exactly as for the original tool.

## 11. PLAT-0011: refunds

The registry gained refund steps (refund items, details, events, loyalty links, import provenance and the refunds themselves; steps 22 to 26 and 75). Refund ids ride in the existing planner parameters, so no function signature changed and the installer still contains no `drop`. A deletion removes the refunds of what it deletes, in the right order, keeps the totals and the audit honest, and never touches an unrelated unallocated historical refund. Tested in `synthetic-cleanup.refunds.db.test.mjs`.
