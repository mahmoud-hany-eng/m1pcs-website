// STATIC CHECKS FOR THE SORTED CUSTOMERS LIST: what the source files and the one migration must and must not contain, with no server and no database.
//   * the new staff call is exactly the one statement the design says, a READ call (it is not in the write list), reached only through the typed wrapper;
//   * the page asks the database for the order, the page and the count: it never loads every customer and sorts or slices them itself;
//   * nothing about cost, profit, receipts or suppliers appears in the new code or in the new database functions;
//   * the sort menu is a plain server-rendered <details> with links (no client script of its own, no new dependency), like the Orders page's;
//   * the migration only ADDS two functions (no table, column, index, trigger or policy is touched, nothing is dropped), both safe by the platform's rules.
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const read = (rel) => readFileSync(join(ROOT, rel), "utf8");
const strip = (text) => text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
const MIGRATION = "supabase/migrations/20261129120000_customers_sorted_list.sql";
const sqlCode = (sql) => sql.replace(/--.*$/gm, "");
const NEW_FILES = ["src/lib/staff/customers-list.ts", "src/components/admin/customers-toolbar.tsx", "src/components/admin/customers-pager.tsx", "src/app/admin/customers/page.tsx"];
const PRIVATE_WORDS = /\b(cost|costs|profit|margin|receipt|receipts|supplier|suppliers|invoice)\b|order_costs|order_receipts|cost_minor|profit_minor/i;

describe("the staff call for the sorted Customers list", () => {
  const gateway = read("src/lib/staff/gateway.ts");
  const api = read("src/lib/staff/api.ts");

  it("is exactly one fixed statement with four bound parameters (search, sort, page, page size) and nothing concatenated", () => {
    const m = /^\s*list_customers_page: "([^"]+)",$/m.exec(gateway);
    assert.ok(m, "the statement is in the gateway's table of calls");
    assert.equal(m[1], "select admin.list_customers_page($1::text, $2::text, $3::integer, $4::integer) as r");
    assert.equal((gateway.match(/^\s*list_customers_page:/gm) ?? []).length, 1, "defined once in the gateway");
    assert.equal((gateway.match(/list_customers_page/g) ?? []).length, 3, "the definition, its comment line and the statement text: and nowhere else (not a write call, not a keyed call)");
  });

  it("is a READ: it is not in the list of calls that change data, and the earlier search call is untouched", () => {
    const writes = /const WRITE_CALLS[\s\S]*?\]\);/.exec(gateway)[0];
    assert.equal(writes.includes("list_customers_page"), false);
    assert.match(gateway, /^\s*search_customers: "select coalesce\(jsonb_agg\(row_to_json\(t\)::jsonb\), '\[\]'::jsonb\) as r from admin\.search_customers\(\$1::text, \$2::integer\) t",$/m, "the order form's customer picker still has its own, unchanged search");
  });

  it("is reached only through the typed wrapper, which passes the four values in order", () => {
    assert.match(api, /listCustomersPage: \(o: \{ search: string \| null; sort: CustomersSort; page: number; pageSize: number \}\) =>\s*call<CustomersPage>\("list_customers_page", \[o\.search, o\.sort, o\.page, o\.pageSize\]\)/);
    const users = [];
    const walk = (dir) => {
      for (const e of readdirSync(join(ROOT, dir), { withFileTypes: true })) {
        const rel = join(dir, e.name);
        if (e.isDirectory()) walk(rel);
        else if (/\.(ts|tsx)$/.test(e.name) && /list_customers_page|listCustomersPage/.test(strip(read(rel)))) users.push(rel);
      }
    };
    walk("src");
    assert.deepEqual(
      users.sort(),
      ["src/app/admin/customers/page.tsx", "src/lib/staff/api.ts", "src/lib/staff/gateway.ts", "src/lib/staff/synthetic-actions.ts"],
      "the page, the wrapper and the fixed statement (code only: comments may name it) and, since PLAT-0010, 'select all matching', which reads the same list the page shows",
    );
  });
});

describe("the Customers page, toolbar, pager and rules file", () => {
  it("the page asks the database for the order, the page and the count: no customer list is sorted, filtered or sliced in the page's code", () => {
    const page = strip(read("src/app/admin/customers/page.tsx"));
    assert.match(page, /api\.listCustomersPage\(/);
    assert.doesNotMatch(page, /api\.searchCustomers\(/, "the page no longer loads a fixed list");
    assert.doesNotMatch(page, /\.sort\(|\.toSorted\(|\.localeCompare\(|\.splice\(|rows\.slice\(|rows\.filter\(/, "no sorting, filtering or slicing of customers in the page");
    for (const rel of ["src/components/admin/customers-toolbar.tsx", "src/components/admin/customers-pager.tsx"]) assert.doesNotMatch(strip(read(rel)), /\.sort\(|\.toSorted\(|\.localeCompare\(/, rel);
  });

  it("the page is still gated on customers.read and takes its sort, search and page only from the address, parsed by the one rules file", () => {
    const page = read("src/app/admin/customers/page.tsx");
    assert.match(page, /if \(!can\("customers\.read"\)\) return <AdminMissing/);
    assert.match(page, /parseCustomersListQuery\(await searchParams, \{ canSeeSpend: can\("orders\.read"\) \}\)/);
    assert.doesNotMatch(page, /searchParams\)\.(q|sort|page)\b/, "no raw reading of the address outside the parser");
  });

  it("the total-spent column and sorts exist only for a person who may read orders, in the page and in the menu", () => {
    const page = read("src/app/admin/customers/page.tsx");
    assert.match(page, /const showSpend = isSpendSort\(page\.sort\) && page\.can_see_spend;/);
    const lib = read("src/lib/staff/customers-list.ts");
    assert.match(lib, /needsSpend: true/);
    assert.match(lib, /CUSTOMER_SORTS\.filter\(\(s\) => canSeeSpend \|\| !s\.needsSpend\)/);
    assert.match(lib, /sortsFor\(options\.canSeeSpend \?\? true\)\.find/, "a total-spent sort in the address of a person without orders.read is not accepted");
    assert.match(read("src/components/admin/customers-toolbar.tsx"), /sortsFor\(canSeeSpend\)/);
  });

  it("no cost, profit, margin, receipt or supplier word or field appears in the new code (the list is names, dates, order counts and, with orders.read, a total)", () => {
    for (const rel of NEW_FILES) assert.doesNotMatch(strip(read(rel)), PRIVATE_WORDS, `${rel} must not mention private financial data`);
    const types = read("src/lib/staff/types.ts");
    const block = /export type CustomersSort[\s\S]*?export interface CustomersPage[\s\S]*?\n\}/.exec(types)[0];
    assert.doesNotMatch(block, PRIVATE_WORDS);
    assert.match(block, /total_spent_minor\?: number/, "the total is optional: absent for a person who may not read orders");
  });

  it("the sort menu is a plain server-rendered <details> with one link per choice, closed by default: no client component, no script of its own, no new package", () => {
    const toolbar = read("src/components/admin/customers-toolbar.tsx");
    assert.doesNotMatch(toolbar, /^["']use client["']/m, "a server component");
    assert.doesNotMatch(toolbar, /useState|useEffect|onClick|dangerouslySetInnerHTML|<script/);
    assert.match(toolbar, /<details key=\{`sort:\$\{address\}`\} name="customers-menu" data-menu/);
    assert.doesNotMatch(toolbar, /<details[^>]*\sopen[\s=>]/, "closed until clicked");
    assert.match(toolbar, /<MenuDismiss \/>/, "the page's own outside-press / Escape behaviour, shared with the Orders menus");
    assert.match(toolbar, /<form action="\/admin\/customers" method="get" role="search"/);
    assert.match(toolbar, /aria-current=\{current \? "true" : undefined\}/);
    assert.match(toolbar, /aria-label=\{`Sort by: \$\{label\}`\}/);
  });

  it("the seven sorts and their words are defined once, in the rules file; the toolbar and the page read them from there", () => {
    const lib = read("src/lib/staff/customers-list.ts");
    for (const label of ["Historical first (oldest first)", "Oldest customers first", "Newest customers first", "Customer name: A–Z", "Customer name: Z–A", "Highest total spent", "Lowest total spent"]) assert.ok(lib.includes(`"${label}"`), label);
    for (const rel of ["src/components/admin/customers-toolbar.tsx", "src/app/admin/customers/page.tsx"]) assert.doesNotMatch(read(rel), /Historical first|Oldest customers first|Highest total spent/, `${rel} takes its wording from the rules file`);
    assert.match(lib, /export const GROUP_LABELS = \{ historical: "Historical Customers", website: "Website Customers" \}/);
    assert.match(lib, /export const PAGE_SIZE = 50/);
  });

  it("the shared table gained only an optional grouping hook: a table that does not pass it renders exactly as before", () => {
    const ui = read("src/components/admin/ui.tsx");
    assert.match(ui, /groupOf\?: \(row: T\) => \{ key: string; label: string \} \| null;/);
    assert.match(ui, /if \(!groupOf\) return null;/);
    const others = ["src/app/admin/orders/page.tsx", "src/app/admin/payments/page.tsx", "src/app/admin/loyalty/page.tsx"].filter((p) => existsSync(join(ROOT, p)));
    for (const rel of others) assert.doesNotMatch(read(rel), /groupOf/, `${rel} does not use groups`);
  });
});

describe("Customer since is the same rule on every screen", () => {
  it("the staff's customer page and the customer's profile take the date from the one shared rule, not from customers.created_at", () => {
    const rule = "src/lib/platform/customer-since.ts";
    assert.ok(existsSync(join(ROOT, rule)), "the shared rule exists");
    assert.match(read(rule), /export function effectiveCustomerSince\(/);
    const staff = read("src/app/admin/customers/[id]/page.tsx");
    assert.match(staff, /import \{ effectiveCustomerSince \} from "@\/lib\/platform\/customer-since";/);
    assert.match(staff, /const since = effectiveCustomerSince\(customer\.created_at, orders\);/);
    assert.match(staff, /\{ label: "Customer since", value: formatDay\(since\) \}/);
    assert.doesNotMatch(staff, /label: "Customer since", value: formatDay\(customer\.created_at\)/, "the import day is no longer shown as Customer since");
    const profile = read("src/app/account/profile/page.tsx");
    assert.match(profile, /loadEarliestHistoricalOrder\(supabase, customer\.id\)/);
    assert.match(profile, /const since = effectiveCustomerSince\(customer\.created_at, earliest \? \[earliest\] : \[\]\);/);
    assert.match(profile, /\{formatDate\(since\)\}/);
    assert.doesNotMatch(profile, /formatDate\(customer\.created_at\)/, "the import day is no longer shown on the customer's profile");
  });

  it("the rule only chooses which date to SHOW: nothing in it, or in the customer's read, writes anything or touches customers.created_at", () => {
    const rule = strip(read("src/lib/platform/customer-since.ts"));
    assert.doesNotMatch(rule, /\.(insert|update|upsert|delete|rpc)\(|created_at\s*=/);
    const data = read("src/lib/accounts/server/data.ts");
    const fn = /export async function loadEarliestHistoricalOrder[\s\S]*?\n\}\n/.exec(data)[0];
    assert.match(fn, /\.from\("orders"\)\s*\.select\("origin, order_date"\)/);
    assert.doesNotMatch(fn, /\.(insert|update|upsert|delete|rpc)\(/);
    assert.doesNotMatch(fn, /cost|profit|receipt|supplier|note|payment/i, "only two columns of the customer's own orders are read");
  });

  it("no other screen shows a 'since' date from customers.created_at", () => {
    const found = [];
    const walk = (dir) => {
      for (const e of readdirSync(join(ROOT, dir), { withFileTypes: true })) {
        const rel = join(dir, e.name);
        if (e.isDirectory()) walk(rel);
        else if (/\.(ts|tsx)$/.test(e.name) && /Customer since|Member since/i.test(strip(read(rel)))) found.push(rel);
      }
    };
    walk("src");
    assert.deepEqual(found.sort(), ["src/app/account/profile/page.tsx", "src/app/admin/customers/[id]/page.tsx"]);
  });
});

describe("the migration that adds the sorted list", () => {
  const sql = () => read(MIGRATION);

  it("only ADDS two functions: no table, column, index, constraint, trigger, policy, grant to a customer role or destructive statement", () => {
    const code = sqlCode(sql());
    const creates = [...code.matchAll(/create\s+(or\s+replace\s+)?(\w+(?:\s+\w+)?)\s+([\w.]+)/gi)].map((m) => `${m[2].toLowerCase()} ${m[3]}`);
    assert.deepEqual(creates, ["function private.customer_name_key", "function admin.list_customers_page"]);
    assert.doesNotMatch(code, /\b(drop|truncate|delete\s+from|alter\s+table|create\s+(unique\s+)?index|create\s+trigger|create\s+policy|create\s+extension|insert\s+into|update\s+public\.)/i);
    assert.doesNotMatch(code, /grant\s+[^;]*\s+to\s+[^;]*\b(anon|public|service_role)\b/i, "nothing is granted to anon, PUBLIC or service_role");
  });

  it("both functions are safe by the platform's rules: the staff one is a definer that pins its search path and asks for customers.read first; the helper is private", () => {
    const code = sqlCode(sql());
    assert.match(code, /function admin\.list_customers_page\([\s\S]*?returns jsonb\s+language plpgsql\s+stable\s+security definer\s+set search_path = ''/);
    assert.match(code, /perform private\.require_permission\('customers\.read'\)/);
    assert.match(code, /perform private\.require_permission\('orders\.read'\)/, "a total-spent sort needs orders.read");
    assert.match(code, /spend boolean := private\.has_permission\('orders\.read'\)|spend := private\.has_permission\('orders\.read'\)/);
    assert.match(code, /function private\.customer_name_key\(p_name text\)[\s\S]*?immutable[\s\S]*?set search_path = ''/);
    assert.match(code, /revoke all on function private\.customer_name_key\(text\) from public/);
    assert.match(code, /revoke all on function admin\.list_customers_page\(text, text, integer, integer\) from public, anon, service_role/);
    assert.match(code, /grant execute on function admin\.list_customers_page\(text, text, integer, integer\) to authenticated, m1_staff_gateway/);
  });

  it("it reads only what a customer listing needs (customers, their orders and linked accounts) and returns no cost, profit, receipt, supplier or note column", () => {
    const code = sqlCode(sql());
    const tables = [...code.matchAll(/\b(?:from|join)\s+((?:public|private|auth)\.\w+)/gi)].map((m) => m[1].toLowerCase());
    assert.deepEqual([...new Set(tables)].filter((t) => t !== "private.security_audit").sort(), ["public.customer_accounts", "public.customers", "public.orders"], "(the closing self-check also reads the platform's own security audit)");
    assert.doesNotMatch(code, PRIVATE_WORDS);
    assert.doesNotMatch(code, /\b(?:insert|update|delete)\b[^;]*\bpublic\./i, "reading only");
  });

  it("net money only: the total is the sum of net_payable_minor of orders that are not cancelled, never the gross, a payment or a deposit", () => {
    const code = sqlCode(sql());
    assert.match(code, /sum\(o\.net_payable_minor\) filter \(where o\.status <> 'cancelled'\)/);
    assert.doesNotMatch(code, /total_minor|amount_paid|payments|deposit|discount_minor|loyalty_credit/i, "no gross, payment, deposit, discount or credit figure is read");
  });

  it("customers.created_at is only read, never written, and the customer-since rule is the earliest historical completion, else the profile's creation", () => {
    const code = sqlCode(sql());
    assert.match(code, /min\(o\.completed_at\) filter \(where o\.origin = 'historical_import'\) as hist_since/);
    assert.match(code, /case when coalesce\(a\.hist_orders, 0\) > 0 then a\.hist_since else m\.created_at end as since/);
    assert.doesNotMatch(code, /created_at\s*=/);
  });

  it("it is named in order (after every earlier migration; only the refund migrations come later), and the release test lists it", () => {
    const names = readdirSync(join(ROOT, "supabase/migrations")).filter((f) => f.endsWith(".sql")).sort();
    const at = names.indexOf("20261129120000_customers_sorted_list.sql");
    assert.ok(at > 0, "the migration is present and not the first");
    assert.deepEqual(
      names.slice(at + 1),
      ["20261201120000_refunds_schema.sql", "20261201120100_refunds_functions.sql", "20261202120000_refund_recovery_schema.sql", "20261202120100_refund_recovery_functions.sql", "20261203120000_refund_identity_without_recovery.sql", "20261203130000_admin_record_deletion.sql", "20261203140000_official_references.sql", "20261208120000_admin_simplification.sql", "20261209120000_owner_refinements.sql", "20261210120000_order_status_and_tracking.sql", "20261211120000_account_unlink_and_tracking_visibility.sql", "20261212120000_customer_unification_and_receipts.sql", "20261213120000_fix_merge_reversal.sql", "20261214120000_flexible_deposit_confirmation.sql", "20261215120000_flexible_order_numbering.sql", "20261216120000_historical_payments.sql", "20261217120000_business_expenses.sql", "20261218120000_customer_second_step_and_sessions.sql", "20261219120000_trusted_browser_and_signup_continuation.sql", "20261220120000_signup_status_and_rate_limit.sql", "20261221120000_delete_choices_unlinked_accounts_handoff.sql", "20261222120000_profile_creation_serialized.sql", "20261223120000_admin_order_improvements.sql", "20261224120000_recurring_expenses.sql", "20261225120000_permanent_customer_numbers.sql", "20261226120000_services_test_accounts_numbering.sql", "20261227120000_test_account_sample_view.sql"],
      "only the refund migrations, the refund cost-recovery migrations, the refund-identity correction, the administrative deletion and the official references are newer",
    );
    assert.match(read("supabase/tests/release.db.test.mjs"), /20261129120000_customers_sorted_list\.sql/);
  });
});
