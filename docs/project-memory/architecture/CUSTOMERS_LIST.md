# The Customers page: one compact Sort by menu, searched, sorted and paged by the database (PLAT-0007-a7)

Status: implemented locally on `claude/plat-0004-order-hardening`; **nothing is applied to a hosted database, pushed or deployed.** The one migration is additive
(two new functions, nothing changed); see the DEV release plan in `supabase/release/README.md`. It follows the historical import
([HISTORICAL_IMPORT.md](HISTORICAL_IMPORT.md)) and uses the same menu pattern as the Orders page ([ORDERS_PAGE_AND_RECEIPTS.md](ORDERS_PAGE_AND_RECEIPTS.md)).

## 1. What the page shows

```
Customers
Search  [..............] [Search]                         Sort by  [Historical first (oldest first) v]
Customer table
```

* One compact **Sort by** button at the right of the Search field (full width under it on a phone). It is a plain `<details>` menu (a server component with one link per choice), closed
  until clicked, it always says which sort is in force, and it carries the page's shared outside-press / Escape behaviour. Nothing else was added above the table: no filter panel, no second
  form, no row of sort buttons, no card, no chart.
* The table keeps its columns (Customer, Code, Phone, Source, Orders, Website account, Since), its customer links and its Search. **Total spent** is added *only while sorting by it*, so the figure that
  decides the order is on screen. Under that sort the table is a table from 1280px and one card per customer below it (eight columns do not fit a tablet); every other sort keeps the table from 768px.
* Everything is in the address: `/admin/customers?q=…&sort=…&page=…` (a default is left out, so the plain page is just `/admin/customers`). Refresh, Back and bookmarks show the same list.

## 2. The seven sorts

| Sort (`sort=`) | Words on the menu | Order |
| --- | --- | --- |
| `historical_first` (default) | Historical first (oldest first) | **Historical Customers** (at least one imported historical purchase) oldest to newest by their earliest historical *completion* date, then **Website Customers** oldest to newest by profile creation. Two quiet headings inside the one table (between the cards on a phone). |
| `oldest` | Oldest customers first | One combined list by the effective *customer since* date, ascending. No headings. |
| `newest` | Newest customers first | The same, descending. |
| `name_asc` / `name_desc` | Customer name: A–Z / Z–A | All customers by a deterministic, locale-independent name key (below). |
| `spent_desc` / `spent_asc` | Highest / Lowest total spent | By lifetime total (below). Only for a person who may read orders. |

Every sort ends with the same tie-breakers: customer since, then profile creation, then the folded name, then **the customer id**, so two customers equal in every sorted value are always in the same order and never
swap or repeat across a page boundary.

**A historical customer stays historical.** A customer who later registers a website account or places a website order keeps their historical standing (it is "has at least one imported order", nothing is stored or moved),
and their lifetime total is historical plus website.

### Customer since

* a historical customer: the **earliest historical purchase completion date** (the order's `completed_at`, stored at 12:00 Qatar time), never the day the profile was imported;
* a website-only customer: the profile's original creation date (`customers.created_at`).

`customers.created_at` is **never changed or backdated**; the listing only reads it and returns the effective date as `customer_since`. The Since column shows that date.

### Total spent

The sum of `orders.net_payable_minor` (the final price after discount and redeemed loyalty credit) over the customer's orders that are **not cancelled**, historical and website together. Never the gross total, never what was
paid, never a deposit; a customer with no orders is QAR 0.00.

### Names

`private.customer_name_key` folds a name for ordering only: Latin capitals to lower case (a fixed ASCII translation, not the server's locale), the alef forms (آ أ إ ٱ) to bare alef, alef maksura to ya, ta marbuta to ha, Arabic
vowel marks and the tatweel dropped, runs of spaces collapsed. Keys are compared with `collate "C"` (byte order), so the result is the same on every server: Latin names first, then Arabic names alphabetically (أحمد and احمد sort together).

## 3. Search, sort, then page

`admin.list_customers_page(p_search, p_sort, p_page, p_page_size)` applies the **same search as `admin.search_customers`** (name, code, email, phone digits of three or more, order number), counts the matches, sorts **all** of them,
and returns one page with the envelope `{ total, page, pages, page_size, first, last, sort, search, can_see_spend, rows }`. The page size is 50 (what the page always showed). The pager (Previous / Next, "Page n of m") appears
**only when more than 50 customers match**; with 50 or fewer the page looks exactly as before. A new sort or search starts again at page 1; a page past the end shows the last page; the size is held between 1 and 100.
The page never loads customers to sort or slice them.

## 4. Who sees what

| Person | List, search, five name/date sorts | Total spent column and the two total-spent sorts |
| --- | --- | --- |
| Owner / ordinary staff (`customers.read` and `orders.read`) | yes | yes |
| A staff member with `customers.read` only | yes | **no**: no figure, no key in the answer, the two sorts are not on the menu, and the database refuses them (`42501`); a total-spent sort typed into the address falls back to the default |
| Customer, anonymous, a forged claim, the owner without the second factor, a deactivated staff member | refused | refused |

The function is a `security definer` with `search_path = ''`, asks for `customers.read` first, is closed to `anon`, `PUBLIC` and `service_role`, and returns **no cost, profit, margin, receipt, supplier or note data to anyone**
(an answer scan in the tests looks for those words as keys and values).

### Customer since on every screen (found in the pre-release check)

The effective date was first applied only to the list. The pre-release consistency check found the other two places that say "Customer since" still showed `customers.created_at`, which for an imported customer is the day the owner imported the record. They now use the **same rule**
(`src/lib/platform/customer-since.ts`: the earliest historical purchase's `order_date`, which for a historical order is its completion date; else the profile's creation date):

| Screen | How it gets the date |
| --- | --- |
| Customers list | the database (`admin.list_customers_page`: `min(completed_at)` of the historical orders) |
| Staff's customer page (`/admin/customers/[id]`) | the orders `admin.get_customer` already returns (with `origin` and `order_date`) to a person who may read orders; no database change |
| The customer's own profile (`/account/profile`) | one read of their own earliest historical order (`origin`, `order_date`, row level security: only their own orders), falling back to the creation date if the read fails |

Known gap, by design: a staff member who may read customers but **not** orders (no real role) is not sent the orders, so their customer page can only show the creation date. Closing it would need `customer_since` added to `admin.get_customer` (a second migration), which was not part of this release.
`customers.created_at` is never changed.

## 5. Compatibility and the DEV release order

* `admin.search_customers`, `admin.get_customer` and every other existing function are **untouched** (the tests fingerprint every function, column, index, constraint, trigger and policy before and after the migration: exactly two
  functions are added). The order form's customer picker keeps using `search_customers`.
* The website now **calls the new function**, so the database must receive the migration **first**; an earlier website keeps working on the migrated database (it never calls the new statement). See `supabase/release/README.md`.
* The migration is rerunnable (`create or replace`), has no destructive statement, and ends with the platform's own security audit.

## 6. Files

| File | Role |
| --- | --- |
| `supabase/migrations/20261129120000_customers_sorted_list.sql` | `private.customer_name_key`, `admin.list_customers_page`; privileges; closing self-check |
| `src/lib/staff/gateway.ts`, `api.ts`, `types.ts` | the fixed statement `list_customers_page`, the typed wrapper `listCustomersPage`, `CustomersSort`, `CustomerListEntry`, `CustomersPage` |
| `src/lib/staff/customers-list.ts` | the seven sorts and their words, parsing of the address, link building, the summary line, the group labels |
| `src/components/admin/customers-toolbar.tsx`, `customers-pager.tsx` | the search form + Sort by menu; Previous / Next |
| `src/components/admin/ui.tsx` | `DataTable` gained an optional `groupOf` hook for the two headings (a table that does not pass it renders as before) |
| `src/app/admin/customers/page.tsx` | the page |

## 7. Tests

`customers-list-lib.test.mjs` (address rules), `customers-sort.db.test.mjs` (a real PostgreSQL 16 with a real CSV import, website customers, a discounted order with redeemed loyalty credit, a deposit, cancelled orders, Arabic
and English names, an independent JavaScript oracle for every sort), `customers-sort.pages.db.test.mjs` (the real page rendered over the database's answers), `customers-sort.layout.browser.test.mjs` (a real browser at 1280, 1024, 768, 390 and 360),
`customers-sort.static.test.mjs` (source and migration rules); `release.db` and both `compat.*deployed-statements` tests list the new migration and statement.
