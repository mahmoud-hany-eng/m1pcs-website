# PLAT-0007 — run record, attempt 7 (the Customers page: sorting and a compact Sort by menu)

The owner asked for one last improvement to the Customers page after the PLAT-0008 import was tested on DEV: a compact **Sort by** menu with seven sorts, **Historical first (oldest first)** as the default, a combined list for every other sort, and sorting
across the whole matching list. It follows [attempt 6](../PLAT-0007-a6/RUN-RECORD.md) and the historical import ([HISTORICAL_IMPORT.md](../../../architecture/HISTORICAL_IMPORT.md)). Design and rules: [CUSTOMERS_LIST.md](../../../architecture/CUSTOMERS_LIST.md).

Scope: **local only.** One additive migration (two new functions), the website that calls it, tests, and records. **Nothing was pushed, deployed or applied to a hosted database; no Production access; no historical order, customer, payment or loyalty record was read for change or changed;
no financial calculation, loyalty balance, Workflow V2 default, `main`, `claude-dev` or Instagram file was touched.**

## What was built

| Piece | Result |
| --- | --- |
| Migration `20261129120000_customers_sorted_list.sql` | adds `private.customer_name_key(text)` and `admin.list_customers_page(text, text, integer, integer)`; changes no existing object; rerunnable; ends with the platform's security audit |
| Gateway / typed API | one fixed read statement `list_customers_page` and the wrapper `listCustomersPage` |
| Page | `src/app/admin/customers/page.tsx`, `customers-toolbar.tsx` (Search + one Sort by menu), `customers-pager.tsx` (only above 50 matches), `customers-list.ts` (rules); `DataTable` gained an optional `groupOf` hook |
| Behaviour | seven sorts in the owner's words and order; default Historical first; two quiet group headings only under the default; Total spent only while sorting by it (owners and staff with `orders.read`); all in the address; search then sort then page, in the database |

## Decisions worth a second look

1. **Pagination.** The page showed up to 50 customers and had no pager. Sorting "across the entire matching dataset" with only the first 50 loaded would have hidden website customers behind historical ones once the real import exists, so the database now returns one
   page of 50 and the pager appears **only when more than 50 match**; with 50 or fewer the page looks as before. (The brief's "show 5 initially" applies "if the existing page supports pagination"; it did not, and adding a display-count control would have widened scope.)
2. **Total spent needs `orders.read`.** Order prices are private to people who may read orders (the Orders page applies the same rule to its profit sorts). A staff member with only `customers.read` sees no figure, is not offered the two sorts, and the database refuses them.
3. **Eight columns on a tablet.** With the Total spent column the table does not fit 768–1279px, so that sort shows one card per customer below 1280px (the Orders page does the same for its seven columns); every other view keeps its table from 768px. The browser test found this; it was not guessed.
4. **No hosted change.** The website calls the new function, so a DEV release must apply the migration first (stage plan in `supabase/release/README.md`); an earlier website keeps working on the migrated database.

## Tests that fail when a rule is broken

| File | What it proves |
| --- | --- |
| `customers-list-lib.test.mjs` (14) | the seven labels and order, parsing and fallbacks, defaults left out of the address, round trips |
| `customers-sort.db.test.mjs` (40) | a real PostgreSQL 16 with a real CSV import, website customers, a discounted order with redeemed loyalty credit and a deposit, cancelled orders, customers with no orders, Arabic and English names, a historical customer who later registered and ordered, ties across a page boundary; an independent JavaScript oracle for every sort; search equals `admin.search_customers`; pagination boundaries; security (every refusal, no cost/profit/receipt key); the migration adds exactly two functions and changes nothing else |
| `customers-sort.pages.db.test.mjs` (25) | the real page rendered over the database's answers: one search form and one closed menu, seven (or five) choices, group headings only under the default, columns, Total spent only on its sorts, order equal to the database's with and without a search, falling back for a person without `orders.read`, no private word, the pager over 68 customers |
| `customers-sort.layout.browser.test.mjs` (55) | a real browser at 1280, 1024, 768, 390 and 360: no sideways scroll, button placement, whole label, menu on top without moving the list, opaque, inside the screen, tap sizes, outside press / Escape / keyboard, headings, pager |
| `customers-sort.static.test.mjs` (16) | the gateway statement, read-only call, no sorting in the page, no private word, plain server-rendered menu, the migration's shape |
| `release.db`, `compat.deployed-statements.db`, `compat.finance.deployed-statements.db` | list the new migration and the new statement among those earlier websites never call |

**Mutation check:** sixteen deliberate breaks of the migration (website first, since from creation, since from the latest purchase, cancelled counted, gross instead of net, no id tie-breaker, total shown to everyone, spend sort not refused, vowel marks kept, page off by one, count ignoring order numbers,
no `customers.read`, function open to `anon`, descending name not reversed, newest not descending, a cost key in the rows): **16 of 16 caught.**

## Correction made before the DEV release: Customer since on the two detail screens

The owner's pre-release check asked whether the staff's customer page and the customer's own profile show the same effective date as the list. They did not: both showed `customers.created_at` (the import day for an imported customer). The owner chose the website-only correction (no database change, the migration and its MD5 unchanged):
one shared rule `src/lib/platform/customer-since.ts`; the staff page derives it from the orders it already receives; the profile reads the customer's own earliest historical order (`loadEarliestHistoricalOrder`, row level security). Tests: `customer-since.test.mjs` (9), `customer-since-rls.db.test.mjs` (4: a customer reads exactly their own, and the list and the profile give the same instant),
`customer-since.pages.db.test.mjs` (6: every customer's page equals the list, for every kind of customer; **2 of them fail against the old page**), three static checks. See [CUSTOMERS_LIST.md](../../../architecture/CUSTOMERS_LIST.md).

## Verification

| Check | Result |
| --- | --- |
| `npx tsc --noEmit` | clean |
| `npm run lint` | 0 errors (the warnings that remain are in files this change did not touch) |
| `npm run ops:validate` | OK (the one existing OPS-0006 warning) |
| `npm run ops:test` | 563 of 563 pass |
| `npm run test:db` | **1646 of 1646 pass**, 0 skipped (1,529 before this change: +95 for the sorting and +22 for the Customer since correction; the first full run found fixture phone numbers outside the repository's synthetic range, fixed and rerun) |
| `npm run test:browser` | **376 of 377 in the full run; the one failure was a timing-sensitive measurement in the new layout file** (a click nudging the page's scroll under heavy machine load looked like the list moving). It now measures the list's position in the document, and the file passes 55 of 55 in three further runs; every other test passed. (377 without screenshot mode; 382 with `M1_SCREENSHOT_DIR`, which adds a few screenshot tests.) |
| `npm run build` | succeeds (56 static pages; `/admin/customers` in the build) |
