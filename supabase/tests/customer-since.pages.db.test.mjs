// THE STAFF'S CUSTOMER PAGE SHOWS THE SAME "CUSTOMER SINCE" AS THE CUSTOMERS LIST. A real PostgreSQL 16, the real migrations, the real staff functions
// (admin.get_customer, admin.customer_orders, admin.list_customers_page) and the REAL pages rendered with React's server renderer under the loader in
// support/page-render-loader.mjs. Only the sign-in is stubbed. Every name and amount is synthetic.
//
// Before this correction the list showed a historical customer's first purchase date while the customer's own page showed customers.created_at, which for an
// imported customer is the day the owner imported the record. Now every customer, of every kind, has the same date on both screens, and customers.created_at is untouched.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createRequire, register } from "node:module";
import { after, before, describe, it } from "node:test";
import { findPgBin } from "./harness.mjs";
import { AS, startDatabase } from "./fixtures.mjs";
import { lines, makeHelpers, ONE, seedIdempotencyFixtures } from "./support/idempotency-helpers.mjs";
import { refundApi } from "./support/refund-api.mjs";

const haveServer = Boolean(findPgBin());
if (!haveServer && process.env.M1_REQUIRE_PG === "1") throw new Error("M1_REQUIRE_PG=1 but no PostgreSQL server programs were found (set PG_BIN)");
const suite = haveServer ? describe : describe.skip;

register("./support/page-render-loader.mjs", import.meta.url);
const require = createRequire(import.meta.url);
const { renderToStaticMarkup } = require("react-dom/server");

const text = (html) => html.replace(/<[^>]+>/g, " ").replace(/&amp;/g, "&").replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/\s+/g, " ").trim();
const lit = (v) => (v === null || v === undefined ? "null" : `'${String(v).replaceAll("'", "''")}'`);
const sinceOf = (html) => /Customer since (.+?) Website account/.exec(text(html))?.[1] ?? null;

suite("the staff's customer page and the Customers list agree on Customer since", () => {
  let db;
  let h;
  let customerPage;
  let format;
  let ownerPerms;
  let staffPerms;
  let lookupPerms;
  const who = {};
  const LOOKUP = "00000000-0000-4000-8000-0000000000d1";

  const read = (sql, as = "") => lines(db.ok(/;\s*$/.test(sql) ? sql : `${sql};`, as)).pop() ?? "";
  const q = (sql, as) => JSON.parse(read(sql, as));
  const rewrite = (script) => db.commit(`set local session_replication_role = replica;\n${script}`);
  const apiFor = (as) => ({
    ...refundApi((sql) => q(sql, as)),
    getCustomer: async (id) => q(`select admin.get_customer(${lit(id)})::text`, as),
    claimCodes: async () => [],
    customerAccounts: async () => [],
    customerMergeOverview: async () => ({ duplicates: [], merges: [] }),
    customerOrders: async (id, limit = 25, offset = 0) => q(`select admin.customer_orders(${lit(id)}, ${limit}, ${offset})::text`, as),
  });
  async function renderDetail(id, { as = AS.olivia, permissions = ownerPerms } = {}) {
    globalThis.__M1_STAFF__ = { staff: { email: "owner@example.test" }, permissions, api: apiFor(as) };
    return renderToStaticMarkup(await customerPage.default({ params: Promise.resolve({ id }) }));
  }
  const addCustomer = (name, phone, created, source = "website") => {
    const id = randomUUID();
    db.commit(`insert into public.customers (id, full_name, phone, source) values ('${id}', ${lit(name)}, ${lit(phone)}, '${source}');`);
    rewrite(`update public.customers set created_at = '${created}', updated_at = '${created}' where id = '${id}';`);
    who[name] = id;
    return id;
  };
  const historicalOrder = (customer, total, completedOn) => {
    const id = h.make(ONE(total), customer);
    rewrite(`update public.orders set origin = 'historical_import', status = 'delivered', placed_via = 'whatsapp', completed_at = timestamptz '${completedOn} 12:00+03' where id = '${id}';`);
    return id;
  };
  const listRows = (as = AS.olivia) => q(`select admin.list_customers_page(null, 'oldest', 1, 100)::text`, as).rows;
  const createdDay = (id) => format.formatDay(read(`select to_char(created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') from public.customers where id = '${id}'`));

  before(async () => {
    db = startDatabase({ schedule: "confirmed" });
    seedIdempotencyFixtures(db);
    h = makeHelpers(db);
    db.commit(`insert into auth.users (id, email) values ('${LOOKUP}', 'lookup@example.test');
      insert into private.staff_roles (code, description) values ('lookup', 'TEST ONLY: may read customers and nothing else');
      insert into private.role_permissions (role_code, permission_code) values ('lookup', 'customers.read');
      insert into private.staff_members (user_id, role_code, display_name, is_active) values ('${LOOKUP}', 'lookup', 'Lookup (test)', true);`);
    const perms = (as) => new Set(JSON.parse(read("select coalesce(jsonb_agg(p), '[]'::jsonb)::text from admin.my_permissions() p", as)));
    ownerPerms = perms(AS.olivia);
    staffPerms = perms(AS.sam);
    lookupPerms = perms(AS_LOOKUP());

    // Records the owner imported on 1 Oct 2026 (created_at), for purchases made long before:
    const hadi = addCustomer("Hadi Historic", "+97455557001", "2026-10-01T09:00:00Z", "whatsapp");
    historicalOrder(hadi, 150_000, "2024-09-02"); // three purchases; the earliest is listed second
    historicalOrder(hadi, 300_000, "2024-03-10");
    historicalOrder(hadi, 40_000, "2025-07-07");
    const hala = addCustomer("Hala Historic", "+97455557002", "2026-10-01T09:00:00Z", "whatsapp");
    historicalOrder(hala, 250_000, "2023-07-07");
    h.make(ONE(180_000), hala); // Hala has since ordered on the website too
    const hamad = addCustomer("هدى التاريخية", "+97455557003", "2026-10-01T09:00:00Z", "whatsapp");
    historicalOrder(hamad, 120_000, "2022-12-31"); // the last day of a year: the Qatar date must not slip into the next one
    // Website customers: their own profile date, whatever orders they have
    h.make(ONE(300_000), addCustomer("Wael Web", "+97455557101", "2023-01-01T09:00:00Z"));
    addCustomer("Waleed Web", "+97455557102", "2025-05-05T09:00:00Z"); // no orders at all
    const cancel = addCustomer("Cancel Web", "+97455557103", "2025-09-09T09:00:00Z");
    h.cancel(h.confirmed(77_000, cancel));
    customerPage = await import("../../src/app/admin/customers/[id]/page.tsx");
    format = await import("../../src/lib/staff/format.ts");
  });
  after(() => db?.stop());

  function AS_LOOKUP() {
    // a staff member who may read customers and NOT orders
    return `reset role;\nselect set_config('request.jwt.claims', '${JSON.stringify({ sub: LOOKUP, role: "authenticated", aal: "aal2" })}', true);\nset local role authenticated;\n`;
  }

  it("every customer's own page shows exactly the day the Customers list shows as Since, for every kind of customer", async () => {
    const rows = listRows();
    assert.ok(rows.length >= 9, "the fixture customers and the six above");
    for (const r of rows) {
      const page = sinceOf(await renderDetail(r.id));
      assert.equal(page, format.formatDay(r.customer_since), `${r.full_name}: the customer page and the list agree`);
    }
  });

  it("a historical customer's page shows the first purchase, not the day the record was imported", async () => {
    const hadiPage = sinceOf(await renderDetail(who["Hadi Historic"]));
    assert.equal(hadiPage, format.formatDay("2024-03-10T09:00:00Z"), "the earliest of her three purchases (10 March 2024)");
    assert.notEqual(hadiPage, createdDay(who["Hadi Historic"]), "and not the import day");
    assert.equal(sinceOf(await renderDetail(who["Hala Historic"])), format.formatDay("2023-07-07T09:00:00Z"), "a customer who has also ordered on the website is still as old as the first historical purchase");
    assert.equal(sinceOf(await renderDetail(who["هدى التاريخية"])), format.formatDay("2022-12-31T09:00:00Z"), "the completion day at noon Qatar time, not a day earlier or later");
  });

  it("a website customer's page shows the profile's own creation date, with or without orders", async () => {
    assert.equal(sinceOf(await renderDetail(who["Wael Web"])), format.formatDay("2023-01-01T09:00:00Z"));
    assert.equal(sinceOf(await renderDetail(who["Waleed Web"])), format.formatDay("2025-05-05T09:00:00Z"), "no orders at all");
    assert.equal(sinceOf(await renderDetail(who["Cancel Web"])), format.formatDay("2025-09-09T09:00:00Z"), "a cancelled website order changes nothing");
  });

  it("ordinary staff (who may read orders) see the same dates as the owner", async () => {
    for (const name of ["Hadi Historic", "Hala Historic", "Wael Web"]) assert.equal(sinceOf(await renderDetail(who[name], { as: AS.sam, permissions: staffPerms })), sinceOf(await renderDetail(who[name])), name);
  });

  it("a person who may read customers but NOT orders is not sent the orders, so the page can only show the profile's creation date (the one known gap: no real role is like this)", async () => {
    // Documented, not hidden: the orders are what the page derives the date from, and they are private to people who may read orders.
    const html = await renderDetail(who["Hadi Historic"], { as: AS_LOOKUP(), permissions: lookupPerms });
    assert.equal(lookupPerms.has("orders.read"), false);
    assert.equal(sinceOf(html), createdDay(who["Hadi Historic"]));
    assert.equal(/Order history/.test(html), true, "the page still renders for them");
  });

  it("customers.created_at is never changed by showing any of this, and no private word reaches the page", async () => {
    const digest = () => read(`select md5(string_agg(created_at::text || updated_at::text, ',' order by id)) from public.customers`);
    const before = digest();
    for (const r of listRows()) await renderDetail(r.id);
    assert.equal(digest(), before);
    // The owner's page legitimately carries the staff-only refund summary ("Product cost recovered (staff only)"), so the check is made on what a person who may read
    // customers but not orders or refunds is sent: none of the private words reaches it.
    const page = text(await renderDetail(who["Hadi Historic"], { as: AS_LOOKUP(), permissions: lookupPerms }));
    assert.doesNotMatch(page, /\b(cost|costs|profit|margin|receipt|receipts|supplier|recovered|recovery)\b/i);
  });
});
