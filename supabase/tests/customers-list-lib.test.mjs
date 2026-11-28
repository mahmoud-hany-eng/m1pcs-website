// The Customers list's address-bar rules: the pure logic that needs no server, no database and no browser. LOCAL tests with plain inputs.
// What the database does with the choices is proved in customers-sort.db.test.mjs; how the page draws them in customers-sort.pages.db.test.mjs and
// customers-sort.layout.browser.test.mjs.
import assert from "node:assert/strict";
import { register } from "node:module";
import { describe, test } from "node:test";

register("./support/alias-loader.mjs", import.meta.url);

let list = null;
let skip = false;
try {
  list = await import("../../src/lib/staff/customers-list.ts");
} catch (error) {
  if (process.env.M1_REQUIRE_PG === "1") throw error;
  skip = `this Node version cannot import TypeScript directly (${error.code ?? error.message}); use Node 22.18 or newer`;
}

describe("the Customers list's choices in the address bar", { skip }, () => {
  test("the seven sorts, in this order, with exactly these words; the first is the default", () => {
    assert.deepEqual(
      list.CUSTOMER_SORTS.map((s) => [s.value, s.label]),
      [
        ["historical_first", "Historical first (oldest first)"],
        ["oldest", "Oldest customers first"],
        ["newest", "Newest customers first"],
        ["name_asc", "Customer name: A–Z"],
        ["name_desc", "Customer name: Z–A"],
        ["spent_desc", "Highest total spent"],
        ["spent_asc", "Lowest total spent"],
      ],
    );
    assert.equal(list.DEFAULT_SORT, "historical_first");
    assert.equal(list.sortLabel(list.DEFAULT_SORT), "Historical first (oldest first)");
  });

  test("the button's wording is the label of whichever sort is in force, for every sort", () => {
    for (const s of list.CUSTOMER_SORTS) assert.equal(list.sortLabel(s.value), s.label);
    assert.equal(list.sortLabel("nonsense"), "Historical first (oldest first)", "an unknown value never shows a blank button");
  });

  test("the two total-spent sorts are offered only to a person who may read orders", () => {
    assert.deepEqual(list.sortsFor(true).map((s) => s.value), ["historical_first", "oldest", "newest", "name_asc", "name_desc", "spent_desc", "spent_asc"]);
    assert.deepEqual(list.sortsFor(false).map((s) => s.value), ["historical_first", "oldest", "newest", "name_asc", "name_desc"]);
    assert.equal(list.isSpendSort("spent_desc"), true);
    assert.equal(list.isSpendSort("spent_asc"), true);
    for (const s of ["historical_first", "oldest", "newest", "name_asc", "name_desc"]) assert.equal(list.isSpendSort(s), false, s);
  });

  test("no choices at all is the default: no search, historical first, page 1", () => {
    assert.deepEqual(list.parseCustomersListQuery({}), { q: "", sort: "historical_first", page: 1 });
    assert.deepEqual(list.parseCustomersListQuery({}), list.DEFAULT_QUERY);
  });

  test("every choice is read; anything unreadable falls back to its default instead of failing", () => {
    assert.deepEqual(list.parseCustomersListQuery({ q: "  Ali  ", sort: "spent_desc", page: "3" }), { q: "Ali", sort: "spent_desc", page: 3 });
    for (const sort of list.CUSTOMER_SORTS) assert.equal(list.parseCustomersListQuery({ sort: sort.value }).sort, sort.value);
    for (const junk of ["cheapest", "NEWEST", "newest ", "", "historical", "__proto__", "name"]) assert.equal(list.parseCustomersListQuery({ sort: junk }).sort, "historical_first", `sort=${junk}`);
    for (const page of ["0", "-4", "abc", "1.5", "", "1e3", "9999999"]) {
      const parsed = list.parseCustomersListQuery({ page }).page;
      assert.ok(Number.isInteger(parsed) && parsed >= 1, `page=${page} gives ${parsed}`);
    }
    assert.equal(list.parseCustomersListQuery({ page: "0" }).page, 1);
    assert.equal(list.parseCustomersListQuery({ page: "-4" }).page, 1);
    assert.equal(list.parseCustomersListQuery({ page: "abc" }).page, 1);
    assert.ok(list.parseCustomersListQuery({ page: "99999999" }).page <= 100_000, "an absurd page is capped");
  });

  test("a repeated parameter uses the first value (the address can carry two)", () => {
    assert.deepEqual(list.parseCustomersListQuery({ q: ["Ali", "Bob"], sort: ["oldest", "newest"], page: ["2", "9"] }), { q: "Ali", sort: "oldest", page: 2 });
  });

  test("the search text is trimmed and cut at 80 characters, so it can never grow the address or the query", () => {
    assert.equal(list.parseCustomersListQuery({ q: "x".repeat(200) }).q.length, 80);
    assert.equal(list.parseCustomersListQuery({ q: "   " }).q, "");
  });

  test("a total-spent sort in the address of a person who may not read orders falls back to the default (the database would refuse it)", () => {
    assert.equal(list.parseCustomersListQuery({ sort: "spent_desc" }, { canSeeSpend: false }).sort, "historical_first");
    assert.equal(list.parseCustomersListQuery({ sort: "spent_asc" }, { canSeeSpend: false }).sort, "historical_first");
    assert.equal(list.parseCustomersListQuery({ sort: "spent_desc" }, { canSeeSpend: true }).sort, "spent_desc");
    assert.equal(list.parseCustomersListQuery({ sort: "name_desc" }, { canSeeSpend: false }).sort, "name_desc", "the other sorts are open to everyone");
  });

  test("every default is left out of the address: the plain page is just /admin/customers", () => {
    assert.equal(list.customersQueryString(list.DEFAULT_QUERY), "");
    assert.equal(list.customersHref(list.DEFAULT_QUERY), "/admin/customers");
    assert.equal(list.customersHref({ q: "", sort: "historical_first", page: 1 }), "/admin/customers");
    assert.equal(list.customersHref({ q: "", sort: "newest", page: 1 }), "/admin/customers?sort=newest");
    assert.equal(list.customersHref({ q: "ali", sort: "name_asc", page: 2 }), "/admin/customers?q=ali&sort=name_asc&page=2");
  });

  test("choosing a sort goes back to page 1 and keeps the search; choosing a page keeps both", () => {
    const here = { q: "test", sort: "oldest", page: 3 };
    assert.equal(list.customersHref(here, { sort: "name_asc", page: 1 }), "/admin/customers?q=test&sort=name_asc");
    assert.equal(list.customersHref(here, { page: 4 }), "/admin/customers?q=test&sort=oldest&page=4");
    assert.equal(list.customersHref(here, { sort: "historical_first", page: 1 }), "/admin/customers?q=test", "the default sort leaves no sort in the address");
  });

  test("what the page writes into the address it reads back unchanged (refresh, Back and bookmarks show the same list)", () => {
    for (const sort of list.CUSTOMER_SORTS.map((s) => s.value)) {
      for (const q of ["", "ali", "أحمد", "a&b=c", "100% sure", "+974 5555", "x y"]) {
        for (const page of [1, 2, 17]) {
          const query = { q, sort, page };
          const back = list.parseCustomersListQuery(Object.fromEntries(new URLSearchParams(list.customersQueryString(query)).entries()));
          assert.deepEqual(back, query, JSON.stringify(query));
        }
      }
    }
  });

  test("the summary line: the whole list when it fits, a range when it does not, and a plain sentence for none", () => {
    assert.equal(list.summaryText({ total: 0, first: 0, last: 0 }), "No customers match");
    assert.equal(list.summaryText({ total: 1, first: 1, last: 1 }), "1 customer");
    assert.equal(list.summaryText({ total: 19, first: 1, last: 19 }), "19 customers");
    assert.equal(list.summaryText({ total: 120, first: 1, last: 50 }), "Showing 1–50 of 120 customers");
    assert.equal(list.summaryText({ total: 120, first: 101, last: 120 }), "Showing 101–120 of 120 customers");
  });

  test("the two group headings of the default sort, in the owner's words", () => {
    assert.deepEqual(list.GROUP_LABELS, { historical: "Historical Customers", website: "Website Customers" });
  });

  test("a page holds up to 50 customers, as the page always has", () => {
    assert.equal(list.PAGE_SIZE, 50);
  });
});
