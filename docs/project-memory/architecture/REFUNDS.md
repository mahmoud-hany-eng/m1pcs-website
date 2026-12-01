# Refunds (PLAT-0011)

> **Cost recovery.** What part of the order's direct cost came back with a refund (the *recoverable product cost*), how it changes direct costs and profit, how the historical import states it, and how the 490-versus-120 import discrepancy was fixed are in [REFUND_COST_RECOVERY.md](REFUND_COST_RECOVERY.md). Where this page says a refund never changes a cost, read it as: a refund never changes a cost **entry**; a recovery is a separate, traceable record that reduces the direct cost in the reports.

Status: implemented on the PLAT-0011 branch and released to the synthetic DEV project only. Production is untouched. Owner only: nobody else can see or record a refund.

This page is the single description of how a refund is recorded, what it does to orders, payments, revenue, profit and loyalty points, how the historical CSV import brings refund rows in, and what the owner still has to decide. Money is always an integer in QAR minor units (1/100 QAR); dates are Qatar calendar days.

## 1. What a refund is here

A refund is **a record of money returned to a customer**. It is **not** a payment reversal and **not** a transfer.

* *Recording a refund never sends money.* Cash, Fawran, bank transfer and card refunds are made outside the system. The screens say so in words next to every Record button, and a refund the owner records as "not returned yet" stays **pending** until the owner confirms it.
* *A payment reversal* (existing feature) is for a payment **recorded by mistake**: it brings the order's balance back. A refund is for money genuinely given back after the sale. The two never double-deduct: `orders.amount_paid_minor` and the payment ledger are **not touched** by a refund; the amount held after refunds is shown as `paid - confirmed refunds`.
* *A price reduction on an order that has not been paid is not a refund.* Nothing was paid, so there is nothing to give back (use a discount or a correction).

## 2. Data model (additive; nothing existing is changed or removed)

| Table | Contents | Who can read |
|---|---|---|
| `public.order_refunds` | the refund: reference `RF-YYMM-NNNNN`, order, customer, allocation (`order` or `unallocated`), source (`staff` or `historical_import`), status, scope (`full` or `partial`), amount, method, refund date, whether it reduces revenue, the processor's reference, timestamps | owner (staff policy); a customer sees only their own order's refunds that are `pending` or `confirmed` (row level security) |
| `public.order_refund_items` | optional item lines the refund documents (quantity of an order item) | owner only |
| `private.order_refund_details` | reason, internal notes, who requested and who confirmed | owner only (never a customer) |
| `private.order_refund_events` | append-only history of every step (requested, confirmed, cancelled, failed, corrected, allocated, imported, loyalty decisions) | owner only; cannot be updated, deleted or truncated |
| `private.refund_loyalty` | the loyalty decision of a refund (status, points) | owner only |
| `private.refund_import_provenance` | which import batch and row a refund came from | owner only |

Permissions: `refunds.read` and `refunds.manage`, granted to the **owner role only**. No other role receives them and the migration asserts that.

Status: `pending` (recorded, money not yet returned) -> `confirmed` (the owner states it was returned) or `cancelled` / `failed` (it did not happen). A confirmed refund recorded in error becomes `corrected` (withdrawn from the books; **this does not reverse a transfer**). A confirmed refund is never edited or deleted.

## 3. When a refund can be recorded, and how much

* A **completed** order (revenue recognised, completion date verified): the ceiling is **what was paid**, minus every pending and confirmed refund. A refund reduces revenue.
* A **cancelled order that was paid** (a deposit given back): the ceiling is what was paid; no revenue was ever recognised, so revenue is **not** reduced (`revenue_effect = false`).
* A **historical order** (imported): there are no payment records by design, so the ceiling is the **revenue the owner attested** on import. A payment is never fabricated.
* Anything else (not completed, nothing paid, already fully refunded) is refused with the reason in words.
* A revenue-reducing refund can also never exceed the order's recognised revenue.
* Concurrency and repeats: the order row is locked while a refund is recorded, so two simultaneous requests cannot both succeed; every write carries an idempotency key (a double click or a retry returns the original); the form carries the figure of refunds it was drawn from (`expected_active_minor`) and a stale form is refused with both figures.

## 4. What the owner sees

* **Orders list:** a refund state badge on each order (`Partially refunded`, `Fully refunded`, `Refund pending`) and a **Refund** action on every order that can still be refunded. Select mode, deletion controls, filters, sort and paging are unchanged.
* **Order page:** a prominent **Issue refund** button, the refund history of the order (reference, amount, date, method, status, loyalty), and the money figures.
* **Refund form (`/admin/orders/<id>/refund`):** order amount, total paid, previous refunds, what is still refundable, full or partial, optional item selection (documentation only: it does not restock or change any cost), custom amount, reason, internal notes, refund date, method (cash, Fawran, bank transfer, card, other), reference, a **financial impact preview** and a **loyalty impact preview** computed by the database, the sentence that recording moves no money, and a required acknowledgement.
* **Refund page (`/admin/refunds/<id>`):** the status and its meaning, confirm / cancel for a pending refund, a typed-confirmation correction for a confirmed one, the loyalty decision, the history, and the PDF.
* **Payments, Refunds tab (`/admin/payments?tab=refunds`):** search by refund, order or customer; filters by status, method, full or partial, dates and "unallocated"; totals for the filter; every row links to the refund and its receipt.
* **Customer page:** the customer's refunds, total refunded, and net spending after refunds.
* **Refund PDF:** a "Refund receipt" for money returned, a "Refund record (pending)" while it is only recorded (it says in words that the money has **not** been returned). Both say they are **not a tax invoice and not a credit note**: the business has not configured the details such a document needs.

## 5. Financial reporting (see also [FINANCIAL_REPORTING.md](FINANCIAL_REPORTING.md))

* **Gross revenue** = revenue recognised on orders completed in the period (unchanged). **Refunds** = confirmed refunds **by their refund date**. **Net revenue** = gross - refunds.
* Profit and margin are computed on net revenue; **direct costs are never reduced** by a refund (the owner's example: order QAR 3,390, partial refund QAR 220, costs QAR 2,900 -> net revenue QAR 3,170 and profit QAR 270, **not** 490).
* A refund counts in the month it is returned and never rewrites the completion month (OQ-0044's recommendation), so a closed month does not move. Pending refunds are shown beside net revenue, never subtracted. Unallocated historical refunds count in revenue figures, never in order profit (they have no order).
* Refund count and refund rate (by value) are shown, and lifetime and monthly totals reconcile.
* The report with refunds is shown **only when there is refund activity**: with none, every screen reads exactly as before.

Surfaces updated: the owner's Overview, the Orders financial report (and its monthly table), the customer page, the Payments page, the historical import preview and report. The system has no spreadsheet export of financial data today (the PDFs are the only documents), so none was changed or added; the report functions themselves are the single source for every screen.

## 6. Loyalty points

The owner's rule on returns (OQ-0009) and negative balances (OQ-0010) is still **open**, so the system invents nothing:

* Points are **never** taken back silently. Every refund shows a **preview** and the owner chooses to apply it or leave the points unchanged.
* The only arithmetic is the one the system already has for earning (points are floor-rounded): entitlement = `floor(points earned x (revenue - refunds) / revenue)`; the points to take back are the earned points less the entitlement, less what earlier refunds of the order already took back. No new rate, no rounding up.
* A balance **may not go negative** (the existing ledger rule). If the customer already spent the points the adjustment is **blocked** with an explicit message; the refund itself stands.
* The adjustment is an audited `adjustment` ledger entry with a reason and the refund reference. A correction of the refund gives the points back the same way.
* A historical refund imported without loyalty information defaults to `pending_review`; an unallocated refund is `not_applicable` (no customer). Neither changes a points balance on its own.

## 7. Historical import: refund rows (see also [HISTORICAL_IMPORT.md](HISTORICAL_IMPORT.md))

The wizard used to refuse a refund row with "The revenue is missing." That is fixed: a row the file **explicitly marks as a refund** is read as a refund with a valid refund amount and no sales revenue. A normal sale still needs its revenue.

* **Only explicit indicators** make a row a refund: a non-zero amount in a **Refund** column; a **Type** or **Status** cell that is exactly a refund word (Refund, Refunded, Returned, Return); or the owner's own rule (a column and the text that marks a refund there, chosen on the upload form). A negative number, an expense, a missing revenue or the word "refund" inside a note are never taken as a refund.
* **The amount** is read from the refund column, or - when the file marks the row but has no refund column - from the one column that holds an amount; if two columns disagree the row is marked invalid with the reason until the owner chooses where the amount is. Integer minor units only.
* **Link to an order** only on an unambiguous reference (an exact order reference in the row). Otherwise the owner chooses among the sales that could be the original one (same phone and, in the file, the same name) or leaves it **unallocated**. A refund is **never** linked by customer name alone, and nothing is fabricated (no order, payment or customer) to make a link possible.
* **Review screen:** Sales, Full refunds, Partial refunds, Unallocated historical refunds, Existing duplicates and Rows needing a decision, plus gross sales revenue, total refunds, net revenue, direct costs and adjusted profit. Dry-run ("Check without importing") and duplicate protection are kept; an already-imported or near-identical refund is flagged.
* **Commit:** refunds are imported as **confirmed** historical refunds on the date in the file (method `other`, provenance recorded) after the owner confirms they were really returned and types the confirmation phrase (`IMPORT n ORDERS AND m REFUNDS`). The import moves no money and changes no payment or loyalty balance.
* **Later allocation** of an unallocated refund to an order does not double-count it (it is the same refund).

## 8. The customer's own view

A signed-in customer sees, on their order page, the refunds of **their own** orders that are recorded or returned: amount, method, date, reference, "Refunded", or - for a refund only recorded - **"Recorded: not returned yet"**, plus what the order cost after the refunds and a refund receipt PDF built through their own session (row level security only). They never see an internal note, a reason, a cost, a margin, a staff name or another customer's data; a cancelled, failed or corrected refund is invisible to them.

## 9. Synthetic test-data cleanup (PLAT-0009 / PLAT-0010)

The DEV-only cleanup (outside the migrations, never enabled by default) learned the new tables: the registry has steps for refunds, items, details, events, loyalty links and import provenance; deleting an order or customer, a batch, or a selection removes its refunds in the right order and keeps the totals and the audit honest; an unrelated unallocated refund is never touched. The installer still contains no `drop`.

## 10. Testing

`refunds.db` (rules, concurrency, lifecycle, reports, loyalty, privacy), `refunds.import.db` and `refunds-import-lib` (CSV rules), `refunds-lib` (forms, PDF, customer view), `refunds.gateway.db` (the real gateway and work functions), `refunds.pages.db` (the screens against real database answers), `refunds.layout.browser` (390 / 768 / 1024 / 1280 px), `synthetic-cleanup.refunds.db` (deletion), plus the updated pins of the existing suites. All run on PostgreSQL 17.

## 11. Limits and decisions still with the owner

1. **Loyalty rule on refunds** (OQ-0009/0010): the system proposes, never decides. The owner should confirm the proportional, floor-rounded rule or give another.
2. **Tax documents:** the PDF is a receipt, not a tax invoice or credit note, and says so. If one is needed, the business details it requires must be provided first.
3. **Refund fees / partial returns of a discount or redeemed credit:** a refund can never exceed what was paid; how a discount or loyalty credit should be apportioned in a refund of part of an order is the owner's call (the preview shows the amount; the item selection is documentation only).
4. **Restocking and cost reversal** are not automated: a refund never changes a cost entry (by design).
5. **Hosted DEV has no financial records yet** (only the owner's staged import draft); the refund screens have been exercised on local PostgreSQL 17 and on the Preview's data only after the owner enters synthetic data. No hosted refund was issued by the release.
