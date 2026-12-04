// THE CUSTOMERS PAGE, SORTED AND PAGED BY THE DATABASE. A real PostgreSQL 16, the real migrations, the real staff function the page calls
// (admin.list_customers_page) and the website's own gateway statement (read out of src/lib/staff/gateway.ts). Every name, phone number and amount is SYNTHETIC.
//
// The data is built the way production builds it: the historical customers come from the REAL import (CSV -> stage -> confirm), website customers and
// orders from the real staff functions (with a discount, redeemed loyalty credit, a deposit and a cancelled order), and the rest by plain inserts.
// An independent ORACLE written in JavaScript (a second implementation of the rules, over a plain dump of the tables) decides what every sort must give.
//
//   A  the default: historical customers first, oldest first (by their earliest historical COMPLETION date), then website customers by profile creation;
//   B  a historical customer stays historical: a later website account and a later website order change nothing; created_at is never touched;
//   C  oldest / newest: one combined list by the effective customer-since date;
//   D  names, English and Arabic, A-Z and Z-A, deterministically (alef forms, vowel marks and capitals fold together);
//   E  total spent: the sum of FINAL NET order prices, historical and website, cancelled excluded, never the gross, never what was paid;
//   F  search, then sort, then page: the same matches as the earlier search, in order, across pages, with no duplicate, no gap and stable ties;
//   G  nothing private: no cost or profit anywhere, total spent only with orders.read, every refusal;
//   H  the migration adds exactly two functions and changes nothing else, and can be run again.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { register } from "node:module";
import { after, before, describe, it } from "node:test";
import { asRole, findPgBin } from "./harness.mjs";
import { AS, startDatabase } from "./fixtures.mjs";
import { lines, makeHelpers, newKey, ONE, seedIdempotencyFixtures } from "./support/idempotency-helpers.mjs";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ROOT } from "./support/browser.mjs";

register("./support/alias-loader.mjs", import.meta.url);

const haveServer = Boolean(findPgBin());
if (!haveServer && process.env.M1_REQUIRE_PG === "1") throw new Error("M1_REQUIRE_PG=1 but no PostgreSQL server programs were found (set PG_BIN)");

let lib = null;
let skipReason = false;
try {
  lib = { p: await import("../../src/lib/staff/historical/parse.ts"), pl: await import("../../src/lib/staff/historical/payload.ts") };
} catch (error) {
  if (process.env.M1_REQUIRE_PG === "1") throw error;
  skipReason = `this Node version cannot import TypeScript directly (${error.code ?? error.message}); use Node 22.18 or newer`;
}
const suite = haveServer && !skipReason ? describe : describe.skip;

const MIGRATION = "20261129120000_customers_sorted_list.sql";
const FN = "admin.list_customers_page(text, text, integer, integer)";
const SORTS = ["historical_first", "oldest", "newest", "name_asc", "name_desc", "spent_desc", "spent_asc"];
const lit = (v) => (v === null || v === undefined ? "null" : typeof v === "number" ? String(v) : `'${String(v).replaceAll("'", "''")}'`);
const LOOKUP = "00000000-0000-4000-8000-0000000000d1"; // staff with ONLY customers.read
const AS_LOOKUP = asRole({ sub: LOOKUP, aal: "aal2" });
const TS = `'YYYY-MM-DD"T"HH24:MI:SS.US'`;

// ---- the ORACLE: the rules, written a second time, over a plain dump of the tables ------------------------------------------------------------------
const nameKey = (name) =>
  name
    .replace(/[A-Z]/g, (c) => c.toLowerCase())
    .replace(/[آأإٱ]/g, "ا")
    .replace(/ى/g, "ي")
    .replace(/ة/g, "ه")
    .replace(/[ً-ٰٟـ]/g, "")
    .replace(/\s+/g, " ")
    .trim();
const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const by = (key, dir = 1) => (a, b) => dir * cmp(key(a), key(b));
const chain = (...fns) => (a, b) => {
  for (const f of fns) {
    const r = f(a, b);
    if (r) return r;
  }
  return 0;
};
const TAIL = [by((c) => c.since), by((c) => c.created), by((c) => c.key), by((c) => c.id)];
const SORTERS = {
  historical_first: chain(by((c) => (c.historical ? 0 : 1)), ...TAIL),
  oldest: chain(...TAIL),
  newest: chain(by((c) => c.since, -1), ...TAIL),
  name_asc: chain(by((c) => c.key), ...TAIL),
  name_desc: chain(by((c) => c.key, -1), ...TAIL),
  spent_desc: chain(by((c) => c.spent, -1), ...TAIL),
  spent_asc: chain(by((c) => c.spent), ...TAIL),
};
function facts(dump) {
  return dump.customers.map((c) => {
    const mine = dump.orders.filter((o) => o.customer === c.id);
    const hist = mine.filter((o) => o.origin === "historical_import");
    return {
      id: c.id,
      name: c.name,
      key: nameKey(c.name),
      created: c.created,
      historical: hist.length > 0,
      since: hist.length > 0 ? hist.map((o) => o.completed).sort()[0] : c.created,
      spent: mine.filter((o) => o.status !== "cancelled").reduce((sum, o) => sum + Number(o.net), 0),
      orders: mine.length,
    };
  });
}
const expectedOrder = (dump, sort, keep = () => true) => facts(dump).filter(keep).sort(SORTERS[sort]).map((c) => c.id);

// ---- synthetic import data -------------------------------------------------------------------------------------------------------------------------
const qatarToday = () => {
  const q = new Date(Date.now() + 3 * 3_600_000);
  return { y: q.getUTCFullYear(), m: q.getUTCMonth() + 1, d: q.getUTCDate() };
};
const HEADER = "Customer,Phone Number,Date,Revenue,Cost,Profit,Month,Receipt\n";
const csvOf = (rows) =>
  HEADER +
  rows
    .map(([name, phone, date, revenue, cost = ""]) => {
      const profit = cost === "" ? "" : String(Number(revenue) - Number(cost));
      return [name, phone, date, revenue, cost, profit, "", ""].map((c) => (/[",\n]/.test(String(c)) ? `"${String(c).replaceAll('"', '""')}"` : String(c))).join(",");
    })
    .join("\n") +
  "\n";
const bodyOf = (text) => {
  const a = lib.p.analyzeHistoricalCsv(text, { today: qatarToday(), ratePerPointMinor: 1000 });
  assert.equal(a.ok, true, a.message);
  return JSON.stringify(lib.pl.stagePayload(a, "synthetic"));
};
// One row per purchase: [name, phone, date, revenue (QAR), direct cost (QAR)]
const HISTORICAL = [
  ["Yasser Historic", "+974 5555 7007", "2022-05-05", "1200", "700"],
  ["Aisha Historic", "+974 5555 7002", "2023-12-20", "2000", "1200"],
  ["Zeyad Historic", "+974 5555 7001", "2024-09-02", "1500", "900"], // the LATER purchase is listed first on purpose: since is the earliest completion, not the first row
  ["Zeyad Historic", "+974 5555 7001", "2024-03-10", "3000", "1800"],
  ["Zeyad Historic", "+974 5555 7001", "2025-07-07", "400", "250"],
  ["أحمد التاريخي", "+974 5555 7003", "2024-03-10", "1000", "600"], // the same earliest day as Zeyad's: a tie in "customer since"
  ["احمد آخر", "+974 5555 7004", "2025-04-04", "700", "400"],
  ["Bader Historic", "+974 5555 7005", "2025-01-15", "800", "500"],
  ["بدر الخليج", "+974 5555 7006", "2025-02-01", "5000", "3000"],
];

suite("the Customers page: sorted, searched and paged by the database", () => {
  let db;
  let h;
  const who = { zeyad: null };
  const made = {};
  const last = (out) => lines(out).pop() ?? "";
  const J = (out) => JSON.parse(last(out));
  const read = (sql, as = "") => last(db.ok(/;\s*$/.test(sql) ? sql : `${sql};`, as));
  const commit = (sql, as = AS.olivia) => db.commit(`${as}${/;\s*$/.test(sql) ? sql : `${sql};`}`);
  const rewrite = (script) => db.commit(`set local session_replication_role = replica;\n${script}`);
  const list = ({ search = null, sort = "historical_first", page = 1, size = 50 } = {}, as = AS.olivia) =>
    JSON.parse(read(`select admin.list_customers_page(${lit(search)}, ${lit(sort)}, ${page}, ${size})::text`, as));
  const all = (sort = "historical_first", search = null, as = AS.olivia) => list({ search, sort, size: 100 }, as).rows;
  const ids = (rows) => rows.map((r) => r.id);
  const names = (rows) => rows.map((r) => r.full_name);
  const dump = () =>
    JSON.parse(
      read(`select json_build_object(
        'customers', (select json_agg(json_build_object('id', id, 'name', full_name, 'created', to_char(created_at at time zone 'UTC', ${TS}))) from public.customers),
        'orders', (select json_agg(json_build_object('customer', customer_id, 'origin', origin, 'status', status, 'net', net_payable_minor,
                                                     'completed', case when completed_at is null then null else to_char(completed_at at time zone 'UTC', ${TS}) end)) from public.orders)
      )::text`),
    );
  const digest = (table) => read(`select md5(coalesce(string_agg(md5(x::text), '' order by md5(x::text)), '')) from ${table} x`);

  const addCustomer = ({ name, phone = null, email = null, source = "website", created = null }) => {
    const id = randomUUID();
    db.commit(`insert into public.customers (id, full_name, phone, email, source) values ('${id}', ${lit(name)}, ${lit(phone)}, ${lit(email)}, '${source}');`);
    if (created) rewrite(`update public.customers set created_at = '${created}', updated_at = '${created}' where id = '${id}';`);
    return id;
  };
  // A website order through the real staff function (as staff), for QAR `total` (in minor units), optionally cancelled the way staff cancel (on hold, then cancelled).
  const order = (customer, total, { cancelled = false } = {}) => {
    const id = cancelled ? h.confirmed(total, customer) : h.make(ONE(total), customer); // an order can be put on hold and cancelled once it is confirmed
    if (cancelled) h.cancel(id);
    return id;
  };
  // A discounted order with redeemed points through the website's own priced statement (as the owner), then confirmed and given a deposit.
  const pricedOrder = (customer) => {
    const r = h.viaGateway(h.OLIVIA, "create_order_priced", [customer, JSON.stringify(ONE(200_000)), null, null, newKey("sort-priced"), JSON.stringify({ mode: "fixed", amount_minor: 10_000, reason: "owner discount for the sorting test" }), 100, 189_000, 30_000]);
    assert.equal(r.ok, true, r.err);
    return r.id.trim();
  };
  const importHistorical = (rows) => {
    const staged = J(commit(`select admin.hist_stage_batch($j$${bodyOf(csvOf(rows))}$j$::jsonb)`));
    const got = J(commit(`select admin.hist_get_batch('${staged.batch_id}')`));
    assert.equal(got.blocking, 0, JSON.stringify(got.flags.filter((f) => f.severity === "error" && !f.resolved)));
    const confirm = {
      phrase: `IMPORT ${got.totals.orders} ORDERS`,
      attest: { date_is_completion_date: true, revenue_is_final_payable: true, orders_fully_paid: true, costs_complete: true },
      expected: { orders: got.totals.orders, revenue_minor: got.totals.revenue_minor, cost_minor: got.totals.cost_minor, points: got.totals.points },
    };
    J(commit(`select admin.hist_commit_batch('${staged.batch_id}', $c$${JSON.stringify(confirm)}$c$::jsonb, false)`));
    return staged.batch_id;
  };

  before(() => {
    db = startDatabase({ schedule: "confirmed" });
    seedIdempotencyFixtures(db);
    h = makeHelpers(db);
    // A staff member with ONLY customers.read: may list customers, may not read orders.
    db.commit(`insert into auth.users (id, email) values ('${LOOKUP}', 'lookup@example.test');
      insert into private.permissions (code, description) values ('test.none', 'a permission nobody needs') on conflict do nothing;
      insert into private.staff_roles (code, description) values ('lookup', 'TEST ONLY: may read customers and nothing else');
      insert into private.role_permissions (role_code, permission_code) values ('lookup', 'customers.read');
      insert into private.staff_members (user_id, role_code, display_name, is_active) values ('${LOOKUP}', 'lookup', 'Lookup (test)', true);`);

    // ---- the historical customers, by the real import ----
    importHistorical(HISTORICAL);

    // ---- website customers (created on known days), with orders of every kind ----
    const dina = addCustomer({ name: "Dina Web", phone: "+97455557101", created: "2023-06-01T09:00:00Z" });
    order(dina, 300_000);
    const carol = addCustomer({ name: "Carol Web", phone: "+97455557102", email: "carol.web@example.test", created: "2026-01-05T09:00:00Z" });
    db.commit(`${AS.olivia}select admin.adjust_loyalty('${carol}', 300, 'points for the sorting test');`);
    made.discounted = pricedOrder(carol); // QAR 2,000.00 gross, 100.00 off, 100 points (10.00) redeemed: net 1,890.00
    db.commit(`${AS.sam}select admin.transition_order('${made.discounted}', 'awaiting_deposit');`);
    assert.equal(h.pay(h.OLIVIA, made.discounted, 30_000, newKey("sort-deposit")).ok, true, "the deposit was recorded");
    made.cancelled = order(carol, 999_900, { cancelled: true });
    const cancelOnly = addCustomer({ name: "Cancel Web", phone: "+97455557103", created: "2026-03-01T09:00:00Z" });
    order(cancelOnly, 450_000, { cancelled: true });
    addCustomer({ name: "Eve Web", phone: "+97455557104", created: "2026-11-01T09:00:00Z" }); // no orders at all
    const amal = addCustomer({ name: "أمل ويب", phone: "+97455557105", created: "2026-02-10T09:00:00Z" });
    order(amal, 123_400);
    const fay = addCustomer({ name: "Fay Web", phone: "+97455557106", created: "2026-02-10T09:00:00Z" }); // the same day as the line above
    order(fay, 123_400); // and the same amount
    // two customers that are identical in every sorted value: only the id can tell them apart
    for (const phone of ["+97455557107", "+97455557108"]) order(addCustomer({ name: "Twin Web", phone, created: "2026-03-03T10:00:00Z" }), 111_100);
    // diacritics and capitals: one name written three ways
    addCustomer({ name: "مُحَمَّد ـ علي", phone: "+97455557109", created: "2026-04-01T09:00:00Z" });
    addCustomer({ name: "BADER Web", phone: "+97455557110", created: "2026-04-02T09:00:00Z" });

    // ---- a historical customer who LATER creates a website account and places a website order ----
    who.zeyad = read(`select id from public.customers where full_name = 'Zeyad Historic'`);
    db.commit(`insert into auth.users (id, email) values ('00000000-0000-4000-8000-0000000000e1', 'zeyad.login@example.test');
      insert into public.customer_accounts (user_id, customer_id, linked_via) values ('00000000-0000-4000-8000-0000000000e1', '${who.zeyad}', 'self_signup');`);
    made.zeyadWeb = order(who.zeyad, 200_000);
  });
  after(() => db?.stop());

  // ===================================================================================================================
  describe("A. the default: historical customers first, oldest first, then website customers by profile creation", () => {
    it("no sort at all is the default, and the answer says so", () => {
      const a = JSON.parse(read(`select admin.list_customers_page(null, null, null, null)::text`, AS.olivia));
      assert.equal(a.sort, "historical_first");
      assert.equal(a.page, 1);
      assert.equal(a.page_size, 50);
      assert.deepEqual(ids(a.rows), ids(all("historical_first")));
      const blank = JSON.parse(read(`select admin.list_customers_page('', '  ', 1, 50)::text`, AS.olivia));
      assert.equal(blank.sort, "historical_first", "a blank sort is the default");
    });

    it("every historical customer comes before every website customer, and the two groups are exactly who has a historical order", () => {
      const rows = all();
      const flags = rows.map((r) => r.is_historical);
      const firstWebsite = flags.indexOf(false);
      assert.ok(firstWebsite > 0, "there are historical customers, then website customers");
      assert.ok(flags.slice(0, firstWebsite).every(Boolean), "no website customer among the historical ones");
      assert.ok(flags.slice(firstWebsite).every((f) => !f), "no historical customer among the website ones");
      const expectedHistorical = Number(read(`select count(distinct customer_id) from public.orders where origin = 'historical_import'`));
      assert.equal(flags.filter(Boolean).length, expectedHistorical);
      assert.equal(expectedHistorical, 7, "seven customers came from the import");
    });

    it("the historical group is ordered by each customer's EARLIEST historical completion date, oldest first (not by the row order of the file, not by the import day)", () => {
      const historical = all().filter((r) => r.is_historical);
      assert.deepEqual(names(historical), [
        "Yasser Historic", // 2022-05-05
        "Aisha Historic", // 2023-12-20
        "Zeyad Historic", // 2024-03-10 (he also bought on 2024-09-02 and 2025-07-07; the file listed the September purchase first)
        "أحمد التاريخي", // 2024-03-10, the same day: ties are broken by the folded name (Latin letters before Arabic), then the id
        "Bader Historic", // 2025-01-15
        "بدر الخليج", // 2025-02-01
        "احمد آخر", // 2025-04-04
      ]);
      const day = (r) => r.customer_since.slice(0, 10);
      assert.deepEqual(historical.map(day), ["2022-05-05", "2023-12-20", "2024-03-10", "2024-03-10", "2025-01-15", "2025-02-01", "2025-04-04"]);
    });

    it("customer-since is the completion date of the earliest historical order: the 12:00 Qatar completion stamp, never the day the profile was imported", () => {
      const rows = all();
      const zeyad = rows.find((r) => r.full_name === "Zeyad Historic");
      assert.equal(zeyad.customer_since, read(`select to_char(min(completed_at) at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS+00:00') from public.orders where customer_id = '${who.zeyad}' and origin = 'historical_import'`));
      assert.equal(read(`select (min(completed_at) at time zone 'Asia/Qatar')::date::text from public.orders where customer_id = '${who.zeyad}' and origin = 'historical_import'`), "2024-03-10");
      assert.notEqual(zeyad.customer_since.slice(0, 10), zeyad.created_at.slice(0, 10), "the import day is another date");
      assert.ok(zeyad.created_at > "2026", "the profile was created when the import ran, long after the purchase");
    });

    it("the website group comes second, oldest PROFILE first, even a website profile older than every historical purchase", () => {
      const rows = all();
      const website = rows.filter((r) => !r.is_historical);
      const created = website.map((r) => r.created_at);
      assert.deepEqual([...created].sort(), created, "ordered by profile creation");
      assert.equal(website[0].full_name, "Dina Web", "created in June 2023, before every historical customer's first purchase except two");
      assert.ok(rows.findIndex((r) => r.full_name === "Dina Web") > rows.findIndex((r) => r.full_name === "احمد آخر"), "yet it is listed after all of them in the default sort");
      for (const r of website) assert.equal(r.customer_since, r.created_at, `${r.full_name}: a website customer's since is the profile's creation`);
    });

    it("the whole default order equals the independent oracle's", () => {
      assert.deepEqual(ids(all("historical_first")), expectedOrder(dump(), "historical_first"));
    });
  });

  // ===================================================================================================================
  describe("B. a historical customer stays historical, and nothing about the profile is changed", () => {
    it("Zeyad Historic later got a website account and placed a website order: he is still in the historical group, still since 2024-03-10", () => {
      const rows = all();
      const z = rows.find((r) => r.full_name === "Zeyad Historic");
      assert.equal(z.is_historical, true);
      assert.equal(z.linked_accounts, 1, "he has a website account now");
      assert.equal(z.order_count, 4, "three historical orders and one website order");
      assert.equal(z.customer_since.slice(0, 10), "2024-03-10");
      assert.equal(z.source, "whatsapp", "his profile still says where he came from");
      assert.ok(rows.indexOf(z) < rows.findIndex((r) => !r.is_historical), "and he is above every website customer");
      assert.equal(Number(read(`select count(*) from public.orders where customer_id = '${who.zeyad}' and origin = 'platform'`)), 1);
    });

    it("customers.created_at is never changed: the listing returns exactly what the table holds, and a listing writes nothing", () => {
      const before = { customers: digest("public.customers"), orders: digest("public.orders"), ledger: digest("public.loyalty_ledger"), payments: digest("public.payments"), audit: digest("private.audit_log") };
      const rows = all("oldest");
      for (const sort of SORTS) all(sort);
      for (const r of rows) assert.equal(r.created_at, read(`select to_char(created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US+00:00') from public.customers where id = '${r.id}'`).replace(/\.?0+\+00:00$/, "+00:00").replace(/\+00:00$/, "+00:00"), `${r.full_name}: created_at as stored`);
      assert.deepEqual({ customers: digest("public.customers"), orders: digest("public.orders"), ledger: digest("public.loyalty_ledger"), payments: digest("public.payments"), audit: digest("private.audit_log") }, before);
    });
  });

  // ===================================================================================================================
  describe("C. oldest and newest customers first: one combined list by the effective customer-since date", () => {
    it("oldest: every customer in ONE list by since, ascending, so an old website profile sits among the historical customers", () => {
      const rows = all("oldest");
      assert.deepEqual(ids(rows), expectedOrder(dump(), "oldest"));
      const sinces = rows.map((r) => r.customer_since);
      assert.deepEqual([...sinces].sort(), sinces);
      assert.equal(rows[0].full_name, "Yasser Historic", "the oldest of all is the 2022 purchase");
      const dina = rows.findIndex((r) => r.full_name === "Dina Web"); // profile created 1 June 2023
      assert.ok(dina > 0 && dina < rows.findIndex((r) => r.full_name === "Aisha Historic"), "Dina Web (June 2023) sits between Yasser (2022) and Aisha (December 2023)");
      const flags = rows.map((r) => r.is_historical);
      assert.ok(flags.indexOf(false) < flags.lastIndexOf(true), "the groups are NOT forced apart: a website customer precedes a historical one");
    });

    it("newest: the exact reverse by since", () => {
      const rows = all("newest");
      assert.deepEqual(ids(rows), expectedOrder(dump(), "newest"));
      const sinces = rows.map((r) => r.customer_since);
      assert.deepEqual([...sinces].sort().reverse(), sinces);
      assert.equal(rows.at(-1).full_name, "Yasser Historic");
    });

    it("ties in since are ordered by profile creation, then the folded name, then the id: the same two customers always come in the same order", () => {
      const rows = all("oldest");
      const tie = rows.filter((r) => r.customer_since.slice(0, 10) === "2024-03-10");
      assert.deepEqual(names(tie), ["Zeyad Historic", "أحمد التاريخي"]);
      for (let i = 0; i < 3; i += 1) assert.deepEqual(ids(all("oldest")), ids(rows), `call ${i + 1} answers the same order`);
    });
  });

  // ===================================================================================================================
  describe("D. customer names, English and Arabic, A-Z and Z-A", () => {
    it("the key folds Latin capitals, the alef forms, the alef maksura, the ta marbuta, vowel marks, the tatweel and runs of spaces", () => {
      const key = (sql) => read(`select private.customer_name_key(${sql})`);
      assert.equal(key(`'  Ahmed   ALI '`), "ahmed ali");
      assert.equal(key(`chr(1571) || chr(1581) || chr(1605) || chr(1583)`), key(`chr(1575) || chr(1581) || chr(1605) || chr(1583)`), "alef with hamza above = bare alef");
      assert.equal(key(`chr(1573) || chr(1604)`), key(`chr(1575) || chr(1604)`), "alef with hamza below = bare alef");
      assert.equal(key(`chr(1570) || chr(1604)`), key(`chr(1575) || chr(1604)`), "alef with madda = bare alef");
      assert.equal(key(`chr(1605) || chr(1609)`), key(`chr(1605) || chr(1610)`), "alef maksura = ya");
      assert.equal(key(`chr(1601) || chr(1575) || chr(1591) || chr(1605) || chr(1577)`), key(`chr(1601) || chr(1575) || chr(1591) || chr(1605) || chr(1607)`), "ta marbuta = ha");
      assert.equal(key(`chr(1605) || chr(1615) || chr(1581) || chr(1614) || chr(1605) || chr(1618) || chr(1583)`), key(`chr(1605) || chr(1581) || chr(1605) || chr(1583)`), "vowel marks are ignored");
      assert.equal(key(`chr(1593) || chr(1600) || chr(1600) || chr(1604) || chr(1610)`), key(`chr(1593) || chr(1604) || chr(1610)`), "the tatweel is ignored");
      assert.equal(key(`null`), "", "no name is the empty key");
    });

    it("A-Z: Latin names first (capitals do not matter), then Arabic names alphabetically; every customer once", () => {
      const rows = all("name_asc");
      assert.deepEqual(ids(rows), expectedOrder(dump(), "name_asc"));
      const keys = rows.map((r) => nameKey(r.full_name));
      assert.deepEqual([...keys].sort(), keys, "ordered by the folded name");
      const firstArabic = keys.findIndex((k) => /[؀-ۿ]/.test(k));
      assert.ok(firstArabic > 0 && keys.slice(0, firstArabic).every((k) => !/[؀-ۿ]/.test(k)), "Latin names, then Arabic names");
      assert.ok(keys.slice(firstArabic).every((k) => /[؀-ۿ]/.test(k)), "and no Latin name among the Arabic ones");
      // "BADER Web" and "Bader Historic" sort as one alphabet whatever their capitals
      assert.ok(names(rows).indexOf("Bader Historic") < names(rows).indexOf("BADER Web"), "bader h... before bader w...");
      assert.ok(names(rows).indexOf("Alice Test") < names(rows).indexOf("Bader Historic"));
    });

    it("Arabic names: the alef variants sort together (أحمد and احمد), the vowel marks and the tatweel never move a name", () => {
      const rows = all("name_asc");
      const arabic = names(rows).filter((n) => /[؀-ۿ]/.test(n));
      assert.deepEqual(
        arabic,
        ["احمد آخر", "أحمد التاريخي", "أمل ويب", "بدر الخليج", "مُحَمَّد ـ علي"],
        // "احمد آخر" (with the madda) folds to "احمد اخر" and sorts before "احمد التاريخي", whose seventh letter is a lam; Mohamed (with marks and tatweel) comes last
      );
    });

    it("Z-A: the exact reverse of the folded names; equal names keep the same secondary order in both directions", () => {
      const asc = all("name_asc");
      const desc = all("name_desc");
      assert.deepEqual(ids(desc), expectedOrder(dump(), "name_desc"));
      assert.deepEqual(desc.map((r) => nameKey(r.full_name)), asc.map((r) => nameKey(r.full_name)).reverse());
      const twins = (rows) => rows.filter((r) => r.full_name === "Twin Web").map((r) => r.id);
      assert.deepEqual(twins(asc), twins(desc), "the two Twin Web customers are in the same relative order either way: by id");
      assert.deepEqual(twins(asc), [...twins(asc)].sort());
    });
  });

  // ===================================================================================================================
  describe("E. total spent: final net prices, historical and website, cancelled excluded", () => {
    const spentOf = (rows, name) => rows.find((r) => r.full_name === name).total_spent_minor;

    it("the figure is the sum of net_payable_minor of every order that is not cancelled, for every customer", () => {
      const rows = all("oldest");
      for (const r of rows) {
        assert.equal(r.total_spent_minor, Number(read(`select coalesce(sum(net_payable_minor) filter (where status <> 'cancelled'), 0) from public.orders where customer_id = '${r.id}'`)), r.full_name);
      }
    });

    it("a discounted order with redeemed loyalty credit counts its NET price: neither the gross, nor what the customer has paid", () => {
      const rows = all("oldest");
      const o = JSON.parse(read(`select json_build_object('gross', total_minor, 'discount', discount_minor, 'credit', loyalty_credit_minor, 'net', net_payable_minor, 'paid', amount_paid_minor)::text from public.orders where id = '${made.discounted}'`));
      assert.equal(o.gross, 200_000);
      assert.equal(o.discount, 10_000);
      assert.ok(o.credit > 0, "loyalty credit was redeemed");
      assert.equal(o.net, o.gross - o.discount - o.credit);
      assert.ok(o.paid > 0 && o.paid !== o.net, "a deposit was paid, and it is not the price");
      assert.equal(spentOf(rows, "Carol Web"), o.net, "Carol's total is the net price of her one live order (her cancelled order adds nothing)");
      assert.notEqual(spentOf(rows, "Carol Web"), o.gross);
      assert.notEqual(spentOf(rows, "Carol Web"), o.paid);
      assert.notEqual(spentOf(rows, "Carol Web"), o.net + 999_900, "the cancelled order is excluded");
    });

    it("historical and website purchases are both counted: Zeyad's three imported orders plus his website order", () => {
      const rows = all("oldest");
      assert.equal(spentOf(rows, "Zeyad Historic"), 300_000 + 150_000 + 40_000 + 200_000, "QAR 3,000 + 1,500 + 400 imported, plus QAR 2,000 on the website");
      assert.equal(spentOf(rows, "Yasser Historic"), 120_000);
      assert.equal(spentOf(rows, "بدر الخليج"), 500_000);
    });

    it("a customer with no orders has QAR 0, and so does one whose only order was cancelled (which still counts as an order for the Orders column)", () => {
      const rows = all("oldest");
      const eve = rows.find((r) => r.full_name === "Eve Web");
      assert.equal(eve.total_spent_minor, 0);
      assert.equal(eve.order_count, 0);
      const cancelOnly = rows.find((r) => r.full_name === "Cancel Web");
      assert.equal(cancelOnly.total_spent_minor, 0);
      assert.equal(cancelOnly.order_count, 1, "the existing Orders column still counts every order");
    });

    it("highest first: descending by total, with customers of QAR 0 last", () => {
      const rows = all("spent_desc");
      assert.deepEqual(ids(rows), expectedOrder(dump(), "spent_desc"));
      const totals = rows.map((r) => r.total_spent_minor);
      assert.deepEqual([...totals].sort((a, b) => b - a), totals);
      assert.equal(totals.at(-1), 0);
      assert.equal(rows[0].total_spent_minor, Math.max(...totals));
    });

    it("lowest first: ascending by total, with customers of QAR 0 first", () => {
      const rows = all("spent_asc");
      assert.deepEqual(ids(rows), expectedOrder(dump(), "spent_asc"));
      const totals = rows.map((r) => r.total_spent_minor);
      assert.deepEqual([...totals].sort((a, b) => a - b), totals);
      assert.equal(totals[0], 0);
    });

    it("equal totals are ordered by customer since, then profile creation, then name, then id (the two Twin Web customers differ only by id)", () => {
      for (const sort of ["spent_desc", "spent_asc"]) {
        const rows = all(sort);
        const equalAmount = rows.filter((r) => r.total_spent_minor === 123_400).map((r) => r.full_name);
        assert.deepEqual(equalAmount, ["Fay Web", "أمل ويب"], `${sort}: same amount, same profile day: the Latin name first`);
        const twins = rows.filter((r) => r.full_name === "Twin Web").map((r) => r.id);
        assert.deepEqual(twins, [...twins].sort(), `${sort}: the twins are ordered by id`);
      }
    });
  });

  // ===================================================================================================================
  describe("F. search first, then sort, then page", () => {
    // An order number starts with the Qatar year, a 1 and the sequence (261010; PLAT-0012), so the search text is taken from a real order rather than written down:
    // a fixed month would only be right during that month. (Read when the test runs: the database does not exist yet while the suite is being defined.)
    const orderPrefix = () => {
      const prefix = read(`select left(order_ref, 4) from public.orders where order_ref ~ '^[0-9]{2}1' order by created_at desc, order_ref desc limit 1`).trim();
      assert.match(prefix, /^\d{2}1\d$/, "the fixtures include a website order");
      return prefix;
    };
    const matchIds = (search) => (search === "" ? ids(all("oldest")) : ids(all("oldest", search)));

    it("the search finds exactly the customers the earlier admin.search_customers finds (name, code, phone digits, email, order number)", () => {
      const QUERIES = ["", "Test", "historic", "web", "5555710", "+974 5555 7001", "carol", "zzz-nothing", orderPrefix(), "أحمد", "100%", "_"];
      for (const search of QUERIES) {
        const earlier = JSON.parse(read(`select coalesce(jsonb_agg(id order by id), '[]'::jsonb)::text from admin.search_customers(${lit(search)}, 100)`, AS.olivia));
        assert.deepEqual([...matchIds(search)].sort(), earlier, `search "${search}"`);
        assert.equal(list({ search, size: 100 }).total, earlier.length, `total for "${search}"`);
      }
      assert.ok(list({ search: orderPrefix() }).total >= 1, "an order number finds its customer");
    });

    it("every sort of a search is the oracle's sort of exactly the matches (search narrows first, then the sort applies to ALL of them)", () => {
      const d = dump();
      for (const search of ["Test", "historic", "web", "5555700"]) {
        const matches = new Set(matchIds(search));
        for (const sort of SORTS) assert.deepEqual(ids(all(sort, search)), expectedOrder(d, sort, (c) => matches.has(c.id)), `${sort} within "${search}"`);
      }
    });

    it("a search keeps the default grouping: only the matching historical customers, then the matching website customers", () => {
      const rows = all("historical_first", "web");
      assert.ok(rows.length >= 5 && rows.every((r) => !r.is_historical), "'web' matches website customers only");
      const mixed = all("historical_first", "5555700");
      assert.ok(mixed.every((r) => r.is_historical), "'5555700' matches historical phones only");
      const both = all("historical_first", "974");
      assert.ok(both.some((r) => r.is_historical) && both.some((r) => !r.is_historical), "'974' (every phone) matches both groups");
      assert.deepEqual(both.map((r) => r.is_historical), [...both.map((r) => r.is_historical)].sort((a, b) => Number(b) - Number(a)));
    });

    it("the answer echoes the search and counts the matches across all pages", () => {
      const a = list({ search: "  historic  ", size: 3 });
      assert.equal(a.search, "historic");
      assert.equal(a.total, 4, "four customers are named Historic (the Arabic-named historical customers do not match)");
      assert.equal(a.pages, 2);
      assert.equal(a.rows.length, 3);
      assert.equal(list({ search: "historic", size: 3, page: 2 }).rows.length, 1);
    });
  });

  // ===================================================================================================================
  describe("F2. pagination: boundaries, ties, no duplicate and no gap", () => {
    it("pages of every size, in every sort, are one continuous list: exactly the full order, each customer once", () => {
      const total = Number(read("select count(*) from public.customers"));
      for (const sort of SORTS) {
        const full = ids(all(sort));
        assert.equal(full.length, total);
        assert.equal(new Set(full).size, total, `${sort}: no customer twice`);
        for (const size of [1, 2, 3, 5, 7, 50]) {
          const pages = Math.ceil(total / size);
          const seen = [];
          for (let p = 1; p <= pages; p += 1) {
            const a = list({ sort, page: p, size });
            assert.equal(a.page, p);
            assert.equal(a.pages, pages);
            assert.equal(a.total, total);
            assert.equal(a.first, (p - 1) * size + 1);
            assert.equal(a.last, Math.min(p * size, total));
            assert.equal(a.rows.length, a.last - a.first + 1);
            seen.push(...ids(a.rows));
          }
          assert.deepEqual(seen, full, `${sort}, ${size} per page`);
        }
      }
    });

    it("boundaries: page 0, a negative page and a missing page are page 1; a page past the end is the last page; the size is held between 1 and 100", () => {
      const total = Number(read("select count(*) from public.customers"));
      for (const p of [0, -5]) assert.equal(list({ page: p, size: 5 }).page, 1);
      assert.equal(JSON.parse(read(`select admin.list_customers_page(null, 'oldest', null, 5)::text`, AS.olivia)).page, 1);
      const past = list({ page: 999, size: 5 });
      assert.equal(past.page, past.pages);
      assert.deepEqual(ids(past.rows), ids(list({ page: past.pages, size: 5 }).rows));
      assert.equal(list({ size: 0 }).page_size, 1);
      assert.equal(list({ size: -3 }).page_size, 1);
      assert.equal(list({ size: 1000 }).page_size, 100);
      assert.equal(list({ size: 1000 }).rows.length, Math.min(total, 100));
      const empty = list({ search: "zzz-nothing" });
      assert.deepEqual({ total: empty.total, pages: empty.pages, page: empty.page, first: empty.first, last: empty.last, rows: empty.rows.length }, { total: 0, pages: 1, page: 1, first: 0, last: 0, rows: 0 });
    });

    it("equal values at a page boundary: two customers identical in every sorted value are split across two pages in id order, every time", () => {
      for (const sort of ["spent_desc", "name_asc", "oldest", "newest", "historical_first"]) {
        const full = all(sort);
        const at = full.findIndex((r) => r.full_name === "Twin Web");
        assert.ok(at >= 0 && full[at + 1].full_name === "Twin Web", `${sort}: the twins are neighbours`);
        const [a, b] = [full[at].id, full[at + 1].id];
        assert.ok(a < b, `${sort}: in id order`);
        for (let run = 0; run < 3; run += 1) {
          const first = list({ sort, page: at + 1, size: 1 });
          const second = list({ sort, page: at + 2, size: 1 });
          assert.deepEqual([first.rows[0].id, second.rows[0].id], [a, b], `${sort}, run ${run + 1}: the boundary falls between the twins and they come out in the same order`);
        }
      }
    });

    it("no customer row is ever duplicated, even a customer with many orders, and the number of rows equals the number of customers", () => {
      const rows = all("spent_desc");
      assert.equal(new Set(ids(rows)).size, rows.length);
      assert.equal(rows.length, Number(read("select count(*) from public.customers")));
      assert.equal(list({ size: 100 }).total, rows.length);
    });
  });

  // ===================================================================================================================
  describe("G. nothing private, and every refusal", () => {
    const FORBIDDEN = /cost|profit|margin|receipt|supplier|invoice|note|attachment|fingerprint|batch/i;
    const keysOf = (value, out = new Set()) => {
      if (Array.isArray(value)) value.forEach((v) => keysOf(v, out));
      else if (value && typeof value === "object") for (const [k, v] of Object.entries(value)) {
        out.add(k);
        keysOf(v, out);
      }
      return out;
    };

    it("a row is small and plain: the customer, the dates, the order count, whether a sign-in is linked and (with orders.read) the total; no cost, profit, receipt or supplier key anywhere", () => {
      const owner = list({ size: 100 });
      assert.deepEqual([...keysOf(owner.rows[0])].sort(), ["created_at", "customer_code", "customer_since", "email", "full_name", "id", "is_historical", "linked_accounts", "order_count", "phone", "source", "total_spent_minor"]);
      assert.deepEqual([...keysOf(owner)].filter((k) => FORBIDDEN.test(k)), []);
      assert.equal(JSON.stringify(owner).match(FORBIDDEN), null, "no private word in the answer at all");
      const staff = list({ size: 100 }, AS.sam);
      assert.deepEqual([...keysOf(staff)].filter((k) => FORBIDDEN.test(k)), []);
    });

    it("total spent exists only with orders.read: a staff member who may read customers but not orders gets no figure, no key, and is refused the two sorts", () => {
      const lookup = list({ size: 100 }, AS_LOOKUP);
      assert.equal(lookup.can_see_spend, false);
      assert.equal(lookup.rows.length, Number(read("select count(*) from public.customers")), "the customers list itself is open to them");
      for (const r of lookup.rows) assert.ok(!("total_spent_minor" in r), "no total key on any row");
      assert.equal(JSON.stringify(lookup).includes("total_spent"), false);
      for (const sort of ["spent_desc", "spent_asc"]) {
        const r = h.attempt(AS_LOOKUP, `select admin.list_customers_page(null, '${sort}', 1, 5)`);
        assert.match(r, /^REFUSED: .*orders\.read/, sort);
      }
      for (const sort of ["historical_first", "oldest", "newest", "name_asc", "name_desc"]) assert.equal(h.attempt(AS_LOOKUP, `select admin.list_customers_page(null, '${sort}', 1, 5)`), "OK", sort);
      // the order of their list never reveals spending: it is the same order everyone gets for that sort
      assert.deepEqual(ids(lookup.rows), ids(all("historical_first", null, AS.olivia)));
    });

    it("an ordinary staff member (who may read orders) sees the totals; the owner too; both get the same ordering for the same sort", () => {
      const staff = list({ size: 100, sort: "spent_desc" }, AS.sam);
      assert.equal(staff.can_see_spend, true);
      assert.deepEqual(ids(staff.rows), ids(all("spent_desc")));
    });

    it("customers, anonymous callers, a forged admin claim, the owner without the second factor and a deactivated staff member are all refused", () => {
      for (const as of [AS.alice, AS.bob, AS.eve, AS.anon, AS.service, AS.forgedAdmin, AS.oliviaAal1, AS.dana]) {
        const r = h.attempt(as, "select admin.list_customers_page()");
        assert.match(r, /^REFUSED: /, `${as.slice(0, 60)} should be refused`);
      }
    });

    it("an unknown sort is refused with a message for staff (22023), and nothing is guessed", () => {
      for (const bad of ["cheapest", "NEWEST", "spent", "name", "oldest; drop table public.customers", "historical"]) {
        const r = h.attempt(AS.olivia, `select admin.list_customers_page(null, ${lit(bad)}, 1, 5)`);
        assert.match(r, /^REFUSED: sort must be /, bad);
      }
      assert.equal(Number(read("select count(*) from public.customers")) > 0, true);
    });

    it("the search text is data, never SQL: wildcards and quotes only match literally, and nothing is changed", () => {
      for (const evil of ["'; delete from public.customers; --", "%", "_", "\\", "a' or '1'='1"]) {
        const a = list({ search: evil, size: 100 });
        assert.ok(a.total <= 1, `"${evil}" matched ${a.total}`);
      }
      assert.equal(list({ size: 100 }).total, Number(read("select count(*) from public.customers")));
    });

    it("the function is closed to anon, PUBLIC and service_role; open to signed-in staff sessions and the staff gateway; definer with a pinned search path; the helper is private", () => {
      for (const role of ["anon", "public", "service_role"]) assert.equal(read(`select has_function_privilege('${role}', '${FN}', 'execute')`), "f", role);
      for (const role of ["authenticated", "m1_staff_gateway"]) assert.equal(read(`select has_function_privilege('${role}', '${FN}', 'execute')`), "t", role);
      assert.equal(read(`select prosecdef from pg_proc where oid = '${FN}'::regprocedure`), "t");
      assert.match(read(`select proconfig::text from pg_proc where oid = '${FN}'::regprocedure`), /search_path/);
      for (const role of ["anon", "authenticated", "service_role", "public"]) assert.equal(read(`select has_function_privilege('${role}', 'private.customer_name_key(text)', 'execute')`), "f", `helper, ${role}`);
    });

    it("through the website's own gateway statement the page is the same answer; ordinary staff are refused only the figures they may not have", () => {
      const direct = list({ sort: "newest", page: 2, size: 5 });
      const viaGateway = h.viaGateway(h.OLIVIA, "list_customers_page", [null, "newest", 2, 5]);
      assert.equal(viaGateway.ok, true, viaGateway.err);
      assert.deepEqual(JSON.parse(viaGateway.id), direct);
      const sam = h.viaGateway(h.SAM, "list_customers_page", ["Test", "spent_asc", 1, 5]);
      assert.equal(sam.ok, true);
      const spentRefused = h.viaGateway({ sub: LOOKUP, sid: randomUUID() }, "list_customers_page", [null, "spent_desc", 1, 5]);
      assert.equal(spentRefused.ok, false);
    });
  });

  // ===================================================================================================================
  describe("H. the migration is additive and rerunnable", () => {
    it("it adds exactly the listing function and the name helper, and changes nothing else (every other function, column, index, constraint, trigger and policy is identical)", () => {
      const fingerprint = (database) =>
        JSON.parse(
          lines(
            database.ok(
              `select jsonb_build_object(
                 'functions', (select jsonb_object_agg(n.nspname || '.' || p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')', md5(pg_get_functiondef(p.oid)))
                               from pg_proc p join pg_namespace n on n.oid = p.pronamespace
                               where n.nspname in ('admin', 'private', 'public') and p.prokind in ('f', 'p') and not exists (select 1 from pg_depend d where d.objid = p.oid and d.deptype = 'e')),
                 'columns', (select md5(string_agg(table_schema || '.' || table_name || '.' || column_name || ':' || data_type || ':' || is_nullable || ':' || coalesce(column_default, ''), '|' order by table_schema, table_name, column_name))
                             from information_schema.columns where table_schema in ('public', 'private')),
                 'indexes', (select md5(string_agg(schemaname || '.' || indexname || ':' || indexdef, '|' order by schemaname, indexname)) from pg_indexes where schemaname in ('public', 'private')),
                 'constraints', (select md5(string_agg(conrelid::regclass::text || '.' || conname || ':' || pg_get_constraintdef(oid), '|' order by conrelid::regclass::text, conname)) from pg_constraint where connamespace in ('public'::regnamespace, 'private'::regnamespace)),
                 'triggers', (select md5(string_agg(tgrelid::regclass::text || '.' || tgname, '|' order by tgrelid::regclass::text, tgname)) from pg_trigger where not tgisinternal),
                 'policies', (select md5(string_agg(schemaname || '.' || tablename || '.' || policyname, '|' order by schemaname, tablename, policyname)) from pg_policies),
                 'tables', (select count(*) from pg_class where relkind = 'r' and relnamespace in ('public'::regnamespace, 'private'::regnamespace)))::text;`,
            ),
          ).pop(),
        );
      const without = startDatabase({ schedule: "confirmed", before: MIGRATION });
      // the database "with it" ends at this migration: the refund migrations that follow add their own functions and are pinned by the refund suites
      const withIt = startDatabase({ schedule: "confirmed", before: "20261201120000_refunds_schema.sql" });
      seedIdempotencyFixtures(without, { probes: false });
      seedIdempotencyFixtures(withIt, { probes: false });
      try {
        const a = fingerprint(without);
        const b = fingerprint(withIt);
        const added = Object.keys(b.functions).filter((k) => !(k in a.functions)).sort();
        const changed = Object.keys(a.functions).filter((k) => a.functions[k] !== b.functions[k]);
        const removed = Object.keys(a.functions).filter((k) => !(k in b.functions));
        assert.deepEqual(added, ["admin.list_customers_page(p_search text, p_sort text, p_page integer, p_page_size integer)", "private.customer_name_key(p_name text)"]);
        assert.deepEqual(changed, [], "no existing function was replaced (admin.search_customers and admin.get_customer included)");
        assert.deepEqual(removed, []);
        for (const k of ["columns", "indexes", "constraints", "triggers", "policies", "tables"]) assert.deepEqual(b[k], a[k], `${k} are unchanged`);
        // and the earlier search answers exactly as before the migration, for the website that is live today (the two databases were built a moment apart, so the clock columns are left out)
        const earlier = (database) => lines(database.ok("select md5(coalesce(jsonb_agg((to_jsonb(t) - 'created_at') order by t.id)::text, '')) from admin.search_customers('', 50) t;", AS.olivia)).pop();
        assert.equal(earlier(withIt), earlier(without));

        // rerunnable: running it a second time succeeds and changes nothing
        const sql = readFileSync(join(ROOT, "supabase/migrations", MIGRATION), "utf8");
        const before = JSON.stringify(fingerprint(withIt));
        const result = withIt.cluster.psql(sql);
        assert.ok(result.ok, result.err);
        assert.equal(JSON.stringify(fingerprint(withIt)), before);
      } finally {
        without.stop();
        withIt.stop();
      }
    });

    it("the earlier search function, used by the order form's customer picker, still answers: newest first, the same columns, no new keys", () => {
      const rows = JSON.parse(read("select coalesce(jsonb_agg(to_jsonb(t)), '[]'::jsonb)::text from admin.search_customers('', 100) t", AS.sam));
      assert.equal(rows.length, Number(read("select count(*) from public.customers")));
      assert.deepEqual(Object.keys(rows[0]).sort(), ["created_at", "customer_code", "email", "full_name", "id", "linked_accounts", "order_count", "phone", "source"]);
      const created = rows.map((r) => r.created_at);
      assert.deepEqual([...created].sort().reverse(), created);
    });
  });
});
