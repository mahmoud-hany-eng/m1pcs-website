// PLAT-0012: the official business references (customer C+YY+5, order YY1+3, historical H-YY+3, refunds R-<order>, RU-YYNNN) and their assignment. A real PostgreSQL with the real
// migrations and NO dev-only installer and NO marker: the owner can preview and delete an erroneous or test order or customer; the impact preview, the dependency registry
// and the financial reconciliation are the cleanup's own (copied under private.record_*); the policy keeps issued financial records and registered accounts.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { register } from "node:module";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { findPgBin } from "./harness.mjs";
import { AS, ID, startDatabase } from "./fixtures.mjs";
import { lines, lit, makeHelpers, newKey, ONE, seedIdempotencyFixtures } from "./support/idempotency-helpers.mjs";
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

const U = (n) => `00000000-0000-4000-8000-0000000000${n}`;
// ---- the people (all synthetic) ---------------------------------------------------------------------------------------------------------------------------
const P = {
  ken: U("e1"), kenUser: U("e2"), solo: U("e3"), wendy: U("e4"), wendyUser: U("e5"), neg: U("e6"), xrA: U("e7"), xrB: U("e8"), real: U("e9"), hybrid: U("ea"), staffC: U("eb"),
};
const REAL_PHONE = ["+974", "33", "440077"].join(""); // does not look synthetic; built from parts so no scanned file contains a real-looking literal
const REAL_EMAIL = ["genuine.person", "mail.invalid"].join("@");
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

suite("official business references: formats, sequences, import, refunds, assignment", () => {
  let db;
  let h;
  let batch1 = null; // the repository's synthetic CSV: 25 imported orders, 19 imported customers
  let batch2 = null; // a second import that attaches an order to an EXISTING website profile
  const made = {};

  const last = (out) => lines(out).pop() ?? "";
  const J = (out) => JSON.parse(last(out));
  const tx = (script, who = "") => db.ok(script, who); // always rolled back
  const commitAs = (sql, who = AS.olivia) => db.commit(`${who}${sql}`);
  const scalar = (sql, who = "") => last(tx(/;\s*$/.test(sql) ? sql : `${sql};`, who));
  const count = (sql) => Number(scalar(sql));
  const arr = (ids) => `array[${ids.map((i) => `'${i}'`).join(", ")}]::uuid[]`;
  const refuses = (script, pattern, who = AS.olivia) => db.denied(script, who, pattern);
  const bodyOf = (text) => {
    const a = lib.p.analyzeHistoricalCsv(text, { today: qatarToday(), ratePerPointMinor: 1000 });
    assert.equal(a.ok, true, a.message);
    return JSON.stringify(lib.pl.stagePayload(a, "synthetic"));
  };
  const importHistorical = (text, { existing = {}, name = "synthetic" } = {}) => {
    const body = bodyOf(text).replace('"synthetic"', JSON.stringify(name));
    const staged = J(db.commit(`${AS.olivia}select admin.hist_stage_batch($j$${body}$j$::jsonb);`));
    for (const [phone, customer] of Object.entries(existing)) {
      const digits = phone.replace(/\D/g, "");
      const group = scalar(`select id from private.historical_import_groups where batch_id = '${staged.batch_id}' and phone_key like '%${digits.slice(-8)}' and merged_into is null`);
      db.commit(`${AS.olivia}select admin.hist_set_group_customer('${staged.batch_id}', '${group}', 'existing', '${customer}');`);
    }
    const got = J(db.commit(`${AS.olivia}select admin.hist_get_batch('${staged.batch_id}');`));
    assert.equal(got.blocking, 0, JSON.stringify(got.flags.filter((f) => f.severity === "error" && !f.resolved)));
    const confirm = {
      phrase: `IMPORT ${got.totals.orders} ORDERS`,
      attest: { date_is_completion_date: true, revenue_is_final_payable: true, orders_fully_paid: true, costs_complete: true },
      expected: { orders: got.totals.orders, revenue_minor: got.totals.revenue_minor, cost_minor: got.totals.cost_minor, points: got.totals.points },
    };
    J(db.commit(`${AS.olivia}select admin.hist_commit_batch('${staged.batch_id}', $c$${JSON.stringify(confirm)}$c$::jsonb, false);`));
    return staged.batch_id;
  };
  const addCustomer = (id, name, phone, email) => db.commit(`insert into public.customers (id, full_name, phone, email, source) values ('${id}', ${lit(name)}, ${lit(phone)}, ${lit(email)}, 'website');`);
  const addUser = (id, email) => db.commit(`insert into auth.users (id, email) values ('${id}', ${lit(email)});`);
  const link = (user, customer) => db.commit(`insert into public.customer_accounts (user_id, customer_id, linked_via) values ('${user}', '${customer}', 'admin');`);
  /** A ledger entry written the way the platform writes one (the write flag on), for a fixture only. */
  const ledger = (customer, order, type, points, reverses = null) =>
    lines(
      db.commit(`select private.set_write_ctx(true);
        with i as (insert into public.loyalty_ledger (customer_id, order_id, entry_type, points, description, reverses_entry_id)
                   values ('${customer}', ${order ? `'${order}'` : "null"}, '${type}', ${points}, 'fixture entry', ${reverses ? `'${reverses}'` : "null"}) returning id)
        select id from i;`),
    )
      .pop()
      .trim();
  const orderRef = (id) => scalar(`select order_ref from public.orders where id = '${id}'`);
  const codeOf = (id) => scalar(`select customer_code from public.customers where id = '${id}'`);
  const balanceOf = (id) => count(`select coalesce(sum(points), 0) from public.loyalty_ledger where customer_id = '${id}'`);
  const customerByName = (name) => scalar(`select id from public.customers where full_name = '${name}'`);
  const ordersOfCustomer = (id) => lines(tx(`select id from public.orders where customer_id = '${id}' order by id;`));
  const importedOrdersOf = (id) => lines(tx(`select o.id from public.orders o where o.customer_id = '${id}' and o.origin = 'historical_import' order by o.completed_at, o.id;`));

  // ---- the independent oracle: a hash of every row of every table -------------------------------------------------------------------------------------------
  let TABLES = [];
  const snapSql = (name) => `reset role;\ncreate temp table snap_${name} on commit drop as ${TABLES.map((t) => `select '${t}'::text as t, md5(x::text) as h from ${t} x`).join(" union all ")};\n`;
  const DIFF_SQL = `(select jsonb_build_object(
    'removed', coalesce((select jsonb_object_agg(t, n) from (select b.t, count(*) as n from snap_b b where not exists (select 1 from snap_a a where a.t = b.t and a.h = b.h) group by b.t) z), '{}'::jsonb),
    'appeared', coalesce((select jsonb_object_agg(t, n) from (select a.t, count(*) as n from snap_a a where not exists (select 1 from snap_b b where b.t = a.t and b.h = a.h) group by a.t) z), '{}'::jsonb)))`;

  /** A whole selection deletion in ONE rolled-back transaction: snapshot, preview + delete as the owner, snapshot. `setup` runs first (as superuser), `extra` after the snapshots. */
  const run = ({ customers = [], orders = [], setup = "", who = AS.olivia, phrase = null, ack = false, fingerprint = null, extra = "" }) => {
    const out = tx(`
${setup}
reset role;
${snapSql("b")}
${who}
select admin.records_delete_preview(${arr(customers)}, ${arr(orders)})::text as pv \\gset
select (:'pv'::jsonb) ->> 'fingerprint' as fp \\gset
select (:'pv'::jsonb) ->> 'confirm_phrase' as ph \\gset
select admin.records_delete(${arr(customers)}, ${arr(orders)}, ${fingerprint ? lit(fingerprint) : ":'fp'"}, ${phrase === null ? ":'ph'" : lit(phrase)})::text as res \\gset
${snapSql("a")}
${extra}
select jsonb_build_object('preview', :'pv'::jsonb, 'result', :'res'::jsonb, 'diff', ${DIFF_SQL})::text;`);
    const o = J(out);
    return { preview: o.preview, result: o.result, removed: o.diff.removed, appeared: o.diff.appeared };
  };
  const previewOf = ({ customers = [], orders = [], setup = "", who = AS.olivia }) =>
    J(tx(`${setup}\nreset role;\n${who}select admin.records_delete_preview(${arr(customers)}, ${arr(orders)})::text;`));
  /** What the preview promised, per table. */
  const promised = (pv) => Object.fromEntries(pv.scope.tables.filter((t) => t.rows > 0).map((t) => [t.table, t.rows]));
  const removedExactlyAsPromised = (r) => {
    const own = { ...r.removed };
    const accounts = r.preview.accounts.filter((a) => a.action === "delete").length;
    if (accounts > 0) {
      assert.equal(own["auth.users"], accounts, "the planned sign-in accounts were removed");
      delete own["auth.users"];
    }
    delete own["auth.sessions"];
    assert.deepEqual(own, promised(r.preview), "the rows that disappeared are exactly the rows the preview promised");
    assert.deepEqual(r.appeared, { "private.audit_log": 1 }, "nothing changed or appeared except the one audit entry");
  };
  /** A deletion that must be refused, inside the same transaction: answers the message and what is still there (a refused deletion changes nothing). */
  const tryDelete = ({ customers = [], orders = [], setup = "", phrase = null, ack = false, fingerprint = null, between = "" }) => {
    const out = tx(`
${setup}
create temp table zz_res (msg text);
grant all on zz_res to public;
select (select count(*) from public.orders) as orders_before, (select count(*) from public.customers) as customers_before, (select count(*) from public.loyalty_ledger) as ledger_before \\gset
${AS.olivia}
select admin.records_delete_preview(${arr(customers)}, ${arr(orders)})::text as pv \\gset
select set_config('zz.fp', ${fingerprint ? lit(fingerprint) : "(:'pv'::jsonb) ->> 'fingerprint'"}, true), set_config('zz.ph', ${phrase === null ? "(:'pv'::jsonb) ->> 'confirm_phrase'" : lit(phrase)}, true);
${between}
do $d$ begin
  begin
    perform admin.records_delete(${arr(customers)}, ${arr(orders)}, current_setting('zz.fp'), current_setting('zz.ph'));
    insert into zz_res values ('NO ERROR');
  exception when others then insert into zz_res values (sqlerrm);
  end;
end $d$;
reset role;
select jsonb_build_object('msg', (select msg from zz_res), 'preview', :'pv'::jsonb,
  'same_orders', (select count(*) from public.orders) = :orders_before, 'same_customers', (select count(*) from public.customers) = :customers_before,
  'same_ledger', (select count(*) from public.loyalty_ledger) = :ledger_before,
  'guards_on', (select count(*) = 0 from pg_trigger where tgenabled <> 'O' and not tgisinternal))::text;`);
    return J(out);
  };


  const Y = () => scalar("select to_char(now() at time zone 'Asia/Qatar', 'YY')");
  const newCustomer = (n) => {
    const id = randomUUID();
    addCustomer(id, `Numbering Test ${n}`, `+9745555${String(9400 + n)}`, `numbering.${n}@example.test`);
    return id;
  };
  const counter = (kind, scope) => Number(scalar(`select coalesce((select last_value from private.reference_counters where kind = '${kind}' and scope = '${scope}'), 0)`));
  const hdr = "Customer,Phone Number,Date,Revenue,Cost,Profit,Month,Receipt,Refund,Order Ref,Notes,Recoverable Product Cost,Official Order Ref\n";
  const sale = (name, phone, date, revenue, cost, official = "") => [name, phone, date, revenue, cost, String(revenue - cost), "", "", "", "", "", "", official].join(",");
  const refund = (name, phone, date, amount) => [name, phone, date, "", "", "", "", "", amount, "", "", "0", ""].join(",");
  const stageCsv = (text) => {
    const a = lib.p.analyzeHistoricalCsv(text, { today: qatarToday(), ratePerPointMinor: 1000 });
    assert.equal(a.ok, true, a.message);
    return J(db.commit(`${AS.olivia}select admin.hist_stage_batch($j$${JSON.stringify(lib.pl.stagePayload(a, "synthetic"))}$j$::jsonb)::text;`)).batch_id;
  };
  const getBatch = (id) => J(db.commit(`${AS.olivia}select admin.hist_get_batch('${id}')::text;`));
  const commitSql = (id, got) => {
    const t = got.totals;
    const parts = [];
    if (t.orders > 0) parts.push(`${t.orders} ORDERS`);
    if (t.refunds > 0) parts.push(`${t.refunds} REFUNDS`);
    const confirm = {
      phrase: `IMPORT ${parts.join(" AND ")}`,
      attest: { date_is_completion_date: true, revenue_is_final_payable: true, orders_fully_paid: true, costs_complete: true, refunds_returned: true },
      expected: { orders: t.orders, revenue_minor: t.revenue_minor, cost_minor: t.cost_minor, points: t.points, refunds: t.refunds, refund_minor: t.refund_minor, recovered_minor: t.recovered_minor },
    };
    return `select admin.hist_commit_batch('${id}', $c$${JSON.stringify(confirm)}$c$::jsonb, false)::text;`;
  };
  const commitBatch = (id, got) => db.commit(`${AS.olivia}${commitSql(id, got)}`);

  before(() => {
    db = startDatabase({ schedule: "confirmed" });
    seedIdempotencyFixtures(db, { probes: false });
    h = makeHelpers(db);
  });
  after(() => db?.stop());

  it("a new customer is C + the Qatar year + five digits, a new order is year + 1 + at least three digits, counting up; the first 2026 order after the nine the owner already holds is 261010", () => {
    const y = Y();
    const a = newCustomer(1), b = newCustomer(2);
    const ca = codeOf(a), cb = codeOf(b);
    assert.match(ca, new RegExp(`^C${y}\\d{5}$`));
    assert.equal(Number(cb.slice(3)), Number(ca.slice(3)) + 1, "consecutive");
    const o1 = h.make(ONE(100_000), a), o2 = h.make(ONE(110_000), b);
    const r1 = orderRef(o1), r2 = orderRef(o2);
    assert.match(r1, new RegExp(`^${y}1\\d{3,}$`));
    assert.equal(Number(r2), Number(r1) + 1);
    const first = scalar(`select min(order_ref) from public.orders where origin = 'platform' and order_ref like '${y}1%'`);
    assert.equal(first, y === "26" ? "261010" : `${y}1001`, "the sequence starts after the nine official numbers of 2026 (261001 to 261009 are held outside the system)");
  });

  it("the sequence grows past 999 (orders) and past 99999 (customers) without truncation or collision, and the counter is never reset", () => {
    const y = Y();
    // (PLAT-0019: the order counter is a cursor over numbers that are actually used, so the test puts a real order at 261998 and the cursor on it)
    const c = newCustomer(3);
    const seed = h.make(ONE(89_000), c);
    db.commit(`${AS.superuser}select private.set_write_ctx(true); update public.orders set legacy_ref = order_ref, order_ref = '${y}1998' where id = '${seed}';
      select set_config('m1.order_cursor', 'on', true); update private.reference_counters set last_value = 998 where kind = 'O' and scope = '${y}';`);
    const x = orderRef(h.make(ONE(90_000), c)), z = orderRef(h.make(ONE(91_000), c));
    assert.equal([x, z].join(","), `${y}1999,${y}11000`);
    db.commit(`update private.reference_counters set last_value = 99998 where kind = 'C' and scope = '${y}';`);
    const p = codeOf(newCustomer(4)), q = codeOf(newCustomer(5));
    assert.equal([p, q].join(","), `C${y}99999,C${y}100000`);
    assert.equal(count(`select count(*) from (select order_ref from public.orders group by 1 having count(*) > 1) d`), 0);
    const bad = db.cluster.psql(`update private.reference_counters set last_value = 1 where kind = 'O' and scope = '${y}';`);
    assert.equal(bad.ok, false, "a counter cannot go back");
    assert.match(bad.err, /never goes back/);
    assert.equal(db.cluster.psql(`delete from private.reference_counters where kind = 'O';`).ok, false, "nor be deleted");
  });

  it("an issued customer code is never reused after the customer is deleted", () => {
    const a = newCustomer(6);
    const code = codeOf(a);
    db.commit(`select private.set_write_ctx(true); delete from public.customers where id = '${a}';`);
    const b = codeOf(newCustomer(7));
    assert.equal(Number(b.slice(3)), Number(code.slice(3)) + 1, "the next customer gets the next number, not the deleted one");
  });

  it("historical orders get H-YY + three digits from their own yearly sequence (the official order counter is not touched); imported customers are numbered by the year of their earliest purchase, in date order", () => {
    const y = Y();
    const officialBefore = counter("O", y);
    importHistorical(readFileSync(join(ROOT, "supabase/tests/fixtures/historical/synthetic-historical-orders.csv"), "utf8"), { name: "synthetic-historical-orders.csv" });
    assert.equal(counter("O", y), officialBefore, "the import did not consume an official order number");
    assert.equal(count(`select count(*) from public.orders where origin = 'historical_import' and order_ref !~ '^H-[0-9]{2}[0-9]{3,}$'`), 0);
    assert.ok(count(`select count(*) from public.orders where origin = 'historical_import'`) >= 20);
    // per year: H-YY001, H-YY002 ... with no gap and no repeat
    assert.equal(count(`select count(*) from (select substr(order_ref, 3, 2) yy, count(*) n, max(substr(order_ref, 5)::int) mx from public.orders where origin = 'historical_import' group by 1) t where n <> mx`), 0);
    assert.equal(count(`select count(*) from public.orders o join private.historical_orders ho on ho.order_id = o.id where o.origin = 'historical_import' and substr(o.order_ref, 3, 2) <> to_char((o.completed_at at time zone 'Asia/Qatar')::date, 'YY')`), 0, "the year of the order");
    const customers = `select c.id, c.customer_code, min((o.completed_at at time zone 'Asia/Qatar')::date) first_day from public.customers c join public.orders o on o.customer_id = c.id and o.origin = 'historical_import' group by 1, 2`;
    assert.equal(count(`select count(*) from (${customers}) t where t.customer_code !~ '^C[0-9]{2}[0-9]{5,}$' or substr(t.customer_code, 2, 2) <> to_char(t.first_day, 'YY')`), 0, "C + the year of the earliest purchase");
    assert.equal(count(`select count(*) from (select first_day, lag(first_day) over (partition by substr(customer_code, 2, 2) order by customer_code) pf from (${customers}) t) d where pf > first_day`), 0, "chronological within each year");
  });

  it("refunds: R-<order>, R-<order>-02 for a linked historical order; RU-YYNNN for one that belongs to no order; the references are unique", () => {
    const csv = hdr + [sale("Refundnum Alpha", "+97455559001", "2025-08-01", 3390, 2900), refund("Refundnum Alpha", "+97455559001", "2025-08-05", 220), refund("Refundnum Alpha", "+97455559001", "2025-08-09", 180),
      refund("Refundnum Nobody", "+97455559002", "2025-09-02", 150)].join("\n") + "\n";
    const id = stageCsv(csv);
    let got = getBatch(id);
    for (const n of [3, 4]) J(db.commit(`${AS.olivia}select admin.hist_set_refund_link('${id}', '${got.rows.find((r) => r.row_number === n).id}', 'row', 2, null)::text;`));
    got = getBatch(id);
    assert.equal(got.blocking, 0, JSON.stringify(got.flags.filter((f) => f.severity === "error" && !f.resolved)));
    const done = commitBatch(id, got);
    assert.ok(done);
    const order = scalar(`select order_ref from public.orders o join public.customers c on c.id = o.customer_id where c.full_name = 'Refundnum Alpha'`);
    assert.match(order, /^H-25\d{3,}$/);
    const refs = lines(tx(`select refund_ref from public.order_refunds where reference is null order by refund_date, created_at;`));
    assert.equal(refs[0], `R-${order}`);
    assert.equal(refs[1], `R-${order}-02`);
    assert.match(refs[2], /^RU-25\d{3,}$/, "an unallocated historical refund");
    assert.equal(count(`select count(*) from (select refund_ref from public.order_refunds group by 1 having count(*) > 1) d`), 0);
  });

  it("the CSV accepts an optional official order number: it becomes the order's number, does not consume an H number, keeps the owner's counter ahead of it; a malformed or repeated number is refused", () => {
    const before = counter("H", "25");
    const text = hdr + [sale("Officialnum One", "+97455559011", "2025-03-03", 5000, 4000, "251004"), sale("Officialnum Two", "+97455559012", "2025-03-04", 6000, 4500)].join("\n") + "\n";
    const id = stageCsv(text);
    const got = getBatch(id);
    assert.equal(got.blocking, 0, JSON.stringify(got.flags.filter((f) => f.severity === "error" && !f.resolved)));
    commitBatch(id, got);
    assert.equal(scalar(`select o.order_ref from public.orders o join public.customers c on c.id = o.customer_id where c.full_name = 'Officialnum One'`), "251004");
    assert.match(scalar(`select o.order_ref from public.orders o join public.customers c on c.id = o.customer_id where c.full_name = 'Officialnum Two'`), /^H-25\d{3,}$/);
    assert.equal(counter("H", "25"), before + 1, "only the row without an official number used an H number");
    assert.ok(counter("O", "25") >= 4, "the 2025 official counter is at least at the number held");
    // malformed
    const bad = lib.p.analyzeHistoricalCsv(hdr + sale("Officialnum Bad", "+97455559013", "2025-03-05", 1000, 500, "26-7") + "\n", { today: qatarToday(), ratePerPointMinor: 1000 });
    assert.ok(bad.rows.some((r) => r.issues.some((i) => i.code === "official_ref_invalid")));
    // the same number twice in one file
    const dup = lib.p.analyzeHistoricalCsv(hdr + [sale("Officialnum Da", "+97455559014", "2025-03-06", 1000, 500, "251005"), sale("Officialnum Db", "+97455559015", "2025-03-07", 1100, 500, "251005")].join("\n") + "\n", { today: qatarToday(), ratePerPointMinor: 1000 });
    assert.ok(dup.rows.some((r) => r.issues.some((i) => i.code === "official_ref_duplicate")));
    // a number another order already holds is refused at the import, with the row named
    const taken = stageCsv(hdr + sale("Officialnum Taken", "+97455559016", "2025-03-08", 1000, 500, "251004") + "\n");
    refuses(commitSql(taken, getBatch(taken)), /already used by another order/);
    assert.equal(count(`select count(*) from public.orders where order_ref = '251004'`), 1, "still exactly one order holds 251004");
  });

  it("the owner assigns an existing official number to an imported order: format and uniqueness are checked, the old reference stays searchable, the counter never falls behind; nobody else may", () => {
    const order = scalar(`select id from public.orders where origin = 'historical_import' and order_ref ~ '^H-' order by order_ref limit 1`);
    const old = scalar(`select order_ref from public.orders where id = '${order}'`);
    refuses(`select admin.assign_order_reference('${order}', '261007');`, /./, AS.sam);
    refuses(`select admin.assign_order_reference('${order}', '26-7');`, /year, a 1 and at least three digits/);
    refuses(`select admin.assign_order_reference('${order}', '260007');`, /year, a 1/);
    const done = J(commitAs(`select admin.assign_order_reference('${order}', '261007')::text;`));
    assert.equal(done.order_ref, "261007");
    assert.equal(scalar(`select order_ref || '/' || legacy_ref from public.orders where id = '${order}'`), `261007/${old}`);
    assert.ok(counter("O", "26") >= 9, "the counter never falls behind");
    refuses(`select admin.assign_order_reference('${order}', '261008');`, /already has the official number/);
    const other = scalar(`select id from public.orders where origin = 'historical_import' and order_ref ~ '^H-' and id <> '${order}' order by order_ref limit 1`);
    refuses(`select admin.assign_order_reference('${other}', '261007');`, /already used by another order/);
    for (const term of ["261007", old]) {
      const found = scalar(`select admin.list_orders_page('${term}', null, null, null, null, null, 'newest', 1, 5)::text`, AS.olivia);
      assert.ok(found.includes('"261007"'), `searching ${term} finds the order`);
    }
  });

  it("the proposed numbering is read only: it lists what existing records would get, starting after the counters, and changes nothing", () => {
    const id = randomUUID();
    db.commit(`insert into public.customers (id, full_name, phone, email, source, customer_code, created_at) values ('${id}', 'Legacy Person', '+97455559099', 'legacy.person@example.test', 'website', 'C-2503-00001', '2025-03-03 10:00:00+03');`);
    const snap = () => scalar(`select md5((select string_agg(md5(o::text), '' order by o.id) from public.orders o) || (select string_agg(md5(c::text), '' order by c.id) from public.customers c) || (select string_agg(md5(k::text), '' order by k.kind, k.scope) from private.reference_counters k))`);
    const before = snap();
    const m = J(commitAs(`select admin.proposed_reference_mapping()::text;`));
    assert.equal(snap(), before, "nothing was changed");
    const mine = m.customers.find((c) => c.id === id);
    assert.equal(mine.proposed, `C25${String(counter("C", "25") + m.customers.filter((c) => c.proposed.startsWith("C25") && c.proposed < mine.proposed).length + 1).padStart(5, "0")}`);
    assert.ok(m.official_order_numbers_reserved.issued_through >= 9);
    refuses(`select admin.proposed_reference_mapping();`, /./, AS.sam);
  });
});
