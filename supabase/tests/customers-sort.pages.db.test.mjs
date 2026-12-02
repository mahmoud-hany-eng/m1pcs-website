// THE CUSTOMERS PAGE, RENDERED FOR REAL with the database's own answers: a real PostgreSQL 16, the real migrations, the real staff function
// (admin.list_customers_page) and the REAL page and components rendered with React's server renderer under the loader in support/page-render-loader.mjs
// (which emulates the server / client boundary). Only the sign-in is stubbed: the page runs as it does for a signed-in owner, for an ordinary staff member,
// and for a staff member who may read customers but NOT orders. Every name and amount is synthetic.
//
// What is proved:
//   * above the table there is the Search field and ONE compact "Sort by" menu, closed until clicked, saying which sort is in force, and nothing else
//     (no filter panel, no second form, no select, no row of sort buttons);
//   * the menu lists the seven sorts in the owner's words and order (five for a person who may not read orders), marks the current one, and every link
//     carries the search, resets the page, and leaves the default out of the address;
//   * the default shows two quiet headings inside the one table (Historical Customers, Website Customers) and every other sort shows none;
//   * the table keeps its columns (Customer, Code, Phone, Source, Orders, Website account, Since), adds "Total spent" ONLY while sorting by it, and links
//     every row to its customer; the order of the rows is the database's for every sort, with and without a search;
//   * a total-spent sort typed into the address of a person without orders.read falls back to the default (no error, no figure anywhere);
//   * nothing about cost, profit, receipts or suppliers is on the page for anyone;
//   * the pager appears only when more than 50 customers match, carries the search and the sort, and every page is one slice of the one list.
import assert from "node:assert/strict";
import { createRequire, register } from "node:module";
import { after, before, describe, it } from "node:test";
import { randomUUID } from "node:crypto";
import { findPgBin, asRole } from "./harness.mjs";
import { AS, startDatabase } from "./fixtures.mjs";
import { lines, makeHelpers, ONE, seedIdempotencyFixtures } from "./support/idempotency-helpers.mjs";

const haveServer = Boolean(findPgBin());
if (!haveServer && process.env.M1_REQUIRE_PG === "1") throw new Error("M1_REQUIRE_PG=1 but no PostgreSQL server programs were found (set PG_BIN)");
const suite = haveServer ? describe : describe.skip;

register("./support/page-render-loader.mjs", import.meta.url);
const require = createRequire(import.meta.url);
const { renderToStaticMarkup } = require("react-dom/server");

const text = (html) => html.replace(/<[^>]+>/g, " ").replace(/&amp;/g, "&").replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&gt;/g, ">").replace(/&lt;/g, "<").replace(/\s+/g, " ").trim();
const inner = (html, testId) => {
  const m = new RegExp(`<([a-z0-9]+)[^>]*data-testid="${testId}"[^>]*>([\\s\\S]*?)</\\1>`).exec(html);
  return m ? text(m[2]) : null;
};
const has = (html, testId) => new RegExp(`data-testid="${testId}"`).test(html);
const tag = (html, testId) => new RegExp(`<[a-z0-9]+ [^>]*data-testid="${testId}"[^>]*>`).exec(html)?.[0] ?? null;
const hrefOf = (html, testId) => {
  const t = tag(html, testId);
  const m = t && /href="([^"]*)"/.exec(t);
  return m ? m[1].replaceAll("&amp;", "&") : null;
};
const count = (html, pattern) => (html.match(pattern) ?? []).length;
/** The customer ids the page links to, in order of appearance (the table first; the phone cards repeat them). */
const customerLinks = (html) => [...new Set((html.match(/href="\/admin\/customers\/[0-9a-f-]{36}"/g) ?? []).map((h) => h.slice(6, -1).replace("/admin/customers/", "")))];
const tablePart = (html) => html.slice(html.indexOf('data-testid="customers-toolbar"'));
const headers = (html) => [...tablePart(html).matchAll(/<th [^>]*scope="col"[^>]*>([\s\S]*?)<\/th>/g)].map((m) => text(m[1]));
const lit = (v) => (v === null || v === undefined ? "null" : `'${String(v).replaceAll("'", "''")}'`);
const qar = (minor) => `QAR ${(minor / 100).toLocaleString("en-US", { minimumFractionDigits: 2 })}`;
const SORTS = ["historical_first", "oldest", "newest", "name_asc", "name_desc", "spent_desc", "spent_asc"];
const LABELS = {
  historical_first: "Historical first (oldest first)",
  oldest: "Oldest customers first",
  newest: "Newest customers first",
  name_asc: "Customer name: A–Z",
  name_desc: "Customer name: Z–A",
  spent_desc: "Highest total spent",
  spent_asc: "Lowest total spent",
};
const LOOKUP = "00000000-0000-4000-8000-0000000000d1"; // staff with ONLY customers.read
const AS_LOOKUP = asRole({ sub: LOOKUP, aal: "aal2" });
const COLUMNS = ["Customer", "Code", "Phone", "Source", "Orders", "Website account", "Since"];
const PRIVATE = /\b(cost|costs|profit|margin|receipt|receipts|supplier|invoice)\b/i;

suite("the Customers page: one compact Sort by menu, drawn with the database's own answers", () => {
  let db;
  let h;
  let page;
  let ownerPerms;
  let staffPerms;
  let lookupPerms;
  const who = {};

  const read = (sql, as = "") => lines(db.ok(/;\s*$/.test(sql) ? sql : `${sql};`, as)).pop() ?? "";
  const q = (sql, as) => JSON.parse(read(sql, as));
  const rewrite = (script) => db.commit(`set local session_replication_role = replica;\n${script}`);
  const apiFor = (as) => ({ listCustomersPage: async (o) => q(`select admin.list_customers_page(${lit(o.search)}, ${lit(o.sort)}, ${o.page}, ${o.pageSize})::text`, as) });
  async function render(search = {}, { as = AS.olivia, permissions = ownerPerms } = {}) {
    globalThis.__M1_STAFF__ = { staff: { email: "owner@example.test" }, permissions, api: apiFor(as) };
    return renderToStaticMarkup(await page.default({ searchParams: Promise.resolve(search) }));
  }
  const asStaff = () => ({ as: AS.sam, permissions: staffPerms });
  const asLookup = () => ({ as: AS_LOOKUP, permissions: lookupPerms });
  const dbOrder = (sort, search = null, as = AS.olivia) => q(`select admin.list_customers_page(${lit(search)}, '${sort}', 1, 100)::text`, as).rows.map((r) => r.id);
  const addCustomer = (name, phone, created, source = "website") => {
    const id = randomUUID();
    db.commit(`insert into public.customers (id, full_name, phone, source) values ('${id}', ${lit(name)}, ${lit(phone)}, '${source}');`);
    rewrite(`update public.customers set created_at = '${created}', updated_at = '${created}' where id = '${id}';`);
    who[name] = id;
    return id;
  };
  // A purchase made before the website existed: a real order that is then marked the way the import marks it (origin, delivered, completed at noon Qatar).
  const historicalOrder = (customer, total, completedOn) => {
    const id = h.make(ONE(total), customer);
    rewrite(`update public.orders set origin = 'historical_import', status = 'delivered', placed_via = 'whatsapp', completed_at = timestamptz '${completedOn} 12:00+03' where id = '${id}';`);
    return id;
  };

  before(async () => {
    db = startDatabase({ schedule: "confirmed" });
    // these suites describe the default owner view; the administrative deletion controls (records.delete, PLAT-0012) have their own tests
    assert.ok(db.cluster.psql("delete from private.role_permissions where permission_code = 'records.delete';").ok);
    seedIdempotencyFixtures(db);
    h = makeHelpers(db);
    db.commit(`insert into auth.users (id, email) values ('${LOOKUP}', 'lookup@example.test');
      insert into private.staff_roles (code, description) values ('lookup', 'TEST ONLY: may read customers and nothing else');
      insert into private.role_permissions (role_code, permission_code) values ('lookup', 'customers.read');
      insert into private.staff_members (user_id, role_code, display_name, is_active) values ('${LOOKUP}', 'lookup', 'Lookup (test)', true);`);
    const perms = (as) => new Set(JSON.parse(read("select coalesce(jsonb_agg(p), '[]'::jsonb)::text from admin.my_permissions() p", as)));
    ownerPerms = perms(AS.olivia);
    staffPerms = perms(AS.sam);
    lookupPerms = perms(AS_LOOKUP);

    // three historical customers (the middle one wrote his name in Arabic), four website customers, and the three fixture customers
    historicalOrder(addCustomer("Hadi Historic", "+97455557001", "2026-10-01T09:00:00Z", "whatsapp"), 500_000, "2022-03-03");
    historicalOrder(addCustomer("Hala Historic", "+97455557002", "2026-10-01T09:00:00Z", "whatsapp"), 250_000, "2023-07-07");
    historicalOrder(addCustomer("هدى التاريخية", "+97455557003", "2026-10-01T09:00:00Z", "whatsapp"), 120_000, "2024-01-01");
    h.make(ONE(300_000), addCustomer("Wael Web", "+97455557101", "2023-01-01T09:00:00Z"));
    addCustomer("Waleed Web", "+97455557102", "2025-05-05T09:00:00Z");
    h.make(ONE(250_000), addCustomer("سلمى ويب", "+97455557103", "2024-02-02T09:00:00Z"));
    h.make(ONE(90_000), addCustomer("Cancel Web", "+97455557104", "2025-09-09T09:00:00Z"));
    const cancelled = h.confirmed(77_000, who["Cancel Web"]);
    h.cancel(cancelled);
    page = await import("../../src/app/admin/customers/page.tsx");
  });
  after(() => db?.stop());

  // =================================================================================================================
  describe("above the table: the Search field and one compact Sort by menu, and nothing else", () => {
    it("the toolbar holds one search form (a search field and a Search button) and one menu; no select, no second form, no filter panel, no row of sort buttons", async () => {
      const html = await render();
      const toolbar = /<div [^>]*data-testid="customers-toolbar"[\s\S]*?<\/details><\/div>/.exec(html)[0];
      assert.equal(count(toolbar, /<form /g), 1, "one form: the search");
      assert.equal(count(toolbar, /<details /g), 1, "one menu");
      assert.equal(count(toolbar, /<select/g), 0);
      assert.equal(count(toolbar, /<input /g), 1, "one input: the search field (the sort is not repeated in the form while it is the default)");
      assert.equal(count(toolbar, /<button /g), 1, "one button: Search");
      assert.match(toolbar, /<form [^>]*method="get"/);
      assert.match(toolbar, /<form [^>]*action="\/admin\/customers"/);
      assert.match(toolbar, /<input [^>]*name="q"/);
      assert.match(toolbar, /<label [^>]*class="sr-only"[^>]*>Search customers<\/label>/, "the field has a label for screen readers");
      assert.equal(count(html, /<details /g), 1 + count(html.slice(0, html.indexOf('data-testid="customers-toolbar"')), /<details /g), "no other menu is added by the page");
      assert.equal(/data-testid="customers-filter/.test(html), false);
    });

    it("the menu is closed until clicked (no open attribute), and its button says 'Sort by' and the sort in force", async () => {
      for (const sort of SORTS) {
        const html = await render({ sort });
        const menu = tag(html, "customers-sort-menu");
        assert.ok(menu && !/\sopen[\s=>]/.test(menu), `${sort}: closed by default`);
        assert.match(tag(html, "customers-sort-button"), /aria-label="Sort by: /);
        assert.equal(inner(html, "customers-sort-current"), LABELS[sort], `${sort}: the button names the sort in force`);
        assert.match(inner(html, "customers-sort-button"), /^Sort by /, `${sort}: it begins with 'Sort by'`);
      }
      assert.equal(inner(await render(), "customers-sort-current"), "Historical first (oldest first)", "no choice at all is the default sort");
    });

    it("an owner is offered the seven sorts, in the owner's order and words, with the sort in force marked; a link per sort", async () => {
      const html = await render({ sort: "name_desc" });
      const panel = /<div [^>]*data-testid="customers-sort-panel"[\s\S]*?<\/ul><\/div>/.exec(html)[0];
      assert.deepEqual(
        [...panel.matchAll(/<a [^>]*data-testid="customers-sort-([a-z_]+)"[^>]*>([\s\S]*?)<\/a>/g)].map((m) => [m[1], text(m[2])]),
        SORTS.map((s) => [s, LABELS[s]]),
      );
      const current = [...panel.matchAll(/<a [^>]*aria-current="true"[^>]*data-testid="customers-sort-([a-z_]+)"/g)].map((m) => m[1]);
      assert.deepEqual(current, ["name_desc"], "exactly one sort is marked as current");
    });

    it("a person who may not read orders is offered five: the two total-spent sorts are not on the menu", async () => {
      const html = await render({}, asLookup());
      const offered = [...html.matchAll(/data-testid="customers-sort-([a-z_]+)"/g)].map((m) => m[1]).filter((s) => !["menu", "button", "current", "panel"].includes(s));
      assert.deepEqual(offered, ["historical_first", "oldest", "newest", "name_asc", "name_desc"]);
      assert.equal(/Highest total spent|Lowest total spent/.test(html), false);
    });

    it("every choice's link keeps the search, goes back to page 1, and leaves the default out of the address", async () => {
      const html = await render({ q: "web", sort: "oldest", page: "1" });
      assert.equal(hrefOf(html, "customers-sort-historical_first"), "/admin/customers?q=web");
      assert.equal(hrefOf(html, "customers-sort-oldest"), "/admin/customers?q=web&sort=oldest");
      assert.equal(hrefOf(html, "customers-sort-spent_desc"), "/admin/customers?q=web&sort=spent_desc");
      const plain = await render();
      assert.equal(hrefOf(plain, "customers-sort-historical_first"), "/admin/customers");
      assert.equal(hrefOf(plain, "customers-sort-newest"), "/admin/customers?sort=newest");
      const second = await render({ sort: "oldest", page: "2" });
      assert.equal(hrefOf(second, "customers-sort-newest"), "/admin/customers?sort=newest", "a new sort starts again from the first page");
    });

    it("searching keeps the sort in force, and the search box shows what was searched", async () => {
      const html = await render({ q: "web", sort: "name_asc" });
      assert.match(tag(html, "customers-search") + html.slice(html.indexOf('data-testid="customers-search"'), html.indexOf("</form>", html.indexOf('data-testid="customers-search"'))), /<input type="hidden" name="sort" value="name_asc"/);
      assert.match(html, /<input [^>]*id="customers-search-q"[^>]*value="web"/);
      const plain = await render({ q: "web" });
      assert.equal(/<input type="hidden" name="sort"/.test(plain), false, "the default sort is not repeated in the search");
    });
  });

  // =================================================================================================================
  describe("the default sort: two quiet headings inside the one table", () => {
    it("Historical Customers first, then Website Customers, each heading once in the table (and once in the phone card list)", async () => {
      const html = await render();
      assert.equal(count(html, /<th [^>]*data-group[^>]*>Historical Customers<\/th>/g), 1);
      assert.equal(count(html, /<th [^>]*data-group[^>]*>Website Customers<\/th>/g), 1);
      assert.equal(count(html, /<h3 [^>]*data-group[^>]*>Historical Customers<\/h3>/g), 1);
      assert.equal(count(html, /<h3 [^>]*data-group[^>]*>Website Customers<\/h3>/g), 1);
      assert.ok(html.indexOf("Historical Customers") < html.indexOf("Website Customers"));
      assert.equal(count(html, /<table/g), 1, "one table, not two");
      // the headings sit between the rows: every historical customer above the first heading's neighbour, every website customer below the second
      const body = /<tbody[\s\S]*?<\/tbody>/.exec(html)[0];
      const historical = ["Hadi Historic", "Hala Historic", "هدى التاريخية"];
      assert.ok(historical.every((n) => body.indexOf(n) < body.indexOf("Website Customers")), "the historical customers are above the Website Customers heading");
      assert.ok(body.indexOf("Historical Customers") < body.indexOf("Hadi Historic"));
      assert.ok(["Wael Web", "Waleed Web", "سلمى ويب", "Cancel Web", "Alice Test"].every((n) => body.indexOf(n) > body.indexOf("Website Customers")), "the website customers are below it");
    });

    it("the headings are small labels, not rows with data: they span the whole table and are not customers or links", async () => {
      const html = await render();
      const row = /<tr [^>]*data-group-row[^>]*>[\s\S]*?<\/tr>/.exec(html)[0];
      assert.match(row, /<th [^>]*scope="colgroup"/);
      assert.match(row, /colSpan|colspan="\d+"/i);
      assert.equal(/<a /.test(row), false);
      assert.match(row, /text-\[11px\]/, "a small label");
      assert.match(row, /uppercase/);
    });

    it("every other sort is one combined list with no heading at all", async () => {
      for (const sort of SORTS.filter((s) => s !== "historical_first")) {
        const html = await render({ sort });
        assert.equal(/data-group/.test(html), false, `${sort}: no group heading`);
        assert.equal(/Historical Customers|Website Customers/.test(html), false, sort);
      }
    });

    it("a search under the default sort still groups: only the headings that have a match", async () => {
      const webOnly = await render({ q: "web" });
      assert.equal(/Historical Customers/.test(webOnly), false);
      assert.equal(count(webOnly, /<th [^>]*data-group[^>]*>Website Customers<\/th>/g), 1);
      const historicOnly = await render({ q: "historic" });
      assert.equal(/Website Customers/.test(historicOnly), false);
      assert.equal(count(historicOnly, /<th [^>]*data-group[^>]*>Historical Customers<\/th>/g), 1);
    });
  });

  // =================================================================================================================
  describe("the table: the same columns, every row a link, the database's order for every sort", () => {
    it("the default keeps exactly the columns the page always had (plus the Since date for everyone), with no Total spent", async () => {
      const html = await render();
      assert.deepEqual(headers(html), COLUMNS);
      assert.equal(/Total spent/.test(html), false);
    });

    it("every sort shows the customers in exactly the order the database gave, each linked to its page, none twice", async () => {
      const total = Number(read("select count(*) from public.customers"));
      for (const sort of SORTS) {
        const html = await render({ sort });
        const links = customerLinks(html);
        assert.deepEqual(links, dbOrder(sort), `${sort}: the page's order is the database's`);
        assert.equal(links.length, total, `${sort}: every customer once`);
      }
    });

    it("the same holds with a search: the database's order of the matches, for every sort", async () => {
      for (const sort of SORTS) {
        for (const search of ["web", "test", "historic", "9745555700", "ويب"]) {
          const html = await render({ sort, q: search });
          assert.deepEqual(customerLinks(html), dbOrder(sort, search), `${sort} within "${search}"`);
        }
      }
    });

    it("Total spent appears only while sorting by it, and shows the net total in QAR (cancelled orders excluded, no orders = QAR 0.00)", async () => {
      for (const sort of ["spent_desc", "spent_asc"]) {
        const html = await render({ sort });
        assert.deepEqual(headers(html), ["Customer", "Code", "Phone", "Source", "Orders", "Total spent", "Website account", "Since"], sort);
        const body = /<tbody[\s\S]*?<\/tbody>/.exec(html)[0];
        const rowOf = (name) => text(new RegExp(`<tr[^>]*>(?:(?!</tr>)[\\s\\S])*${name}[\\s\\S]*?</tr>`).exec(body)[0]);
        assert.match(rowOf("Hadi Historic"), new RegExp(qar(500_000).replace(".", "\\.")));
        assert.match(rowOf("Wael Web"), new RegExp(qar(300_000).replace(".", "\\.")));
        assert.match(rowOf("Waleed Web"), /QAR 0\.00/, "no orders");
        assert.match(rowOf("Cancel Web"), /QAR 900\.00/, "the live order counts and the cancelled one does not");
      }
      for (const sort of ["historical_first", "oldest", "newest", "name_asc", "name_desc"]) assert.equal(/Total spent/.test(await render({ sort })), false, `${sort}: no spending column`);
      // eight columns need a wider screen: the total-spent view is a table from 1280px (cards below), every other view from 768px
      assert.match(await render({ sort: "spent_desc" }), /hidden overflow-x-auto xl:block/);
      assert.match(await render({ sort: "name_asc" }), /hidden overflow-x-auto md:block/);
    });

    it("Highest total spent lists the biggest total first; Lowest the smallest first", async () => {
      const figures = async (sort) => [...(/<tbody[\s\S]*?<\/tbody>/.exec(await render({ sort }))[0]).matchAll(/<span [^>]*tabular-nums[^>]*>(QAR [0-9,]+\.\d\d)<\/span>/g)].map((m) => Number(m[1].replace(/[^0-9.]/g, "")));
      const highest = await figures("spent_desc");
      const lowest = await figures("spent_asc");
      assert.ok(highest.length >= 7);
      assert.deepEqual([...highest].sort((a, b) => b - a), highest);
      assert.deepEqual([...lowest].sort((a, b) => a - b), lowest);
    });

    it("a customer shows their code, phone, source, order count, whether a sign-in is linked, and the 'since' day (the day a historical customer first bought)", async () => {
      const html = await render();
      const body = /<tbody[\s\S]*?<\/tbody>/.exec(html)[0];
      const row = (name) => text(new RegExp(`<tr[^>]*>(?:(?!</tr>)[\\s\\S])*${name}[\\s\\S]*?</tr>`).exec(body)[0]);
      assert.match(row("Hadi Historic"), /Hadi Historic .*\+97455557001 .*whatsapp.* 1 .*Not linked .*3 Mar 2022/i);
      assert.match(row("Wael Web"), /Wael Web .*\+97455557101 .*website.* 1 .*Not linked .*1 Jan 2023/i);
      assert.match(row("Waleed Web"), / 0 .*Not linked .*5 May 2025/);
      assert.match(row("هدى التاريخية"), /1 Jan 2024/);
      assert.match(row("Cancel Web"), / 2 /, "the Orders column still counts every order, cancelled included");
    });

    it("the page's title, the description, the New customer button and the summary line are as they were", async () => {
      const html = await render();
      assert.match(html, /<h1[^>]*>Customers<\/h1>/);
      assert.match(html, /Search by name, code, phone or email\./);
      assert.match(html, /New customer/);
      assert.equal(inner(html, "customers-summary"), `${read("select count(*) from public.customers")} customers`);
      assert.match(text(html), /All customers/);
      const searched = await render({ q: "web" });
      assert.match(text(searched), /Results for “web”/);
      assert.equal(inner(searched, "customers-summary"), "3 customers", "Wael, Waleed and Cancel Web (the Arabic name has no Latin letters)");
      const none = await render({ q: "zzz-nobody" });
      assert.match(text(none), /No customer matches that search\./);
      assert.equal(inner(none, "customers-summary"), "No customers match");
    });
  });

  // =================================================================================================================
  describe("who sees what", () => {
    it("an ordinary staff member (who may read orders) sees the same page as the owner: the seven sorts and the spending column", async () => {
      const html = await render({ sort: "spent_desc" }, asStaff());
      assert.deepEqual(headers(html), ["Customer", "Code", "Phone", "Source", "Orders", "Total spent", "Website account", "Since"]);
      assert.deepEqual(customerLinks(html), dbOrder("spent_desc", null, AS.sam));
      assert.equal(count(html, /data-testid="customers-sort-[a-z_]+"[^>]*>/g) >= 7, true);
    });

    it("a person who may read customers but not orders: a total-spent sort in the address falls back to the default, with no error and no figure anywhere", async () => {
      for (const sort of ["spent_desc", "spent_asc"]) {
        const html = await render({ sort }, asLookup());
        assert.equal(inner(html, "customers-sort-current"), LABELS.historical_first, `${sort}: shown as the default`);
        assert.equal(/Total spent|total spent/.test(html), false);
        assert.equal(/QAR /.test(html), false, "no money figure on the page at all");
        assert.deepEqual(headers(html), COLUMNS);
        assert.deepEqual(customerLinks(html), dbOrder("historical_first", null, AS_LOOKUP));
        assert.equal(count(html, /<th [^>]*data-group[^>]*>Historical Customers<\/th>/g), 1);
      }
      const name = await render({ sort: "name_asc" }, asLookup());
      assert.deepEqual(customerLinks(name), dbOrder("name_asc", null, AS_LOOKUP), "the other sorts work as for everyone");
    });

    it("nothing about cost, profit, margin, receipts or suppliers is on the page, for anyone and under any sort", async () => {
      for (const ctx of [{}, asStaff(), asLookup()]) {
        for (const sort of SORTS) {
          const page = text(await render({ sort }, ctx));
          assert.equal(PRIVATE.test(page), false, `${sort}: ${PRIVATE.exec(page)?.[0]}`);
        }
      }
    });
  });

  // =================================================================================================================
  describe("more than 50 customers: the pager, and every page is one slice of the one list", () => {
    before(() => {
      // 58 more website customers, one a day from 1 Jan 2021, named Bulk 01..58 (so 68 customers in all)
      db.commit(`insert into public.customers (id, full_name, phone, source)
        select gen_random_uuid(), 'Bulk ' || lpad(n::text, 2, '0'), '+9745555' || lpad((8000 + n)::text, 4, '0'), 'website' from generate_series(1, 58) n;`);
      rewrite(`with n as (select id, row_number() over (order by full_name) as i from public.customers where full_name like 'Bulk %')
               update public.customers c set created_at = timestamptz '2021-01-01 09:00+00' + (n.i * interval '1 day') from n where n.id = c.id;`);
    });

    it("a page holds 50 customers; the pager says which page this is, carries the sort and the search, and links to the other page", async () => {
      const total = Number(read("select count(*) from public.customers"));
      assert.equal(total, 68);
      const first = await render({ sort: "name_asc" });
      assert.equal(customerLinks(first).length, 50);
      assert.equal(inner(first, "customers-page-of"), "Page 1 of 2");
      assert.equal(inner(first, "customers-summary"), "Showing 1–50 of 68 customers");
      assert.equal(hrefOf(first, "customers-next"), "/admin/customers?sort=name_asc&page=2");
      assert.equal(tag(first, "customers-prev").includes("aria-disabled"), true, "no earlier page");
      const second = await render({ sort: "name_asc", page: "2" });
      assert.equal(customerLinks(second).length, 18);
      assert.equal(inner(second, "customers-summary"), "Showing 51–68 of 68 customers");
      assert.equal(hrefOf(second, "customers-prev"), "/admin/customers?sort=name_asc");
      assert.equal(tag(second, "customers-next").includes("aria-disabled"), true, "no later page");
      assert.deepEqual([...customerLinks(first), ...customerLinks(second)], dbOrder("name_asc"), "the two pages are the one list, in order, with no repeat and no gap");
    });

    it("every sort, page by page, is the database's list; the default page 1 holds the 50 oldest historical-first customers", async () => {
      for (const sort of SORTS) {
        const a = customerLinks(await render({ sort }));
        const b = customerLinks(await render({ sort, page: "2" }));
        assert.deepEqual([...a, ...b], dbOrder(sort), sort);
        assert.equal(new Set([...a, ...b]).size, 68, `${sort}: no customer on both pages`);
      }
      const first = await render();
      assert.equal(count(first, /<th [^>]*data-group[^>]*>Historical Customers<\/th>/g), 1);
      assert.equal(count(first, /<th [^>]*data-group[^>]*>Website Customers<\/th>/g), 1, "the heading is written once, where the group starts");
      const second = await render({ page: "2" });
      assert.equal(/Historical Customers/.test(second), false, "no historical customer is left for page 2: the website heading starts the continued group");
      assert.equal(count(second, /<th [^>]*data-group[^>]*>Website Customers<\/th>/g), 1, "the second page names the group it is in");
    });

    it("a search is paged too: its matches are counted, sorted and cut in the database", async () => {
      const html = await render({ q: "bulk", sort: "spent_asc", page: "2" });
      assert.equal(inner(html, "customers-summary"), "Showing 51–58 of 58 customers");
      assert.equal(hrefOf(html, "customers-prev"), "/admin/customers?q=bulk&sort=spent_asc");
      assert.deepEqual([...customerLinks(await render({ q: "bulk", sort: "spent_asc" })), ...customerLinks(html)], dbOrder("spent_asc", "bulk"));
    });

    it("a page past the end shows the last page; page 0 or junk shows the first; and with 50 or fewer matches there is no pager at all", async () => {
      const past = await render({ page: "99", sort: "oldest" });
      assert.equal(inner(past, "customers-page-of"), "Page 2 of 2");
      assert.equal(customerLinks(past).length, 18);
      assert.equal(inner(await render({ page: "0" }), "customers-page-of"), "Page 1 of 2");
      assert.equal(inner(await render({ page: "abc" }), "customers-page-of"), "Page 1 of 2");
      const small = await render({ q: "historic" });
      assert.equal(has(small, "customers-pager"), false, "50 or fewer matches show no pager");
      assert.equal(inner(small, "customers-summary"), "2 customers");
    });

    it("sorting by the lowest total spent over 68 customers still shows every customer once across the two pages (ties broken by the same order each time)", async () => {
      const once = [...customerLinks(await render({ sort: "spent_asc" })), ...customerLinks(await render({ sort: "spent_asc", page: "2" }))];
      const again = [...customerLinks(await render({ sort: "spent_asc" })), ...customerLinks(await render({ sort: "spent_asc", page: "2" }))];
      assert.deepEqual(once, again);
      assert.equal(new Set(once).size, 68);
    });
  });
});
