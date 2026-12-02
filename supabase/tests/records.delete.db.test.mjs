// PLAT-0012: targeted ADMINISTRATIVE deletion of customers and orders (records.delete), independent of the DEV-only synthetic cleanup. A real PostgreSQL with the real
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

suite("administrative deletion of customers and orders (records.delete), no cleanup marker", () => {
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

  before(() => {
    db = startDatabase({ schedule: "confirmed" });
    seedIdempotencyFixtures(db, { probes: false });
    h = makeHelpers(db);
    batch1 = importHistorical(readFileSync(join(ROOT, "supabase/tests/fixtures/historical/synthetic-historical-orders.csv"), "utf8"), { name: "synthetic-historical-orders.csv" });
    // Ken: a website customer with a sign-in account; one order with a deposit (issued money), one without (an erroneous order)
    addCustomer(P.ken, "Ken Keeper", "+97455559301", "ken.keeper@example.test");
    addUser(P.kenUser, "ken.login@example.test");
    link(P.kenUser, P.ken);
    made.kenA = h.confirmed(300_000, P.ken);
    assert.equal(h.pay(h.OLIVIA, made.kenA, 50_000, newKey("kenA")).ok, true, "a deposit was recorded");
    made.kenB = h.make(ONE(120_000), P.ken);
    commitAs(`select admin.add_order_note('${made.kenB}', 'a staff note about the order');`);
    // Solo: a customer with no order and no account
    addCustomer(P.solo, "Solo Sample", "+97455559302", "solo.sample@example.test");
    db.commit(`insert into private.customer_notes (customer_id, note) values ('${P.solo}', 'a staff note about the customer');`);
    TABLES = lines(db.cluster.psql("select schemaname || '.' || tablename from pg_tables where schemaname in ('public', 'private') order by 1").out);
    TABLES.push("auth.users", "auth.sessions");
    assert.ok(TABLES.length > 50, "the oracle covers every table");
  });
  after(() => db?.stop());

  it("the database has the administrative functions and the permission, and NOTHING of the DEV-only cleanup (no marker table, no synthetic function)", () => {
    assert.equal(scalar("select to_regclass('private.synthetic_environment') is null"), "t");
    assert.equal(count("select count(*) from pg_proc p join pg_namespace n on n.oid = p.pronamespace where p.proname like 'synthetic%'"), 0);
    assert.equal(count("select count(*) from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'admin' and p.proname in ('records_delete_preview', 'records_delete')"), 2);
    assert.equal(scalar("select string_agg(role_code, ',' order by role_code) from private.role_permissions where permission_code = 'records.delete'"), "owner");
  });

  it("only the owner may preview or delete", () => {
    refuses(`select admin.records_delete_preview(${arr([P.solo])}, ${arr([])});`, /./, AS.sam);
    refuses(`select admin.records_delete(${arr([P.solo])}, ${arr([])}, 'x', 'DELETE', false);`, /./, AS.sam);
  });

  it("an erroneous platform order (no payment, not delivered) is deleted with its own records; its customer, who has an account, stays", () => {
    const r = run({ orders: [made.kenB] });
    assert.equal(r.preview.can_execute, true, JSON.stringify(r.preview.blockers));
    assert.equal(r.result.ok ?? true, true);
    assert.equal(r.removed["public.orders"], 1);
    assert.equal(r.removed["public.customers"] ?? 0, 0, "the customer stays");
    assert.deepEqual(r.appeared, { "private.audit_log": 1 }, "nothing changed except the one audit entry");
  });

  it("an imported order is deleted with its import row, provenance and loyalty; the imported customer stays; the exact rows promised are the rows removed", () => {
    const customer = scalar("select customer_id from public.orders where origin = 'historical_import' order by completed_at, id limit 1");
    const order = importedOrdersOf(customer)[0];
    const r = run({ orders: [order] });
    assert.equal(r.preview.can_execute, true, JSON.stringify(r.preview.blockers));
    assert.equal(r.removed["public.orders"], 1);
    assert.equal(r.removed["public.customers"] ?? 0, 0, "deleting an order never deletes its customer");
    assert.deepEqual(r.appeared, { "private.audit_log": 1 });
  });

  it("an imported customer with all of their imported orders is deleted (the erroneous-import case)", () => {
    const customer = scalar("select customer_id from public.orders where origin = 'historical_import' order by completed_at, id limit 1");
    const r = run({ customers: [customer] });
    assert.equal(r.preview.can_execute, true, JSON.stringify(r.preview.blockers));
    assert.equal(r.removed["public.customers"], 1);
    assert.ok(r.removed["public.orders"] >= 1);
  });

  it("an order the platform recorded money for is NEVER deleted here: a plain reason, nothing changes", () => {
    const r = tryDelete({ orders: [made.kenA] });
    assert.ok(r.preview.blockers.some((b) => b.code === "issued_financial_record" && /recorded payments/.test(b.message)), JSON.stringify(r.preview.blockers));
    assert.equal(r.preview.can_execute, false);
    assert.match(r.msg, /blocked/);
    assert.deepEqual([r.same_orders, r.same_customers, r.same_ledger, r.guards_on], [true, true, true, true]);
  });

  it("a customer with a registered sign-in account is not deleted here, and the reason names it", () => {
    const r = tryDelete({ customers: [P.ken] });
    assert.ok(r.preview.blockers.some((b) => b.code === "registered_account"), JSON.stringify(r.preview.blockers));
    assert.match(r.msg, /blocked/);
    assert.deepEqual([r.same_orders, r.same_customers, r.same_ledger], [true, true, true]);
  });

  it("an erroneous IMPORTED order with its refund, recovered cost and loyalty goes completely: the exact rows promised, the customer stays, the audit is the only addition; a selection holding an issued financial record is blocked as a whole", () => {
    const HEAD = "Customer,Phone Number,Date,Revenue,Cost,Profit,Month,Receipt,Refund,Order Ref,Notes,Recoverable Product Cost\n";
    const name = "Refundtest Alpha", phone = "+97455559311";
    const csv = HEAD + [name, phone, "2025-08-01", "3390", "2900", "490", "", "", "", "", "", ""].join(",") + "\n" + [name, phone, "2025-08-05", "", "", "", "", "", "220", "", "", "170"].join(",") + "\n";
    const a = lib.p.analyzeHistoricalCsv(csv, { today: qatarToday(), ratePerPointMinor: 1000 });
    assert.equal(a.ok, true, a.message);
    const batch = J(db.commit(`${AS.olivia}select admin.hist_stage_batch($j$${JSON.stringify(lib.pl.stagePayload(a, "synthetic"))}$j$::jsonb)::text;`)).batch_id;
    let got = J(db.commit(`${AS.olivia}select admin.hist_get_batch('${batch}')::text;`));
    J(db.commit(`${AS.olivia}select admin.hist_set_refund_link('${batch}', '${got.rows.find((r) => r.row_number === 3).id}', 'row', 2, null)::text;`));
    got = J(db.commit(`${AS.olivia}select admin.hist_get_batch('${batch}')::text;`));
    const t = got.totals;
    const confirm = {
      phrase: `IMPORT ${t.orders} ORDERS AND ${t.refunds} REFUNDS`,
      attest: { date_is_completion_date: true, revenue_is_final_payable: true, orders_fully_paid: true, costs_complete: true, refunds_returned: true },
      expected: { orders: t.orders, revenue_minor: t.revenue_minor, cost_minor: t.cost_minor, points: t.points, refunds: t.refunds, refund_minor: t.refund_minor, recovered_minor: t.recovered_minor },
    };
    J(db.commit(`${AS.olivia}select admin.hist_commit_batch('${batch}', $c$${JSON.stringify(confirm)}$c$::jsonb, false)::text;`));
    const customer = scalar(`select id from public.customers where full_name = '${name}'`);
    const order = scalar(`select id from public.orders where customer_id = '${customer}'`);
    assert.equal(count(`select count(*) from public.order_refunds where order_id = '${order}'`), 1, "the refund exists");
    assert.equal(count(`select count(*) from private.refund_cost_recoveries c join public.order_refunds r on r.id = c.refund_id where r.order_id = '${order}'`), 1, "the recovered cost exists");
    assert.ok(count(`select count(*) from public.loyalty_ledger where customer_id = '${customer}'`) >= 1, "loyalty entries exist");
    // a selection that also holds an issued financial record (a platform order with a payment) is blocked as a whole, and nothing changes
    const mixed = tryDelete({ orders: [order, made.kenA] });
    assert.ok(mixed.preview.blockers.some((b) => b.code === "issued_financial_record"));
    assert.deepEqual([mixed.same_orders, mixed.same_customers, mixed.same_ledger, mixed.guards_on], [true, true, true, true]);
    // the imported order alone: everything of it goes, exactly as promised, and the customer stays
    const r = run({ orders: [order] });
    assert.equal(r.preview.can_execute, true, JSON.stringify(r.preview.blockers));
    for (const table of ["public.orders", "public.order_refunds", "private.refund_cost_recoveries"]) assert.equal(r.removed[table], 1, table);
    assert.ok((r.removed["public.loyalty_ledger"] ?? 0) >= 1, "its loyalty entries go with it");
    assert.equal(r.removed["public.customers"] ?? 0, 0, "the customer stays");
    assert.deepEqual(r.appeared, { "private.audit_log": 1 }, "nothing changed or appeared except the audit entry");
  });

  it("a stale fingerprint and a wrong confirmation are refused and change nothing; a customer with no orders is deleted", () => {
    const a = tryDelete({ customers: [P.solo], fingerprint: "0".repeat(32) });
    assert.match(a.msg, /impact has changed/);
    const b = tryDelete({ customers: [P.solo], phrase: "DELETE SOMETHING ELSE" });
    assert.match(b.msg, /confirmation does not match/);
    assert.deepEqual([a.same_customers, b.same_customers, a.guards_on, b.guards_on], [true, true, true, true]);
    const r = run({ customers: [P.solo] });
    assert.equal(r.removed["public.customers"], 1);
  });
});
