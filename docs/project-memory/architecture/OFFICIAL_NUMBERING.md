# Official business numbering (PLAT-0012)

Migration `20261203140000_official_references.sql`. Applied to the DEV database on 2026-12-07 (additive: no existing record changed). Not applied to the operational database; it goes there with the approved release.

## Formats
| Kind | Format | Example | Rule |
|---|---|---|---|
| Customer | `C` + 2-digit year + 5-digit sequence | `C2600001` | The sequence restarts each year. A new customer uses its registration year (Qatar time); an imported customer uses the year of the earliest purchase, allocated in date order. |
| Order | 2-digit year + `1` + at least 3 digits | `261010` | Qatar year, restarts each year, grows past 999 (`2611000`), never truncated. The 2026 counter starts at 9 (the owner holds 261001 to 261009 outside the system), so the next new order is 261010. |
| Historical order without an official number | `H-` + year + at least 3 digits | `H-24001` | Its own sequence; never consumes an official order number. |
| Refund on an order | `R-` + the order reference, then `-02`, `-03` | `R-261007`, `R-261007-02` | One counter per order. |
| Refund on no order | `RU-` + year + at least 3 digits | `RU-26001` | Its own sequence. |
| Quotation | year + `0` + sequence | `260001` | Only reserved by the third digit; quotations are not built. |

## Rules
- Every number comes from `private.reference_counters (kind, scope, last_value)`, advanced by one atomic upsert (`private.issue_ref`). No `count(*)+1`. A trigger refuses to lower, delete or truncate a counter, so a number is never reused, even after a deletion. A failed transaction rolls its counter back with it; the gap is allowed, a duplicate is not.
- Existing references are never changed by the migration. Old references stay searchable: an assigned order keeps its old reference in `orders.legacy_ref`, a customer in `customers.legacy_code` (unique, searched by Orders and Customers).
- The CSV importer accepts an optional official order number (`official_ref`); it is checked (format, not used by another order, in the file once) and raises the year's counter if needed. Rows are never matched by customer name.
- The owner assigns an existing official number to an already imported order from the order page ("Give this order its official number", permission `references.manage`). `admin.proposed_reference_mapping()` is read-only and proposes numbers for existing historical orders and customers; applying it needs the owner's approval.
- Existing refunds keep their `RF-YYMM-NNNNN` references; a trigger gives every new refund the new format.

## Recovery
Before applying to DEV: `backup_20261204` (public tables) and `backup_20261204_private` (private tables, the old function definitions and the old refund constraint). Reversal: restore the saved definitions from `_function_defs` and `_constraint_defs`, then drop the new objects. These backups live in the same database; an independent encrypted backup is a separate requirement.
