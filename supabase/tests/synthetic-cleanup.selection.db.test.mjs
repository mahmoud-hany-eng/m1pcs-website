// SYNTHETIC TEST-DATA CLEANUP, PLAT-0010: deleting a SELECTION (customers and orders ticked on the Customers and Orders pages), on a real PostgreSQL, the real
// migrations, the real historical import pipeline and the DEV-only script supabase/dev-only/synthetic-cleanup/install.sql applied by hand exactly as it is on DEV.
// Every person, phone number, address and amount is SYNTHETIC.
//
// The proof does not trust the code under test. Before and after every deletion an INDEPENDENT oracle hashes EVERY row of EVERY table of schemas public and
// private (and the sign-in users and sessions): the rows that disappeared must be exactly the rows the preview promised and no other row may change or appear
// (except the one audit entry).
//
//   A  installation: the new functions, privileges, the registry unchanged in size, the status says the selection tools exist
//   B  authorization: every refused caller, and the database's own off switch
//   C  previews: read only, deterministic, de-duplicated; malformed and stale selections
//   D  ONE ORDER of a customer who stays: the profile and the other orders are untouched; payments, costs, receipts, tracking, loyalty points and balances are exact
//   E  ONE CUSTOMER: identical to the original single-customer deletion, row for row
//   F  PARTIAL HISTORICAL IMPORTS: one imported customer, one imported order, an existing profile that took part in an import; the rest of the import stays
//   G  BULK: one combined plan, shared dependencies counted once, financial reconciliation
//   H  blockers delete NOTHING (all or none), stale previews, confirmation words, the non-synthetic acknowledgement
//   I  atomicity under fault injection, guards put back, audit evidence without personal data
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

const DEVONLY = join(ROOT, "supabase/dev-only/synthetic-cleanup");
const sqlFile = (name) => readFileSync(join(DEVONLY, name), "utf8");
const ATTEST = `select set_config('m1.install_synthetic_cleanup', 'this-is-the-synthetic-dev-database', true);\n`;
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

suite("synthetic cleanup: deleting a SELECTION of customers and orders (PLAT-0010)", () => {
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
select admin.synthetic_selection_preview(${arr(customers)}, ${arr(orders)})::text as pv \\gset
select (:'pv'::jsonb) ->> 'fingerprint' as fp \\gset
select (:'pv'::jsonb) ->> 'confirm_phrase' as ph \\gset
select admin.synthetic_selection_delete(${arr(customers)}, ${arr(orders)}, ${fingerprint ? lit(fingerprint) : ":'fp'"}, ${phrase === null ? ":'ph'" : lit(phrase)}, ${ack})::text as res \\gset
${snapSql("a")}
${extra}
select jsonb_build_object('preview', :'pv'::jsonb, 'result', :'res'::jsonb, 'diff', ${DIFF_SQL})::text;`);
    const o = J(out);
    return { preview: o.preview, result: o.result, removed: o.diff.removed, appeared: o.diff.appeared };
  };
  const previewOf = ({ customers = [], orders = [], setup = "", who = AS.olivia }) =>
    J(tx(`${setup}\nreset role;\n${who}select admin.synthetic_selection_preview(${arr(customers)}, ${arr(orders)})::text;`));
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
select admin.synthetic_selection_preview(${arr(customers)}, ${arr(orders)})::text as pv \\gset
select set_config('zz.fp', ${fingerprint ? lit(fingerprint) : "(:'pv'::jsonb) ->> 'fingerprint'"}, true), set_config('zz.ph', ${phrase === null ? "(:'pv'::jsonb) ->> 'confirm_phrase'" : lit(phrase)}, true);
${between}
do $d$ begin
  begin
    perform admin.synthetic_selection_delete(${arr(customers)}, ${arr(orders)}, current_setting('zz.fp'), current_setting('zz.ph'), ${ack});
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
    const installed = db.cluster.psql(`begin;\n${ATTEST}${sqlFile("install.sql")}\ncommit;`);
    assert.ok(installed.ok, installed.err);
    const enabled = db.cluster.psql(`begin;\n${sqlFile("enable.sql")}\ncommit;`);
    assert.ok(enabled.ok, enabled.err);
    db.commit(`create function public.zz_attempt(stmt text) returns text language plpgsql as $f$
        begin execute stmt; return 'OK'; exception when others then return 'REFUSED: ' || sqlerrm; end $f$;`);

    batch1 = importHistorical(readFileSync(join(ROOT, "supabase/tests/fixtures/historical/synthetic-historical-orders.csv"), "utf8"), { name: "synthetic-historical-orders.csv" });

    // ---- Ken: a website customer whose ORDERS the tests delete one at a time. A sign-in account, a deposit, a receipt, tracking, notes, loyalty entries. ----
    addCustomer(P.ken, "Ken Keeper", "+97455559301", "ken.keeper@example.test");
    addUser(P.kenUser, "ken.login@example.test");
    link(P.kenUser, P.ken);
    made.kenA = h.confirmed(300_000, P.ken);
    assert.equal(h.pay(h.OLIVIA, made.kenA, 50_000, newKey("kenA")).ok, true, "a deposit was recorded");
    commitAs(`select admin.publish_tracking_event('${made.kenA}', 'Order confirmed', 'We have confirmed your order.', 'awaiting_deposit');`);
    commitAs(`select admin.add_order_receipt('${made.kenA}', '${randomUUID()}', 'ken-receipt.pdf', decode('255044472d312e300a25454f470a', 'hex'));`);
    made.kenB = h.make(ONE(120_000), P.ken);
    commitAs(`select admin.add_order_note('${made.kenB}', 'a staff note about the order');`);
    made.kenC = h.make(ONE(80_000), P.ken);
    made.kenCAward = ledger(P.ken, made.kenC, "award", 300);
    made.kenCRedeem = ledger(P.ken, made.kenC, "redemption", -50);
    commitAs(`select admin.adjust_loyalty('${P.ken}', 200, 'points for the selection tests');`);

    // ---- Solo: a customer with no order at all (only a claim code and a note) ----
    addCustomer(P.solo, "Solo Sample", "+97455559302", "solo.sample@example.test");
    commitAs(`select admin.issue_claim_code('${P.solo}', 24);`);
    db.commit(`insert into private.customer_notes (customer_id, note) values ('${P.solo}', 'a staff note about the customer');`);

    // ---- Wendy: the same kind of customer that the original single-customer deletion is tested with: account, two orders, payment, claim code, notes ----
    addCustomer(P.wendy, "Wendy Webster", "+97455559303", "wendy.webster@example.test");
    addUser(P.wendyUser, "wendy.login@example.test");
    link(P.wendyUser, P.wendy);
    made.wendyA = h.confirmed(260_000, P.wendy);
    assert.equal(h.pay(h.OLIVIA, made.wendyA, 40_000, newKey("wendy")).ok, true);
    made.wendyB = h.make(ONE(90_000), P.wendy);
    commitAs(`select admin.adjust_loyalty('${P.wendy}', 120, 'points for the selection tests');`);
    commitAs(`select admin.issue_claim_code('${P.wendy}', 24);`);
    db.commit(`insert into private.customer_notes (customer_id, note) values ('${P.wendy}', 'a staff note about the customer');`);

    // ---- Neg: removing the award of this order would leave a NEGATIVE balance (the points were spent elsewhere) ----
    addCustomer(P.neg, "Neil Negative", "+97455559304", "neil.negative@example.test");
    made.negA = h.make(ONE(50_000), P.neg);
    ledger(P.neg, made.negA, "award", 300);
    ledger(P.neg, null, "adjustment", -250);

    // ---- XR: a ledger entry of ANOTHER customer that refers to this customer's order (an outside reference) ----
    addCustomer(P.xrA, "Xavier Alpha", "+97455559305", "xavier.alpha@example.test");
    addCustomer(P.xrB, "Xena Beta", "+97455559306", "xena.beta@example.test");
    made.xrOrder = h.make(ONE(70_000), P.xrA);
    ledger(P.xrB, made.xrOrder, "adjustment", 10);

    // ---- a record that does not look synthetic ----
    addCustomer(P.real, "Genuine Looking Person", REAL_PHONE, REAL_EMAIL);
    made.realOrder = h.make(ONE(65_000), P.real);

    // ---- a staff member's own sign-in linked to a profile ----
    addCustomer(P.staffC, "Staff Linked Customer", "+97455559307", "staff.linked@example.test");
    link(ID.sam, P.staffC);
    made.staffOrder = h.make(ONE(30_000), P.staffC);

    // ---- an EXISTING website profile that takes part in a second import: it keeps its own website order and receives an imported one ----
    addCustomer(P.hybrid, "Hybrid Person", "+97455559308", "hybrid.person@example.test");
    made.hybridWeb = h.make(ONE(110_000), P.hybrid);
    batch2 = importHistorical(
      csvOf([
        ["Hybrid Person", "+97455559308", "2025-02-03", "2000", "1200"],
        ["Hybrid Person", "+97455559308", "2025-05-04", "2500", "1500"],
        ["Second Import Person", "+97455559309", "2025-03-04", "3000", "2000"],
      ]),
      { existing: { "+97455559308": P.hybrid }, name: "second-import.csv" },
    );

    TABLES = lines(db.cluster.psql("select schemaname || '.' || tablename from pg_tables where schemaname in ('public', 'private') order by 1").out);
    TABLES.push("auth.users", "auth.sessions");
    assert.ok(TABLES.length > 50, "the oracle covers every table");
  });
  after(() => db?.stop());

  // ===================================================================================================================
  describe("A. installation", () => {
    it("the selection functions exist with the right privileges; the status says they exist; the registry is the original 36 tables plus the seven refund tables (the import predicates learned a partial removal)", () => {
      for (const f of ["admin.synthetic_selection_preview(uuid[], uuid[])", "admin.synthetic_selection_delete(uuid[], uuid[], text, text, boolean)"]) {
        assert.equal(scalar(`select has_function_privilege('anon', '${f}', 'execute')`), "f", f);
        assert.equal(scalar(`select has_function_privilege('service_role', '${f}', 'execute')`), "f", f);
        assert.equal(scalar(`select has_function_privilege('m1_staff_gateway', '${f}', 'execute')`), "t", f);
        assert.equal(scalar(`select prosecdef from pg_proc where oid = '${f}'::regprocedure`), "t", f);
      }
      assert.equal(scalar(`select provolatile from pg_proc where oid = 'admin.synthetic_selection_preview(uuid[], uuid[])'::regprocedure`), "s", "a preview can never write");
      assert.equal(scalar(`select provolatile from pg_proc where oid = 'admin.synthetic_selection_delete(uuid[], uuid[], text, text, boolean)'::regprocedure`), "v");
      assert.equal(scalar(`select (admin.synthetic_cleanup_status() ->> 'selection')`, AS.olivia), "true");
      assert.equal(count(`select count(*) from private.synthetic_registry()`), 47);
    });

    it("the helper functions are closed to every API role", () => {
      for (const f of ["private.synthetic_run(text, uuid, uuid[], uuid[], text, text, boolean)", "private.synthetic_plan_selection(uuid[], uuid[])", "private.synthetic_remainder_digest(uuid[], uuid[], uuid[], uuid, uuid[])"]) {
        for (const role of ["anon", "authenticated", "service_role"]) assert.equal(scalar(`select has_function_privilege('${role}', '${f}', 'execute')`), "f", `${role} on ${f}`);
      }
    });

    it("the platform's security audit is clean after installing", () => {
      assert.equal(count("select count(*) from private.security_audit() where detail not like 'public.zz\\_%'"), 0);
    });
  });

  // ===================================================================================================================
  describe("B. authorization", () => {
    const refusedFor = [
      ["a signed-in customer", AS.alice],
      ["another customer", AS.bob],
      ["anonymous", AS.anon],
      ["forged admin claims", AS.forgedAdmin],
      ["a staff member without the permission", AS.sam],
      ["a deactivated staff member", AS.dana],
      ["the owner without the second factor", AS.oliviaAal1],
      ["the service role", AS.service],
    ];
    for (const [label, who] of refusedFor) {
      it(`${label} is refused by the preview and by the delete, and nothing is deleted`, () => {
        const before = count(`select count(*) from public.orders`);
        for (const [what, sql] of [
          ["preview", `select admin.synthetic_selection_preview(${arr([P.solo])}, ${arr([])})`],
          ["delete", `select admin.synthetic_selection_delete(${arr([P.solo])}, ${arr([])}, '${"0".repeat(32)}', 'x', false)`],
        ]) {
          const r = h.attempt(who, sql);
          assert.match(r, /^REFUSED: /, `${what}: ${r}`);
          assert.match(r, /permission denied/, `${what}: ${r}`);
        }
        assert.equal(count(`select count(*) from public.orders`), before);
        assert.equal(count(`select count(*) from public.customers where id = '${P.solo}'`), 1);
      });
    }

    it("while the marker is disabled even the owner with the second factor is refused: the database's own off switch", () => {
      refuses(`${sqlFile("disable.sql")}\n${AS.olivia}select admin.synthetic_selection_preview(${arr([P.solo])}, ${arr([])});`, /not enabled/, "");
      refuses(`${sqlFile("disable.sql")}\n${AS.olivia}select admin.synthetic_selection_delete(${arr([P.solo])}, ${arr([])}, '${"0".repeat(32)}', 'x', false);`, /not enabled/, "");
    });
  });

  // ===================================================================================================================
  describe("C. previews are read only, deterministic and strict about their input", () => {
    it("a preview changes NOTHING: every row of every table is identical afterwards", () => {
      const out = tx(`${snapSql("b")}
        ${AS.olivia}select admin.synthetic_selection_preview(${arr([P.wendy])}, ${arr([made.kenA, made.kenC])}) as pv \\gset
        ${snapSql("a")}
        select ${DIFF_SQL}::text;`);
      assert.deepEqual(J(out), { removed: {}, appeared: {} });
    });

    it("the fingerprint is the same for the same selection however it is written (order, duplicates), 32 hex characters, and moves when the selection changes", () => {
      const a = previewOf({ customers: [P.wendy, P.solo], orders: [made.kenA, made.kenB] });
      const b = previewOf({ customers: [P.solo, P.wendy, P.wendy, P.solo], orders: [made.kenB, made.kenA, made.kenA] });
      const c = previewOf({ customers: [P.wendy, P.solo], orders: [made.kenA] });
      assert.match(a.fingerprint, /^[0-9a-f]{32}$/);
      assert.equal(a.fingerprint, b.fingerprint, "the same records, the same fingerprint");
      assert.notEqual(a.fingerprint, c.fingerprint);
      assert.equal(a.confirm_phrase, b.confirm_phrase);
      assert.equal(a.orders_total, b.orders_total);
    });

    it("malformed selections are refused with a plain sentence: nothing selected, a record that no longer exists, more than 500", () => {
      refuses(`${AS.olivia}select admin.synthetic_selection_preview(${arr([])}, ${arr([])});`, /nothing is selected/);
      refuses(`${AS.olivia}select admin.synthetic_selection_preview(null, null);`, /nothing is selected/);
      refuses(`${AS.olivia}select admin.synthetic_selection_preview(${arr([randomUUID()])}, ${arr([])});`, /1 of the selected records no longer exist/);
      refuses(`${AS.olivia}select admin.synthetic_selection_preview(${arr([P.solo])}, ${arr([randomUUID(), randomUUID()])});`, /2 of the selected records no longer exist/);
      refuses(`${AS.olivia}select admin.synthetic_selection_preview(array(select gen_random_uuid() from generate_series(1, 501)), ${arr([])});`, /too many records are selected at once/);
      refuses(`${AS.olivia}select admin.synthetic_selection_delete(${arr([])}, ${arr([])}, '${"0".repeat(32)}', 'x', false);`, /nothing is selected/);
    });

    it("an order that is also covered by its customer being selected is counted ONCE, and the preview says which orders were not named", () => {
      const pv = previewOf({ customers: [P.wendy], orders: [made.wendyA] });
      assert.equal(pv.orders_total, 2, "both of Wendy's orders, once each");
      assert.equal(pv.orders.filter((o) => o.with_customer).length, 2);
      const alone = previewOf({ orders: [made.wendyA] });
      assert.equal(alone.orders.filter((o) => o.with_customer).length, 0, "ticked on their own, they are not 'with the customer'");
      assert.equal(alone.customers_kept, 1);
    });
  });

  // ===================================================================================================================
  describe("D. ONE ORDER of a customer who stays", () => {
    it("deletes exactly the order, its payment, receipt and tracking; the customer profile, the account and every other order of the profile are untouched", () => {
      const r = run({ orders: [made.kenA] });
      assert.equal(r.result.ok, true);
      assert.equal(r.result.kind, "selection");
      removedExactlyAsPromised(r);
      assert.equal(r.preview.confirm_phrase, `DELETE ORDER ${orderRef(made.kenA)}`);
      assert.equal(r.removed["public.orders"], 1);
      assert.equal(r.removed["public.payments"], 1, "the deposit is part of the order and goes with it");
      assert.equal(r.removed["private.order_receipts"], 1);
      assert.ok(r.removed["public.order_tracking_events"] >= 1);
      for (const table of ["public.customers", "public.customer_accounts", "auth.users", "private.customer_claim_codes"]) assert.equal(r.removed[table], undefined, `${table} is untouched`);
      assert.equal(r.preview.customers_deleted, 0);
      assert.equal(r.preview.customers_kept, 1);
      assert.deepEqual(r.preview.customers.map((c) => [c.code, c.action]), [[codeOf(P.ken), "keep"]]);
      assert.deepEqual(r.preview.accounts, [], "no sign-in account is deleted: the profile stays");
      assert.ok(r.preview.warnings.some((w) => w.code === "kept_profile_has_account"), "the owner is told that the order will disappear from the customer's account");
      assert.equal(r.result.verification.kept_profile_rows_unchanged, true);
      assert.equal(r.result.summary.customers_deleted, 0);
      assert.equal(r.result.summary.customers_kept, 1);
      assert.equal(r.result.summary.orders, 1);
    });

    it("the financial figures are exact: revenue, cost and profit of THIS order leave the reports, and nothing else; payments and the final price are in the preview", () => {
      const pv = previewOf({ orders: [made.kenA] });
      assert.equal(pv.financials.orders, 1);
      assert.equal(pv.financials.payment_rows, 1);
      assert.equal(pv.financials.payments_minor, 50_000);
      assert.equal(pv.financials.net_payable_minor, count(`select net_payable_minor from public.orders where id = '${made.kenA}'`));
      const r = run({ orders: [made.kenA] });
      assert.equal(r.result.verification.reporting.removed.payments_minor, 50_000);
      for (const k of Object.keys(r.result.verification.reporting.before)) {
        assert.equal(Number(r.result.verification.reporting.before[k]) - Number(r.result.verification.reporting.removed[k]), Number(r.result.verification.reporting.after[k]), `${k}: after = before - removed`);
      }
    });

    it("the other orders of the same customer are byte-for-byte unchanged (the independent oracle sees no change in them or their payments)", () => {
      const r = run({ orders: [made.kenA] });
      const out = tx(`select count(*) from public.orders where customer_id = '${P.ken}';`);
      assert.equal(Number(last(out)), 3, "before the run in this clean database Ken has 3 orders");
      assert.equal(r.removed["public.orders"], 1);
      assert.equal(r.appeared["public.orders"], undefined);
      assert.equal(r.appeared["public.customers"], undefined);
    });

    it("loyalty: the points recorded against the order go with it (an award AND a redemption), the balance moves by exactly their sum, nothing else", () => {
      const before = balanceOf(P.ken);
      assert.equal(before, 300 - 50 + 200);
      const r = run({ orders: [made.kenC] });
      removedExactlyAsPromised(r);
      assert.equal(r.removed["public.loyalty_ledger"], 2, "the award and the redemption of THIS order only");
      assert.deepEqual(r.result.verification.kept_profiles, [{ code: codeOf(P.ken), balance_before: before, awards_removed: 250, balance_after: before - 250 }]);
      assert.equal(r.result.summary.points_removed, "250");
      assert.equal(r.preview.loyalty.entries, 2);
      assert.equal(r.preview.customers[0].balance_points, before);
      assert.equal(r.preview.customers[0].award_points, 250);
    });

    it("an order of a customer with NO sign-in account and nothing else attached", () => {
      const r = run({ orders: [made.realOrder], ack: true });
      removedExactlyAsPromised(r);
      assert.equal(r.removed["public.orders"], 1);
    });

    it("a blocker: removing the order's points would leave a NEGATIVE balance (they were spent elsewhere), so NOTHING is deleted", () => {
      const pv = previewOf({ orders: [made.negA] });
      assert.equal(pv.can_execute, false);
      assert.deepEqual(pv.blockers.map((b) => b.code), ["kept_balance_negative"]);
      const t = tryDelete({ orders: [made.negA] });
      assert.match(t.msg, /this cleanup is blocked: .*negative points balance/);
      assert.equal(t.same_orders && t.same_customers && t.same_ledger, true, "nothing was deleted");
    });
  });

  // ===================================================================================================================
  describe("E. ONE CUSTOMER through the selection is the same deletion as the original single-customer deletion", () => {
    const originalRun = (id) => {
      const out = tx(`${snapSql("b")}
        ${AS.olivia}select admin.synthetic_customer_preview('${id}')::text as pv \\gset
        select admin.synthetic_customer_delete('${id}', (:'pv'::jsonb) ->> 'fingerprint', (:'pv'::jsonb) ->> 'confirm_phrase', false)::text as res \\gset
        ${snapSql("a")}
        select jsonb_build_object('preview', :'pv'::jsonb, 'result', :'res'::jsonb, 'diff', ${DIFF_SQL})::text;`);
      const o = J(out);
      return { preview: o.preview, result: o.result, removed: o.diff.removed, appeared: o.diff.appeared };
    };

    it("a warning (not a blocker): the profile that stays has already spent or lost points on other records, but its balance stays above zero", () => {
      const who = randomUUID();
      addCustomer(who, "Spender Sample", "+97455559398", "spender.sample@example.test");
      const order = h.make(ONE(40_000), who);
      ledger(who, order, "award", 300);
      ledger(who, null, "adjustment", 500);
      ledger(who, null, "adjustment", -100);
      const pv = previewOf({ orders: [order] });
      assert.equal(pv.can_execute, true, "nothing blocks: 700 points before, 400 after");
      assert.deepEqual(pv.blockers, []);
      assert.ok(pv.warnings.some((w) => w.code === "points_spent_elsewhere"), "the owner is told that part of the removed points may already have been used");
      const clean = previewOf({ orders: [made.kenB] });
      assert.ok(!(clean.warnings ?? []).some((w) => w.code === "points_spent_elsewhere"), "no warning when no points leave the profile");
    });

    it("the same rows are removed, the same tables promised, the same money and points; the confirmation words are shorter and name the customer", () => {
      const viaSelection = run({ customers: [P.wendy] });
      const original = originalRun(P.wendy);
      removedExactlyAsPromised(viaSelection);
      assert.deepEqual(viaSelection.removed, original.removed, "row for row the same removal");
      assert.deepEqual(viaSelection.appeared, original.appeared);
      assert.deepEqual(promised(viaSelection.preview), promised(original.preview));
      assert.deepEqual(viaSelection.preview.financials, original.preview.financials);
      for (const k of ["rows_deleted", "tables", "orders", "customers_deleted", "accounts_deleted", "revenue_minor", "cost_minor", "profit_minor", "points_removed"]) {
        assert.equal(viaSelection.result.summary[k], original.result.summary[k], k);
      }
      assert.equal(viaSelection.preview.confirm_phrase, `DELETE CUSTOMER ${codeOf(P.wendy)}`);
      assert.equal(viaSelection.result.summary.accounts_deleted, 1, "her own sign-in account goes");
    });

    it("a customer with no order at all (claim code, note) is deleted with only what belongs to them", () => {
      const r = run({ customers: [P.solo] });
      removedExactlyAsPromised(r);
      assert.equal(r.removed["public.customers"], 1);
      assert.equal(r.removed["private.customer_claim_codes"], 1);
      assert.equal(r.removed["private.customer_notes"], 1);
      assert.equal(r.removed["public.orders"], undefined);
      assert.equal(r.preview.confirm_phrase, `DELETE CUSTOMER ${codeOf(P.solo)}`);
    });

    it("a customer is deleted WITH ALL of their orders, and the preview lists them, so nothing is removed silently", () => {
      const pv = previewOf({ customers: [P.ken] });
      assert.equal(pv.orders_total, 3);
      assert.deepEqual(pv.orders.map((o) => o.order_ref).sort(), [made.kenA, made.kenB, made.kenC].map(orderRef).sort());
      assert.ok(pv.orders.every((o) => o.with_customer));
      assert.ok(pv.customers[0].reasons.some((x) => /3 order\(s\) of this customer are deleted with it/.test(x)));
    });

    it("a staff member's sign-in linked to a deleted profile is NEVER deleted: only its link goes", () => {
      const r = run({ customers: [P.staffC] });
      removedExactlyAsPromised(r);
      assert.equal(r.removed["auth.users"], undefined);
      assert.equal(r.removed["public.customer_accounts"], 1);
      assert.equal(r.preview.accounts[0].action, "keep");
      assert.match(r.preview.accounts[0].why, /Staff account/);
    });
  });

  // ===================================================================================================================
  describe("F. PARTIAL historical imports: removing one imported customer or order never needs the whole import to go", () => {
    const elio = () => customerByName("ELIO PLACEHOLDER"); // two imported orders in the repository's synthetic file
    const cyrus = () => customerByName("CYRUS SAMPLE"); // two imported orders, with attachments
    const importFacts = (batch) =>
      J(tx(`select jsonb_build_object(
        'orders', (select count(*) from private.historical_orders where batch_id = '${batch}'),
        'customers', (select count(*) from private.historical_customers where batch_id = '${batch}'),
        'rows', (select count(*) from private.historical_import_rows where batch_id = '${batch}'),
        'groups', (select count(*) from private.historical_import_groups where batch_id = '${batch}'),
        'attachments', (select count(*) from private.historical_import_attachments where batch_id = '${batch}'),
        'batch', (select count(*) from private.historical_import_batches where id = '${batch}'),
        'resolutions', (select count(*) from private.historical_import_resolutions where batch_id = '${batch}'))::text;`));

    it("an IMPORTED customer can be deleted on its own (the original single-customer tool refuses it), and only ITS part of the import leaves", () => {
      assert.match(
        JSON.stringify(J(tx(`${AS.olivia}select admin.synthetic_customer_preview('${elio()}')::text;`)).blockers),
        /import_customer/,
        "the original single-customer tool still refuses an imported customer: nothing about it changed",
      );
      const before = importFacts(batch1);
      const pv = previewOf({ customers: [elio()] });
      assert.equal(pv.can_execute, true, JSON.stringify(pv.blockers));
      assert.equal(pv.orders_total, 2);
      assert.equal(pv.imports.length, 1);
      assert.deepEqual(
        { removed: pv.imports[0].orders_removed, remaining: pv.imports[0].orders_remaining, customers: pv.imports[0].customers_removed, customersLeft: pv.imports[0].customers_remaining },
        { removed: 2, remaining: before.orders - 2, customers: 1, customersLeft: before.customers - 1 },
      );
      const r = run({ customers: [elio()] });
      removedExactlyAsPromised(r);
      assert.equal(r.removed["private.historical_orders"], 2);
      assert.equal(r.removed["private.historical_customers"], 1);
      assert.equal(r.removed["public.orders"], 2);
      assert.equal(r.removed["public.customers"], 1);
      assert.equal(r.removed["public.loyalty_ledger"], 2, "the two imported awards");
      assert.ok(r.removed["private.historical_import_rows"] >= 2);
      assert.ok(r.removed["private.historical_import_groups"] >= 1);
      assert.equal(r.removed["private.historical_import_batches"], undefined, "the import itself stays");
      assert.equal(r.removed["private.historical_import_resolutions"], undefined, "so do its decisions");
      assert.equal(r.preview.confirm_phrase, `DELETE CUSTOMER ${codeOf(elio())}`);
    });

    it("the REST of the import is exactly as it was: the batch, its other orders, customers, rows, groups and attachments (the independent oracle sees no other change)", () => {
      const before = importFacts(batch1);
      const pv = previewOf({ customers: [elio()] });
      const rowsGone = pv.imports[0].rows_removed;
      assert.ok(rowsGone >= 2, "its two purchase rows at least");
      assert.equal(pv.imports[0].rows_remaining, before.rows - rowsGone);
      const out = tx(`
        ${AS.olivia}select admin.synthetic_selection_preview(${arr([elio()])}, ${arr([])}) as pv \\gset
        select admin.synthetic_selection_delete(${arr([elio()])}, ${arr([])}, (:'pv'::jsonb) ->> 'fingerprint', (:'pv'::jsonb) ->> 'confirm_phrase', false) as res \\gset
        reset role;
        select jsonb_build_object('facts', jsonb_build_object(
          'orders', (select count(*) from private.historical_orders where batch_id = '${batch1}'),
          'customers', (select count(*) from private.historical_customers where batch_id = '${batch1}'),
          'rows', (select count(*) from private.historical_import_rows where batch_id = '${batch1}'),
          'batch', (select count(*) from private.historical_import_batches where id = '${batch1}'),
          'imported_orders', (select count(*) from public.orders where origin = 'historical_import' and id in (select order_id from private.historical_orders where batch_id = '${batch1}')),
          'dangling_rows', (select count(*) from private.historical_import_rows r where r.order_id is not null and not exists (select 1 from public.orders o where o.id = r.order_id)),
          'dangling_provenance', (select count(*) from private.historical_orders h where not exists (select 1 from private.historical_import_rows r where r.id = h.row_id)),
          'rows_without_group', (select count(*) from private.historical_import_rows r where r.group_id is not null and not exists (select 1 from private.historical_import_groups g where g.id = r.group_id)),
          'row_not_imported', (select count(*) from private.historical_import_rows r where r.status = 'imported' and r.order_id is null)))::text;`);
      const f = J(out).facts;
      assert.deepEqual(f, { orders: before.orders - 2, customers: before.customers - 1, rows: before.rows - rowsGone, batch: 1, imported_orders: before.orders - 2, dangling_rows: 0, dangling_provenance: 0, rows_without_group: 0, row_not_imported: 0 });
    });

    it("ONE imported ORDER of an imported customer: the customer stays with its other order; only that order's row, provenance, award and attachments leave; the points balance moves by its award", () => {
      const mine = importedOrdersOf(cyrus());
      assert.equal(mine.length, 2, "CYRUS SAMPLE has two imported orders");
      const before = importFacts(batch1);
      const balance = balanceOf(cyrus());
      const r = run({ orders: [mine[0]] });
      removedExactlyAsPromised(r);
      assert.equal(r.removed["public.orders"], 1);
      assert.equal(r.removed["private.historical_orders"], 1);
      assert.equal(r.removed["private.historical_import_rows"], 1);
      assert.equal(r.removed["public.customers"], undefined, "the customer profile stays");
      assert.equal(r.removed["private.historical_customers"], undefined, "and so does its provenance as a customer of the import");
      assert.equal(r.removed["private.historical_import_groups"], undefined, "and the group that matched it");
      assert.equal(r.removed["public.loyalty_ledger"], 1, "its award leaves");
      const k = r.result.verification.kept_profiles[0];
      assert.equal(k.balance_before, balance);
      assert.equal(k.balance_after, balance - k.awards_removed);
      assert.equal(r.preview.imports[0].orders_removed, 1);
      assert.equal(r.preview.imports[0].orders_remaining, before.orders - 1);
      assert.equal(r.preview.confirm_phrase, `DELETE ORDER ${orderRef(mine[0])}`);
    });

    it("the attachments of the removed imported order leave with it, and only those", () => {
      const mine = importedOrdersOf(cyrus());
      const att = (id) => count(`select count(*) from private.historical_import_attachments a join private.historical_orders h on h.row_id = a.row_id where h.order_id = '${id}'`);
      const first = att(mine[0]);
      const second = att(mine[1]);
      assert.ok(first + second > 0, "Cyrus's imported orders carry attachments in the fixture");
      const r = run({ orders: [mine[0]] });
      assert.equal(r.removed["private.historical_import_attachments"] ?? 0, first);
      const rest = run({ orders: [mine[1]] });
      assert.equal(rest.removed["private.historical_import_attachments"] ?? 0, second);
    });

    it("an imported ORDER of an EXISTING website profile: the profile and its own website order stay; only the imported order leaves; the second import's other orders stay", () => {
      const hybridImported = importedOrdersOf(P.hybrid);
      assert.equal(hybridImported.length, 2);
      const before = importFacts(batch2);
      const r = run({ orders: [hybridImported[0]] });
      removedExactlyAsPromised(r);
      assert.equal(r.removed["public.orders"], 1);
      assert.equal(r.removed["public.customers"], undefined);
      assert.equal(r.preview.customers[0].action, "keep");
      assert.equal(r.preview.imports[0].batch_id, batch2);
      assert.equal(r.preview.imports[0].orders_remaining, before.orders - 1);
      // the website order is still there afterwards, unchanged (the oracle found no changed row besides the audit entry)
      assert.equal(r.appeared["public.orders"], undefined);
    });

    it("deleting an existing profile that took part in an import removes ITS import rows, group and orders; the second import's other customer and order stay", () => {
      const before = importFacts(batch2);
      const pv = previewOf({ customers: [P.hybrid] });
      assert.equal(pv.can_execute, true, JSON.stringify(pv.blockers));
      assert.equal(pv.orders_total, 3, "the website order and the two imported ones are all listed");
      const r = run({ customers: [P.hybrid] });
      removedExactlyAsPromised(r);
      assert.equal(r.removed["private.historical_orders"], 2);
      assert.equal(r.removed["private.historical_customers"], undefined, "the profile was NOT created by the import, so there is no such record");
      assert.ok(r.removed["private.historical_import_groups"] >= 1);
      assert.equal(r.preview.imports[0].orders_remaining, before.orders - 2);
    });

    it("after a partial removal the whole-import deletion still works on what is left, and ends with nothing of the import in the database", () => {
      const out = tx(`
        ${AS.olivia}select admin.synthetic_selection_preview(${arr([elio()])}, ${arr([])}) as pv \\gset
        select admin.synthetic_selection_delete(${arr([elio()])}, ${arr([])}, (:'pv'::jsonb) ->> 'fingerprint', (:'pv'::jsonb) ->> 'confirm_phrase', false) as res \\gset
        select admin.synthetic_batch_preview('${batch1}')::text as bp \\gset
        select admin.synthetic_batch_delete('${batch1}', (:'bp'::jsonb) ->> 'fingerprint', (:'bp'::jsonb) ->> 'confirm_phrase', false) as bres \\gset
        reset role;
        select jsonb_build_object('bp', :'bp'::jsonb, 'left', jsonb_build_object(
          'batch', (select count(*) from private.historical_import_batches where id = '${batch1}'),
          'orders', (select count(*) from private.historical_orders where batch_id = '${batch1}'),
          'rows', (select count(*) from private.historical_import_rows where batch_id = '${batch1}'),
          'groups', (select count(*) from private.historical_import_groups where batch_id = '${batch1}'),
          'attachments', (select count(*) from private.historical_import_attachments where batch_id = '${batch1}'),
          'customers', (select count(*) from private.historical_customers where batch_id = '${batch1}'),
          'imported_orders_of_batch', (select count(*) from public.orders o where o.origin = 'historical_import' and o.id not in (select order_id from private.historical_orders))))::text;`);
      const o = J(out);
      assert.equal(o.bp.orders_total, 23);
      assert.equal(o.bp.customers_deleted, 18);
      assert.equal(o.bp.can_execute, true);
      assert.deepEqual(o.left, { batch: 0, orders: 0, rows: 0, groups: 0, attachments: 0, customers: 0, imported_orders_of_batch: 0 });
    });

    /**
     * The import's LIVE data (what the import page reads: admin.hist_get_batch) after a partial removal, checked against figures worked out from OTHER tables
     * (the orders and the loyalty ledger), and then the deletion of what is left of the import, in one rolled-back transaction.
     */
    const liveAfterRemoval = ({ batch, customers = [], orders = [] }) => {
      const mine = `(select order_id from private.historical_orders where batch_id = '${batch}')`;
      const out = tx(`
        ${AS.olivia}select admin.synthetic_selection_preview(${arr(customers)}, ${arr(orders)}) as pv \\gset
        select admin.synthetic_selection_delete(${arr(customers)}, ${arr(orders)}, (:'pv'::jsonb) ->> 'fingerprint', (:'pv'::jsonb) ->> 'confirm_phrase', false) as res \\gset
        select admin.hist_get_batch('${batch}')::text as live \\gset
        select admin.hist_list_batches()::text as listing \\gset
        reset role;
        select jsonb_build_object('live', :'live'::jsonb, 'listing', :'listing'::jsonb, 'oracle', jsonb_build_object(
          'orders', (select count(*) from private.historical_orders where batch_id = '${batch}'),
          'points', (select coalesce(sum(l.points), 0) from public.loyalty_ledger l where l.entry_type = 'award' and l.order_id in ${mine}),
          'customers', (select count(distinct o.customer_id) from public.orders o where o.id in ${mine}),
          'imported_rows_without_order', (select count(*) from private.historical_import_rows r where r.batch_id = '${batch}' and r.kind = 'purchase' and r.status = 'imported' and r.order_id is null),
          'orders_without_row', (select count(*) from private.historical_orders ho where ho.batch_id = '${batch}' and not exists (select 1 from private.historical_import_rows r where r.order_id = ho.order_id)),
          'groups_without_rows', (select count(*) from private.historical_import_groups g where g.batch_id = '${batch}'
              and not exists (select 1 from private.historical_import_rows r join private.historical_import_groups rg on rg.id = r.group_id where coalesce(rg.merged_into, rg.id) = g.id)),
          'groups_of_missing_customers', (select count(*) from private.historical_import_groups g where g.batch_id = '${batch}' and g.customer_choice = 'new' and not exists (select 1 from public.customers c where c.id = g.customer_id))))::text;`);
      return J(out);
    };

    it("after partial removals the import's LIVE data is correct (totals agree with the orders and the ledger, no row or order without its partner, no group of a deleted customer) and a re-read works", () => {
      const mine = importedOrdersOf(customerByName("CYRUS SAMPLE"));
      assert.ok(mine.length >= 2);
      // one imported ORDER of a customer who stays + one imported CUSTOMER (with its orders), removed together
      const o = liveAfterRemoval({ batch: batch1, customers: [customerByName("ELIO PLACEHOLDER")], orders: [mine[0]] });
      const t = o.live.totals;
      assert.equal(t.orders, o.oracle.orders, "the import page's order count is the number of orders the import still has");
      assert.equal(t.points, o.oracle.points, "its points are the award entries of those orders in the ledger");
      assert.equal(t.customers, o.oracle.customers, "its customers are the customers of those orders");
      assert.equal(o.oracle.imported_rows_without_order, 0);
      assert.equal(o.oracle.orders_without_row, 0);
      assert.equal(o.oracle.groups_of_missing_customers, 0);
      assert.equal(o.oracle.groups_without_rows, 0, "no import group is left without rows");
      assert.equal(o.live.rows.filter((r) => r.kind === "purchase" && r.status === "imported" && !r.order_ref).length, 0, "every imported row shows its order");
      assert.equal(o.live.groups.length, o.live.groups.filter((g) => g.orders > 0).length, "every customer group listed has orders");
      assert.equal(o.live.batch.status, "committed", "the import is still a committed import");
      assert.ok(o.live.result, "the committed report (a snapshot) is still there");
      assert.ok(Array.isArray(o.listing) || o.listing, "the list of imports can still be read");
    });

    it("an existing profile whose imported orders are ALL removed: the import page shows exactly the customers the import still has (the provenance group of the kept profile is hidden by the page itself), and totals still agree", () => {
      const hybrid = importedOrdersOf(P.hybrid);
      assert.equal(hybrid.length, 2);
      const o = liveAfterRemoval({ batch: batch2, orders: hybrid });
      assert.equal(o.live.totals.orders, o.oracle.orders);
      assert.equal(o.live.totals.points, o.oracle.points);
      assert.equal(o.live.totals.customers, o.oracle.customers);
      assert.equal(o.oracle.orders, 1, "the second import's other customer and its order stay");
      // The group record of the kept profile stays (the profile took part in the import) and has no order; the import page lists only groups with orders (or merged ones)
      // (src/components/admin/historical-review.tsx: `batch.groups.filter((g) => g.orders > 0 || g.merged_into)`), so what the owner sees is exactly the customers that still have orders.
      const empty = o.live.groups.filter((g) => g.orders === 0);
      assert.equal(empty.length, o.oracle.groups_without_rows, "an empty group is only ever the kept profile's own provenance group");
      assert.deepEqual(empty.map((g) => g.existing_customer_id), [P.hybrid]);
      const shown = o.live.groups.filter((g) => g.orders > 0 || g.merged_into);
      assert.equal(shown.length, o.oracle.customers, "one listed customer per customer the import still has");
    });

    it("what is left of the import after order-only removals can be deleted as a whole, and nothing of the import remains", () => {
      const mine = importedOrdersOf(customerByName("CYRUS SAMPLE"));
      const out = tx(`
        ${AS.olivia}select admin.synthetic_selection_preview(${arr([])}, ${arr(mine)}) as pv \\gset
        select admin.synthetic_selection_delete(${arr([])}, ${arr(mine)}, (:'pv'::jsonb) ->> 'fingerprint', (:'pv'::jsonb) ->> 'confirm_phrase', false) as res \\gset
        select admin.synthetic_batch_preview('${batch1}')::text as bp \\gset
        select admin.synthetic_batch_delete('${batch1}', (:'bp'::jsonb) ->> 'fingerprint', (:'bp'::jsonb) ->> 'confirm_phrase', false) as bres \\gset
        reset role;
        select jsonb_build_object('bp', :'bp'::jsonb, 'left', jsonb_build_object(
          'batch', (select count(*) from private.historical_import_batches where id = '${batch1}'),
          'orders', (select count(*) from private.historical_orders where batch_id = '${batch1}'),
          'rows', (select count(*) from private.historical_import_rows where batch_id = '${batch1}'),
          'groups', (select count(*) from private.historical_import_groups where batch_id = '${batch1}'),
          'attachments', (select count(*) from private.historical_import_attachments where batch_id = '${batch1}'),
          'customers', (select count(*) from private.historical_customers where batch_id = '${batch1}')))::text;`);
      const o = J(out);
      assert.equal(o.bp.can_execute, true);
      assert.deepEqual(o.left, { batch: 0, orders: 0, rows: 0, groups: 0, attachments: 0, customers: 0 });
    });

    it("selecting EVERY imported customer of an import through the selection deletes the same orders as the whole-import tool, and leaves the (now empty) import record", () => {
      const ids = lines(tx(`select customer_id from private.historical_customers where batch_id = '${batch1}' order by customer_id;`));
      assert.equal(ids.length, 19);
      const r = run({ customers: ids });
      removedExactlyAsPromised(r);
      assert.equal(r.removed["public.orders"], 25);
      assert.equal(r.removed["public.customers"], 19);
      assert.equal(r.removed["private.historical_orders"], 25);
      assert.equal(r.removed["private.historical_import_batches"], undefined, "the batch record is left for the whole-import tool");
      assert.equal(r.result.summary.revenue_minor, "10633400");
      assert.equal(r.result.summary.points_removed, "10632");
    });

    it("the registry change did not move the whole-import deletion: the original batch tool removes the same rows as before (25 orders, 19 customers, 21 attachments, the batch)", () => {
      const out = tx(`${snapSql("b")}
        ${AS.olivia}select admin.synthetic_batch_preview('${batch1}')::text as pv \\gset
        select admin.synthetic_batch_delete('${batch1}', (:'pv'::jsonb) ->> 'fingerprint', (:'pv'::jsonb) ->> 'confirm_phrase', false)::text as res \\gset
        ${snapSql("a")}
        select jsonb_build_object('diff', ${DIFF_SQL})::text;`);
      const removed = J(out).diff.removed;
      assert.equal(removed["public.orders"], 25);
      assert.equal(removed["public.customers"], 19);
      assert.equal(removed["private.historical_import_attachments"], 21);
      assert.equal(removed["private.historical_import_batches"], 1);
    });
  });

  // ===================================================================================================================
  describe("G. BULK: one combined plan, shared dependencies counted once", () => {
    it("customers and orders together: the plan is the union, orders of selected customers are counted once, a profile that stays is listed once, and the confirmation words say how many", () => {
      const customers = [P.wendy, P.solo];
      const orders = [made.kenA, made.kenB, made.wendyA];
      const pv = previewOf({ customers, orders });
      assert.equal(pv.orders_total, 4, "Wendy's two + Ken's two (Wendy's selected order is covered by her being selected)");
      assert.equal(pv.customers_deleted, 2);
      assert.equal(pv.customers_kept, 1);
      assert.equal(pv.customers.filter((c) => c.action === "keep").length, 1, "Ken is listed once although two of his orders were ticked");
      assert.equal(pv.confirm_phrase, "DELETE 4 ORDERS 2 CUSTOMERS");
      assert.equal(pv.target.orders_selected, 3);
      assert.equal(pv.target.customers_selected, 2);
      const r = run({ customers, orders });
      removedExactlyAsPromised(r);
      assert.equal(r.removed["public.orders"], 4);
      assert.equal(r.removed["public.customers"], 2);
      assert.equal(r.result.summary.orders, 4);
      assert.equal(r.result.summary.orders_selected, 3);
      assert.equal(r.result.summary.customers_selected, 2);
    });

    it("the financial figures of a bulk deletion reconcile with an independent sum over the same orders, and the reports lose exactly that", () => {
      const customers = [P.wendy];
      const orders = [made.kenA, made.kenB, made.kenC];
      const all = [...ordersOfCustomer(P.wendy), made.kenA, made.kenB, made.kenC];
      const independentNet = count(`select coalesce(sum(net_payable_minor) filter (where status <> 'cancelled'), 0) from public.orders where id = any(${arr(all)})`);
      const independentPayments = count(`select coalesce(sum(amount_minor), 0) from public.payments where order_id = any(${arr(all)})`);
      const pv = previewOf({ customers, orders });
      assert.equal(pv.financials.orders, all.length);
      assert.equal(Number(pv.financials.net_payable_minor), independentNet);
      assert.equal(Number(pv.financials.payments_minor), independentPayments);
      const r = run({ customers, orders });
      removedExactlyAsPromised(r);
      for (const k of Object.keys(r.result.verification.reporting.before)) {
        assert.equal(Number(r.result.verification.reporting.before[k]) - Number(r.result.verification.reporting.removed[k]), Number(r.result.verification.reporting.after[k]), k);
      }
    });

    it("loyalty of a bulk deletion: two ticked orders of the same profile move its balance once, by the sum of both", () => {
      const before = balanceOf(P.ken);
      const r = run({ orders: [made.kenC, made.kenA] });
      removedExactlyAsPromised(r);
      assert.equal(r.result.verification.kept_profiles.length, 1);
      assert.equal(r.result.verification.kept_profiles[0].balance_after, before - 250);
    });

    it("a customer who is deleted and an order of a customer who stays, in one go: the one who stays keeps everything but that order", () => {
      const r = run({ customers: [P.solo], orders: [made.kenB] });
      removedExactlyAsPromised(r);
      assert.equal(r.removed["public.customers"], 1);
      assert.equal(r.removed["public.orders"], 1);
      assert.equal(r.preview.confirm_phrase, "DELETE 1 ORDER 1 CUSTOMER");
    });

    it("an imported customer, a website customer and a website order together", () => {
      const r = run({ customers: [customerByName("ELIO PLACEHOLDER"), P.solo], orders: [made.kenB] });
      removedExactlyAsPromised(r);
      assert.equal(r.removed["public.orders"], 3);
      assert.equal(r.removed["private.historical_orders"], 2);
      assert.equal(r.result.summary.customers_deleted, 2);
    });

    it("every customer of the database at once is one plan (and 501 are refused, above)", () => {
      const ids = lines(tx(`select id from public.customers order by id;`));
      assert.ok(ids.length >= 20);
      const pv = previewOf({ customers: ids });
      assert.equal(pv.target.customers_selected, ids.length);
      assert.equal(pv.customers_deleted, ids.length);
      assert.equal(pv.orders_total, count(`select count(*) from public.orders`));
    });
  });

  // ===================================================================================================================
  describe("H. all or none, stale previews, confirmation, acknowledgement", () => {
    it("one blocked item stops the WHOLE selection: nothing is deleted, not even the items that were fine on their own", () => {
      const pv = previewOf({ customers: [P.solo], orders: [made.xrOrder] });
      assert.equal(pv.can_execute, false);
      assert.ok(pv.blockers.some((b) => b.code === "outside_reference"), JSON.stringify(pv.blockers));
      const t = tryDelete({ customers: [P.solo], orders: [made.xrOrder] });
      assert.match(t.msg, /this cleanup is blocked: .*still refer to/);
      assert.equal(t.same_orders && t.same_customers && t.same_ledger, true, "Solo, who was fine on their own, is still there");
      assert.equal(t.guards_on, true);
    });

    it("a preview that went stale is refused: anything that changes the impact (here, a loyalty balance) moves the fingerprint", () => {
      const t = tryDelete({ orders: [made.kenC], between: `select admin.adjust_loyalty('${P.ken}', 5, 'the owner changed something after the preview');` });
      assert.match(t.msg, /the impact has changed since the preview/);
      assert.equal(t.same_orders && t.same_customers, true, "nothing was deleted");
    });

    it("a wrong or empty confirmation is refused with the words to type; a made-up fingerprint is refused", () => {
      const wrong = tryDelete({ orders: [made.kenB], phrase: "delete it" });
      assert.match(wrong.msg, new RegExp(`the confirmation does not match: type exactly  DELETE ORDER ${orderRef(made.kenB)}`));
      const empty = tryDelete({ orders: [made.kenB], phrase: "" });
      assert.match(empty.msg, /the confirmation does not match/);
      const fake = tryDelete({ orders: [made.kenB], fingerprint: "a".repeat(32) });
      assert.match(fake.msg, /the impact has changed since the preview/);
    });

    it("a record that does not look synthetic needs the extra acknowledgement, and then a different phrase", () => {
      const pv = previewOf({ orders: [made.realOrder] });
      assert.equal(pv.needs_ack, true);
      assert.equal(pv.confirm_phrase, `DELETE NON-SYNTHETIC ORDER ${orderRef(made.realOrder)}`);
      const t = tryDelete({ orders: [made.realOrder], ack: false });
      assert.match(t.msg, /does not look like synthetic data/);
      const r = run({ orders: [made.realOrder], ack: true });
      assert.equal(r.result.ok, true);
      assert.equal(previewOf({ orders: [made.kenB] }).needs_ack, false);
    });

    it("an acknowledgement given for a selection that does not need it changes nothing (and the phrase is still checked)", () => {
      const t = tryDelete({ orders: [made.kenB], ack: true, phrase: "x" });
      assert.match(t.msg, /the confirmation does not match/);
    });

    it("a record that vanished between the preview and the delete (someone else deleted it) is refused with a plain sentence, and nothing else is deleted", () => {
      const code = codeOf(P.solo);
      const t = tryDelete({
        customers: [P.solo],
        orders: [made.kenB],
        between: `select admin.synthetic_customer_delete('${P.solo}', (admin.synthetic_customer_preview('${P.solo}') ->> 'fingerprint'), 'DELETE TEST CUSTOMER ${code}', false);`,
      });
      assert.match(t.msg, /^1 of the selected records no longer exist \(someone may already have deleted them\)\. Reload the page and select again\. Nothing was deleted\./);
      assert.equal(t.same_customers, false, "Solo is gone (deleted by the other person)");
      assert.equal(count(`select count(*) from public.orders where id = '${made.kenB}'`), 1, "and the other selected order was NOT deleted by the refused attempt");
    });
  });

  // ===================================================================================================================
  describe("I. atomicity, guards and audit", () => {
    it("FAULT INJECTION: a failure after the deletes rolls EVERYTHING back (nothing deleted, guards on, no audit entry)", () => {
      db.commit(`create function public.zz_refuse_user_delete() returns trigger language plpgsql as $f$ begin raise exception 'the sign-in account cannot be deleted right now'; end $f$;
        create trigger zz_refuse_user_delete before delete on auth.users for each row execute function public.zz_refuse_user_delete();`);
      try {
        const counts = () => lines(db.cluster.psql(`select schemaname || '.' || tablename || ':' || (xpath('/row/c/text()', query_to_xml('select count(*) as c from ' || quote_ident(schemaname) || '.' || quote_ident(tablename), false, true, '')))[1]::text from pg_tables where schemaname in ('public','private') order by 1`).out);
        const before = counts();
        const r = db.cluster.psql(`begin;\n${AS.olivia}select admin.synthetic_selection_preview(${arr([P.wendy])}, ${arr([made.kenB])}) ->> 'fingerprint' as fp \\gset
          select admin.synthetic_selection_delete(${arr([P.wendy])}, ${arr([made.kenB])}, :'fp', 'DELETE 3 ORDERS 1 CUSTOMER', false);\ncommit;`);
        assert.equal(r.ok, false);
        assert.match(r.err, /the sign-in account cannot be deleted right now/);
        assert.deepEqual(counts(), before, "every table has exactly the rows it had");
        assert.equal(count(`select count(*) from pg_trigger where tgenabled <> 'O' and not tgisinternal`), 0, "every guard is enabled");
        assert.equal(count(`select count(*) from private.audit_log where action like 'synthetic_cleanup.%'`), 0);
      } finally {
        db.commit(`drop trigger zz_refuse_user_delete on auth.users; drop function public.zz_refuse_user_delete();`);
      }
    });

    it("FAULT INJECTION: a side effect (a rewrite rule, which the trigger review cannot see) on the profile that STAYS is caught and rolled back", () => {
      refuses(
        `create rule zz_touch_customer as on delete to public.order_items do also update public.customers set phone = phone where id = (select customer_id from public.orders where id = old.order_id);
         ${AS.olivia}select admin.synthetic_selection_preview(${arr([])}, ${arr([made.kenB])}) ->> 'fingerprint' as fp \\gset
         select admin.synthetic_selection_delete(${arr([])}, ${arr([made.kenB])}, :'fp', 'DELETE ORDER ${orderRef(made.kenB)}', false);`,
        /an unrelated record changed \(public\.customers\)|a customer profile that stays was changed/,
        "",
      );
    });

    it("FAULT INJECTION: a delete trigger nobody reviewed on a table the cleanup deletes from blocks the whole selection (fail closed)", () => {
      refuses(
        `create function public.zz_noop() returns trigger language plpgsql as $f$ begin return old; end $f$;
         create trigger zz_noop after delete on public.orders for each row execute function public.zz_noop();
         ${AS.olivia}select admin.synthetic_selection_preview(${arr([])}, ${arr([made.kenB])}) ->> 'fingerprint' as fp \\gset
         select admin.synthetic_selection_delete(${arr([])}, ${arr([made.kenB])}, :'fp', 'DELETE ORDER ${orderRef(made.kenB)}', false);`,
        /this cleanup is blocked: The delete trigger zz_noop on public\.orders .* has not been reviewed for the cleanup/,
        "",
      );
    });

    it("FAULT INJECTION: a delete that silently does less than the preview promised (a rewrite rule) is refused and rolled back", () => {
      refuses(
        `create rule zz_skip_note_delete as on delete to private.order_notes do instead nothing;
         ${AS.olivia}select admin.synthetic_selection_preview(${arr([])}, ${arr([made.kenB])}) ->> 'fingerprint' as fp \\gset
         select admin.synthetic_selection_delete(${arr([])}, ${arr([made.kenB])}, :'fp', 'DELETE ORDER ${orderRef(made.kenB)}', false);`,
        /deleted 0 row\(s\) from private\.order_notes but the preview promised 1\. Everything was rolled back\./,
        "",
      );
    });

    it("FAULT INJECTION: a side effect on a customer that is neither deleted nor kept (a bystander of the import) is caught and rolled back", () => {
      const mine = importedOrdersOf(customerByName("CYRUS SAMPLE"));
      refuses(
        `create rule zz_touch_bystander as on delete to private.historical_orders do also update public.customers set phone = phone where full_name = 'Gus Example';
         ${AS.olivia}select admin.synthetic_selection_preview(${arr([])}, ${arr([mine[0]])}) ->> 'fingerprint' as fp \\gset
         select admin.synthetic_selection_delete(${arr([])}, ${arr([mine[0]])}, :'fp', 'DELETE ORDER ${orderRef(mine[0])}', false);`,
        /an unrelated record changed \(customers\)/,
        "",
      );
    });

    it("FAULT INJECTION: a side effect on a row of a table the cleanup also deletes from, which is NOT being deleted (an unrelated customer's staff note), is caught and rolled back", () => {
      refuses(
        `create rule zz_touch_note as on delete to public.order_items do also update private.customer_notes set note = 'tampered' where customer_id = '${P.wendy}';
         ${AS.olivia}select admin.synthetic_selection_preview(${arr([])}, ${arr([made.kenB])}) ->> 'fingerprint' as fp \\gset
         select admin.synthetic_selection_delete(${arr([])}, ${arr([made.kenB])}, :'fp', 'DELETE ORDER ${orderRef(made.kenB)}', false);`,
        /an unrelated record changed \(private\.customer_notes\)/,
        "",
      );
    });

    it("a committed historical import cannot be edited by a side effect either: the platform's own guard refuses it (and nothing is deleted)", () => {
      const mine = importedOrdersOf(customerByName("CYRUS SAMPLE"));
      refuses(
        `create rule zz_touch_import_rows as on delete to private.historical_orders do also update private.historical_import_rows set month_label = 'tampered'
           where batch_id = (select r.batch_id from private.historical_import_rows r where r.order_id = old.order_id limit 1) and order_id is distinct from old.order_id;
         ${AS.olivia}select admin.synthetic_selection_preview(${arr([])}, ${arr([mine[0]])}) ->> 'fingerprint' as fp \\gset
         select admin.synthetic_selection_delete(${arr([])}, ${arr([mine[0]])}, :'fp', 'DELETE ORDER ${orderRef(mine[0])}', false);`,
        /a committed import cannot be edited/,
        "",
      );
    });

    it("FAULT INJECTION: a side effect that removes a loyalty entry of the profile that STAYS (another order's points) is caught and rolled back", () => {
      refuses(
        `create rule zz_drop_points as on delete to public.order_items do also delete from public.loyalty_ledger where order_id = '${made.kenC}' and entry_type = 'redemption';
         ${AS.olivia}select admin.synthetic_selection_preview(${arr([])}, ${arr([made.kenB])}) ->> 'fingerprint' as fp \\gset
         select admin.synthetic_selection_delete(${arr([])}, ${arr([made.kenB])}, :'fp', 'DELETE ORDER ${orderRef(made.kenB)}', false);`,
        /an unrelated record changed \(public\.loyalty_ledger\)|the balance of a profile that stays changed/,
        "",
      );
    });

    it("the protections are back after a successful run (state digest), and the append-only guards still refuse a delete from any other caller", () => {
      const out = tx(`
        select md5(string_agg(tgrelid::regclass::text || tgname || tgenabled::text, ',' order by tgrelid::regclass::text, tgname)) as trig_before from pg_trigger where not tgisinternal \\gset
        ${AS.olivia}
        select admin.synthetic_selection_preview(${arr([P.wendy])}, ${arr([made.kenB])}) ->> 'fingerprint' as fp \\gset
        select admin.synthetic_selection_delete(${arr([P.wendy])}, ${arr([made.kenB])}, :'fp', 'DELETE 3 ORDERS 1 CUSTOMER', false) as res \\gset
        reset role;
        select md5(string_agg(tgrelid::regclass::text || tgname || tgenabled::text, ',' order by tgrelid::regclass::text, tgname)) as trig_after from pg_trigger where not tgisinternal \\gset
        select (:'trig_before' = :'trig_after')::text || '|' || (select count(*) from pg_trigger where tgenabled <> 'O' and not tgisinternal)
          || '|' || public.zz_attempt('delete from public.payments') || '|' || public.zz_attempt('delete from private.historical_orders') || '|' || public.zz_attempt('delete from private.audit_log');`);
      const [same, off, ...refused] = last(out).split("|");
      assert.equal(same, "true");
      assert.equal(off, "0");
      for (const part of refused) assert.match(part, /^REFUSED: /, part);
    });

    it("no orphaned record is left: every foreign key of every table has zero dangling rows after a mixed selection", () => {
      const fks = lines(db.cluster.psql(`select conrelid::regclass::text || '|' || confrelid::regclass::text || '|' ||
          (select string_agg('c.' || quote_ident(a.attname) || ' = p.' || quote_ident(b.attname), ' and ' order by k.ord) from unnest(conkey, confkey) with ordinality k(ck, pk, ord)
            join pg_attribute a on a.attrelid = conrelid and a.attnum = k.ck join pg_attribute b on b.attrelid = confrelid and b.attnum = k.pk) || '|' ||
          (select string_agg('c.' || quote_ident(a.attname) || ' is not null', ' and ') from unnest(conkey) k(ck) join pg_attribute a on a.attrelid = conrelid and a.attnum = k.ck)
        from pg_constraint where contype = 'f' and connamespace in ('public'::regnamespace, 'private'::regnamespace)`).out);
      assert.ok(fks.length > 55);
      const orphanSql = fks.map((l) => { const [c, p, join, nn] = l.split("|"); return `(select count(*) from ${c} c where ${nn} and not exists (select 1 from ${p} p where ${join}))`; }).join(" + ");
      const mine = importedOrdersOf(customerByName("CYRUS SAMPLE"));
      const out = tx(`${AS.olivia}
        select admin.synthetic_selection_preview(${arr([P.wendy, customerByName("ELIO PLACEHOLDER")])}, ${arr([made.kenA, mine[0]])}) as pv \\gset
        select admin.synthetic_selection_delete(${arr([P.wendy, customerByName("ELIO PLACEHOLDER")])}, ${arr([made.kenA, mine[0]])}, (:'pv'::jsonb) ->> 'fingerprint', (:'pv'::jsonb) ->> 'confirm_phrase', false) as res \\gset
        reset role;
        select ${orphanSql};`);
      assert.equal(last(out), "0");
    });

    it("one audit entry: identifiers and counts only (no name, phone number, address or file label), by the owner; earlier entries stay unchanged", () => {
      const mine = importedOrdersOf(customerByName("CYRUS SAMPLE"));
      const out = tx(`${AS.olivia}
        select admin.synthetic_selection_preview(${arr([P.wendy])}, ${arr([made.kenB, mine[0]])}) as pv \\gset
        select admin.synthetic_selection_delete(${arr([P.wendy])}, ${arr([made.kenB, mine[0]])}, (:'pv'::jsonb) ->> 'fingerprint', (:'pv'::jsonb) ->> 'confirm_phrase', false) as res \\gset
        reset role;
        select jsonb_build_object('n', (select count(*) from private.audit_log where action like 'synthetic_cleanup.%'),
          'row', (select to_jsonb(a) from private.audit_log a where action like 'synthetic_cleanup.%' order by id desc limit 1))::text;`);
      const o = J(out);
      assert.equal(o.n, 1);
      assert.equal(o.row.action, "synthetic_cleanup.selection_deleted");
      assert.equal(o.row.entity, "selection");
      assert.match(o.row.entity_id, /^[0-9a-f]{32}$/);
      assert.equal(o.row.actor, ID.olivia);
      const text = JSON.stringify(o.row);
      for (const personal of ["Wendy", "Webster", "wendy.", "+9745555", "@example", "synthetic-historical-orders", "second-import", "Ken Keeper", "CYRUS", "Cyrus"]) {
        assert.ok(!text.includes(personal), `the audit entry does not contain ${personal}`);
      }
      assert.ok(Array.isArray(o.row.details.imports), "which imports were touched is recorded by id and counts");
      assert.deepEqual(Object.keys(o.row.details.imports[0]).sort(), ["batch_id", "customers_remaining", "customers_removed", "groups_removed", "orders_remaining", "orders_removed", "refunds_remaining", "refunds_removed", "rows_remaining", "rows_removed", "status"]);
      assert.equal(o.row.details.orders_selected, 2);
      assert.equal(o.row.details.customers_selected, 1);
    });

    it("repeating a finished selection deletion finds nothing left and is refused: it is never done twice", () => {
      const first = `select admin.synthetic_selection_delete(${arr([P.solo])}, ${arr([])}, (admin.synthetic_selection_preview(${arr([P.solo])}, ${arr([])}) ->> 'fingerprint'), (admin.synthetic_selection_preview(${arr([P.solo])}, ${arr([])}) ->> 'confirm_phrase'), false);`;
      const t = tryDelete({ customers: [P.solo], between: first });
      assert.match(t.msg, /^1 of the selected records no longer exist/);
    });
  });
});
