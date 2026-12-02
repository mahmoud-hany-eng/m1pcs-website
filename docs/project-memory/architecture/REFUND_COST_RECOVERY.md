# Refund cost recovery (PLAT-0011, recoverable product cost)

Status: implemented on the PLAT-0011 branch and released to the synthetic DEV project only (database, DEV-only cleanup functions and the Preview website). Production and the `main` and `claude-dev` branches are untouched. Owner only: nobody else can see, record or change a refund or a recovered cost, and a customer can never see any of it.

[REFUNDS.md](REFUNDS.md) describes the refunds themselves. This page adds the **recoverable product cost**: what part of an order's recorded direct cost came back to the business when a refund was made.

## 1. The rule in one paragraph

When the owner records a refund they may state the **recoverable product cost (QAR)**: any amount from 0 upward, up to the direct cost still recoverable on that order. It is the owner's own figure and is **never assumed**: not from the refund amount, not from the order's cost, not from a default. **Empty is "not stated"; 0 is an answer** ("nothing was recovered": a free product, nothing returned, or no value left). A recovery reduces **direct costs** in the reports, a refund reduces **revenue**, and the profit falls by **refund minus recovery**. Nothing is restocked and no returned component is assumed to be resold. The original order, its payments and its cost entries are never changed: the recovery is its own record, next to the refund.

## 2. The accounting, with the three worked examples

An order of QAR 3,390 with QAR 2,900 of recorded direct cost (profit 490). All figures are whole minor units (integers); the database does the arithmetic.

| | Refund | Recovered cost | Net revenue | Adjusted direct costs | Adjusted profit | Profit reduction |
|---|---|---|---|---|---|---|
| A | 220 | 170 | 3,170 | 2,730 | 440 | 50 |
| B | 220 | 0 | 3,170 | 2,900 | 270 | 220 |
| C (full refund) | 3,390 | 2,900 | 0 | 0 | 0 | 490 |

* net revenue = recognised revenue − confirmed refunds that reduce revenue;
* adjusted direct costs = recorded direct costs − recognised recoveries;
* adjusted profit = net revenue − adjusted direct costs; **profit reduction = refunds − recoveries** (it is negative when the recovery is larger than the refund: there is deliberately **no** rule that a recovery must be smaller than the refund).

A refund on an order with **no recorded cost** does not move profit (like its revenue, a missing cost is never counted as zero), and its recovery can only be 0 or not stated. A refund that belongs to **no order** (an unallocated historical refund) always reduces profit, because nothing shows which cost it reverses; its recovery above 0 is credited only after the owner **verifies** it (section 6).

## 3. Where it lives

| Object | Contents |
|---|---|
| `private.refund_cost_recoveries` | one row per refund: `amount_minor` (NULL = not stated, 0 = nothing recovered, never negative, at most QAR 100,000,000), the order it reverses, an optional effective date, basis (`owner_entered`, `imported_file`, `import_review`), whether the owner verified it, a note, a revision number. Row level security on, no policy, no grant to any API role; cannot be truncated. |
| `admin.record_refund_recovery(refund, amount, date, note, key)` | records or corrects a recovery later (keyed: a retry never records twice). |
| `admin.create_refund(… , p_recovery_minor)` and `admin.confirm_refund(… , p_recovery_minor, p_recovery_set, key)` | the refund form and the confirmation carry the field. |
| `admin.hist_set_refund_recovery(batch, row, choice, amount)` | the owner's decision about one refund row of a historical import. |
| `order_costs_recovery_guard` (trigger) | a cost entry may not be voided or lowered below what refunds have recovered. |

The old 13-argument `create_refund` and 6-argument `confirm_refund` are kept as wrappers that state **no** recovery, so the website that was already deployed keeps working while the database is ahead (expand first, website second). Nothing existing is dropped or rewritten: the two migrations add one table, one trigger and functions, and only **widen** three constraints (the refund event kinds, the keyed operations and the import decisions). `refunds.recovery.static.test.mjs` pins this.

## 4. Validation

* a recovery is an integer number of minor units, from 0 up to the cost **still recoverable** on the order: the recorded direct cost (actual and estimated) minus what other refunds on the order already recovered or hold as a proposal;
* the order row is locked while it is checked, so two simultaneous requests can never pass the cost together (proved with two parallel requests);
* exactly the recorded cost is accepted; one minor unit more is refused with a sentence that names the figures;
* an order whose revenue was never recognised (cancelled, only a deposit) can only take 0;
* no recovery is ever compared with the refund amount.

## 5. Lifecycle

| Event | Effect on the recovery |
|---|---|
| refund recorded **pending** | the recovery is a **proposal**: it counts for nothing in the reports |
| refund **confirmed** | it counts, in the month of the refund (or its own date, if the owner dated it) |
| confirm form changed | the owner may confirm, change (an amount, 0, or empty) or leave the proposal as shown |
| refund **cancelled** or **failed** | the recovery stops counting; the row stays as history |
| confirmed refund **corrected** (withdrawn as recorded in error) | the recovery stops counting; reports return to what they were |
| a recovery **recorded or corrected later** | a new revision; the earlier figure stays in the refund's history with the reason |

Every step is a line in the refund's own history (`cost_recovery`: recorded, changed, released) and in the audit log.

## 6. Historical CSV import

* The importer reads the recovery from a **dedicated column only** (`Recoverable Product Cost`, also `Recoverable Cost`, `Recovered Cost`, `Cost Recovered`, …). The ordinary **Cost** column is never read as a recovery. A blank cell means the file does not say; **0** is a stated zero; a negative or unreadable value makes the row one to correct. A sale row with a value ignores it and says so.
* **The owner decides every refund row on the review screen** (an amount, 0, or "not stated"); the file's value is only the starting point. Until each refund row is decided the import is blocked.
* Each recovery is checked against the cost it lands on, with the earlier rows of the same file already counted, so two rows cannot pass one sale's cost together.
* A refund that belongs to **no order** with a recovery above 0 needs the owner's **verification** ("this reverses a cost that is in my reports"); a changed amount must be verified again. Until then nothing is credited.
* The commit stores the recoveries atomically with the refunds (dry run, replay and double click behave as before) and the commit figures include the recovered cost the owner saw: if it changed, the import is refused.
* **Duplicate protection does not depend on recovery (migration 20261203120000).** A refund row's identity is who, when, how much and the reference (`rf1`), numbered by occurrence, whether or not the file states a recovery (0 included). A refund already imported is therefore never recorded again when a later file adds or changes its recovery: the row is skipped as already imported and the review shows a warning when the file's recovery differs from the recorded one, or when the match rests on customer, date and amount alone (no reference). Nothing is changed by the file; use *Record recovery* on the refund. Identical refund lines inside one file stay separate refunds (occurrence numbering). The importer (`refundCanonical`) and the database (`hist_signatures`, `hist_refresh`) compute the same identity.

### The 490-versus-120 discrepancy

The preview of an import used to show the adjusted profit of a sale of 3,390 (cost 2,900) with a refund of 370 as **490** (the profit before the refund) while the monthly report said **120**. The preview did not subtract the refund from profit. It now uses the one definition of the reports: **adjusted profit = gross − refunds that count against profit − original costs + recognised recoveries**. For that file it is **120 with nothing recovered and 290 with 170 recovered**, in the preview, in the committed result and in the month's report (`refunds.recovery.import.db.test.mjs` checks all three are the same figure).

## 7. Reports and screens (staff only)

Everything is computed by the database from the same functions, so every screen agrees.

* **Refund form**: the field "Recoverable product cost (QAR)" (empty), the sentence about zero, the order's recorded cost, what is still recoverable, and the no-restock sentence; what the figures would be afterwards.
* **Refund page**: the recovery (Not stated is never shown as QAR 0.00), the order's figures after it, the forms to confirm or to record/correct it, and its history.
* **Order page**: net revenue after refunds, recorded direct costs, recovered product cost, adjusted direct costs, adjusted profit, profit reduction; each refund's recovery.
* **Customer page (staff)**, the **Refunds tab**, the **Overview**, the **monthly financial report** (by the recovery's effective date, not the sale's month) and the **import review and report**.

The customer's own order page, refund receipt and every customer-readable table carry **no cost and no recovery** (the ledger has no grant to any API role; `refunds.recovery.static.test.mjs` and `refunds.recovery.pages.db.test.mjs` check it).

## 8. Synthetic cleanup (DEV only)

`supabase/dev-only/synthetic-cleanup/install.sql` registers `private.refund_cost_recoveries` (step 27, before the refunds and the cost entries), reviews the new cost-side trigger, and makes the financial summaries recovery-aware (`recovered_minor`, `adjusted_direct_cost_minor`, `profit_after_refunds_minor`, refunds in profit). A deleted order or import batch takes its recoveries with it and the preview promises them; unrelated recoveries are untouched (`synthetic-cleanup.refunds.db.test.mjs`, section F). It is still not a migration, still disabled until the owner switches it on, and the marker was not changed by this release.

## 9. Tests

* `refunds.recovery.db.test.mjs` (19): the three examples, zero versus blank, the cap, lifecycle, repeats, races, permissions, the old statements, reports, confidentiality;
* `refunds.recovery.import.db.test.mjs` (10): the owner's decision, 490 versus 120, the file's column, the cap, the commit, unallocated verification, duplicates;
* `refunds.recovery.pages.db.test.mjs` (15): the screens, rendered for real; `refunds-lib` and `refunds-import-lib` (pure rules and the CSV column); `refunds.recovery.static.test.mjs` (14); the refund browser layout tests at 390 / 768 / 1024 / 1280 px; and the older suites with their pins updated (never weakened).

## 10. Release record (synthetic DEV project)

The two migrations are in the repository as `20261202120000_refund_recovery_schema.sql` and `20261202120100_refund_recovery_functions.sql`. On the hosted DEV project they were applied in one verified transaction (the cleanup marker disabled, a starting fingerprint equal to the rehearsed one, a whole-file SHA-256 check of each file, existing data and permissions unchanged, security audits clean) and are recorded in `supabase_migrations.schema_migrations` as versions `20261201192505` (`refund_recovery_schema`, SHA-256 `b758e44c…14239`) and `20261201192506` (`refund_recovery_functions`, SHA-256 `558437df…ea92a`). The statements recorded there are byte-identical to the files in the repository. As for the earlier refund pair (repository `20261201120000` / `20261201120100`, hosted `20261201110544` / `20261201110545`), the hosted version numbers differ from the file names because the project records the time of application.

**Recovery of the work after a container loss.** The sandbox that built and rehearsed this release was replaced after the hosted migration was applied. The repository branch and the hosted database were intact; the local rehearsal material, the tests and the documentation had to be rebuilt. The migration files were rebuilt from the hosted migration history (proved byte-identical by SHA-256, not by eye), and the website, the tests and this page were rewritten and re-verified on PostgreSQL 17.12.

## 11. Limits, stated plainly

* A recovery is the owner's statement; the system checks it against the recorded cost but cannot know whether a product really came back.
* An unallocated refund's recovery relies on the owner's verification.
* A refund imported **before** this release has no recovery stated; it reads "Not stated" and credits nothing until the owner records one on its refund page.
* Correcting a refund **row** of an import (the "It is a refund…" form) clears that row's recovery decision: the owner decides it again.
* There is no automatic restock and no stock record in this system.
* Production, `main` and `claude-dev` are not changed by this release; it is DEV only.
