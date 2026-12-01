// PLAT-0011: HISTORICAL REFUND ROWS, DATABASE layer. Real PostgreSQL, the real migrations, the real staff functions (admin.hist_*), the real importer library
// (src/lib/staff/historical, run on synthetic CSV text) and the real row level security. Every name, phone and amount is SYNTHETIC; no real file is read.
//
// What it proves: a refund row is accepted with a blank revenue; a normal sale still needs one; nothing is linked by name; the owner chooses among several
// sales; an unallocated refund is a real, visible refund that touches no customer, order, payment or point; the same refund is never recorded twice; the
// preview shows gross, refunds, net and the profit after refunds; the commit is atomic, idempotent and dry-runnable.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { register } from "node:module";
import { after, before, describe, it } from "node:test";
import { findPgBin } from "./harness.mjs";
import { AS, ID, startDatabase } from "./fixtures.mjs";
import { ONE, lines, makeHelpers, seedIdempotencyFixtures } from "./support/idempotency-helpers.mjs";

register("./support/alias-loader.mjs", import.meta.url);

const haveServer = Boolean(findPgBin());
if (!haveServer && process.env.M1_REQUIRE_PG === "1") throw new Error("M1_REQUIRE_PG=1 but no PostgreSQL server programs were found (set PG_BIN)");
let lib = null;
let skipReason = false;
try {
  lib = { p: await import("../../src/lib/staff/historical/parse.ts"), pl: await import("../../src/lib/staff/historical/payload.ts") };
} catch (error) {
  if (process.env.M1_REQUIRE_PG === "1") throw error;
  skipReason = `this Node version cannot import TypeScript directly (${error.code ?? error.message})`;
}
const suite = haveServer && !skipReason ? describe : describe.skip;

const qatarToday = () => {
  const q = new Date(Date.now() + 3 * 3_600_000);
  return { y: q.getUTCFullYear(), m: q.getUTCMonth() + 1, d: q.getUTCDate() };
};
const analyze = (text, extra = {}) => lib.p.analyzeHistoricalCsv(text, { today: qatarToday(), ratePerPointMinor: 1000, ...extra });
const HEADER = "Customer,Phone Number,Date,Revenue,Cost,Profit,Month,Receipt,Refund,Order Ref,Notes,Recoverable Product Cost\n";
/**
 * rows: ["P", name, phone, date, revenue, cost] a sale, ["R", name, phone, date, refund, orderRef?, recovery?] a refund. A refund states "0" recovered unless a test says
 * otherwise (the owner must decide every refund's recoverable cost before an import; the recovery itself is covered in refunds.recovery.import.db.test.mjs).
 */
const csvOf = (rows) =>
  HEADER +
  rows
    .map((r) => {
      if (r[0] === "P") {
        const [, name, phone, date, revenue, cost = ""] = r;
        return [name, phone, date, revenue, cost, cost === "" ? "" : String(Number(revenue) - Number(cost)), "", "", "", "", "", ""].join(",");
      }
      const [, name, phone, date, refund, ref = "", recovery = "0"] = r;
      return [name, phone, date, "", "", "", "", "", refund, ref, "", recovery].join(",");
    })
    .join("\n") +
  "\n";

let unique = 0;
const NAMES = ["Alpha", "Bravo", "Charlie", "Delta", "Echo", "Foxtrot", "Golf", "Hotel", "India", "Juliet", "Kilo", "Lima", "Mike", "November", "Oscar", "Papa"];
const uniq = () => `Refundtest ${NAMES[unique % 16]} ${Math.floor(unique++ / 16)}`;
const phoneOf = () => `+974551${String(10000 + unique * 13).slice(-5)}`;
const person = () => ({ name: uniq(), phone: phoneOf() });

suite("historical refund rows: real PostgreSQL, real migrations, the real importer", () => {
  let db;
  let h = {};
  const last = (out) => lines(out).pop() ?? "";
  const J = (out) => JSON.parse(last(out));
  const commit = (sql, who = AS.olivia) => db.commit(`${who}${/;\s*$/.test(sql) ? sql : `${sql};`}`);
  const scalar = (sql, who = "") => h.scalar(sql, who);
  const failing = (sql, who = AS.olivia) => {
    const r = db.cluster.psql(`\\set VERBOSITY verbose\nbegin;\n${who}${/;\s*$/.test(sql) ? sql : `${sql};`}\ncommit;`);
    return { ok: r.ok, err: r.err ?? "", code: /ERROR:\s+([0-9A-Z]{5}):/.exec(r.err ?? "")?.[1] ?? null };
  };
  const stage = (text, extra = {}) => {
    const a = analyze(text, extra);
    assert.equal(a.ok, true, a.message);
    return J(commit(`select admin.hist_stage_batch($j$${JSON.stringify(lib.pl.stagePayload(a, "synthetic"))}$j$::jsonb)`));
  };
  const get = (id) => J(commit(`select admin.hist_get_batch('${id}')`));
  const link = (id, rowId, choice, linkRow = null, orderRef = null) =>
    J(commit(`select admin.hist_set_refund_link('${id}', '${rowId}', '${choice}', ${linkRow ?? "null"}, ${orderRef ? `'${orderRef}'` : "null"})`));
  const resolve = (id, flagKey, resolution) => commit(`select admin.hist_resolve_flag('${id}', '${flagKey}', '${resolution}', null)`);
  const confirmFor = (got, over = {}) => {
    const t = got.totals;
    const parts = [];
    if (t.orders > 0) parts.push(`${t.orders} ORDERS`);
    if (t.refunds > 0) parts.push(`${t.refunds} REFUNDS`);
    return {
      phrase: over.phrase ?? `IMPORT ${parts.join(" AND ")}`,
      attest: { date_is_completion_date: true, revenue_is_final_payable: true, orders_fully_paid: true, costs_complete: true, refunds_returned: true, ...(over.attest ?? {}) },
      expected: { orders: t.orders, revenue_minor: t.revenue_minor, cost_minor: t.cost_minor, points: t.points, refunds: t.refunds, refund_minor: t.refund_minor, ...(over.expected ?? {}) },
    };
  };
  const commitCall = (id, confirmation, dry = false) => `select admin.hist_commit_batch('${id}', $c$${JSON.stringify(confirmation)}$c$::jsonb, ${dry})`;
  const doCommit = (id, got, over) => J(commit(commitCall(id, confirmFor(got, over))));
  const rowOf = (got, n) => got.rows.find((r) => r.row_number === n);
  const flagsOf = (got, kind) => got.flags.filter((f) => f.kind === kind);
  const refundsOf = (batch) => JSON.parse(scalar(`select coalesce(json_agg(row_to_json(r) order by r.created_at, r.refund_ref), '[]') from public.order_refunds r join private.refund_import_provenance p on p.refund_id = r.id where p.batch_id = '${batch}'`));
  const report = (year, month) => J(commit(`select admin.financial_report_net(${year}, ${month})`));
  const counts = () => JSON.parse(scalar(`select json_build_object('orders', (select count(*) from public.orders), 'customers', (select count(*) from public.customers), 'payments', (select count(*) from public.payments), 'loyalty', (select count(*) from public.loyalty_ledger), 'refunds', (select count(*) from public.order_refunds))::text`));

  before(() => {
    db = startDatabase({ schedule: "confirmed" });
    seedIdempotencyFixtures(db);
    h = makeHelpers(db);
  });
  after(() => db?.stop());

  // =================================================================================================================
  describe("A. staging and the review", () => {
    it("a refund row with a BLANK revenue is staged; staging changes nothing (no order, customer, payment, point or refund)", () => {
      const a = person();
      const before = counts();
      const batch = stage(csvOf([["P", a.name, a.phone, "2025-03-10", "3390", "2900"], ["R", a.name, a.phone, "2025-03-20", "220"]]));
      assert.deepEqual(counts(), before);
      const got = get(batch.batch_id);
      const r = rowOf(got, 3);
      assert.equal(r.kind, "refund");
      assert.equal(r.refund_minor, 22000);
      assert.equal(r.refund_source, "refund_column");
      assert.equal(r.revenue_minor, null);
      assert.equal(got.totals.orders, 1);
      assert.equal(got.totals.refunds, 1);
    });

    it("a NORMAL sale with a missing revenue is still refused by the database", () => {
      const a = person();
      const body = JSON.stringify({ options: {}, rows: [{ row_number: 2, kind: "purchase", customer_name: a.name, name_key: a.name.toLowerCase().replaceAll(" ", ""), phone: a.phone, phone_key: a.phone.slice(1), happened_on: "2025-03-10", revenue_minor: null, cost_minor: null, profit_minor: null, issues: [], attachments: [] }] });
      const r = failing(`select admin.hist_stage_batch($j$${body}$j$::jsonb)`);
      assert.equal(r.ok, false);
      assert.match(r.err, /a purchase needs a name, a date and a revenue above zero/);
    });

    it("a refund row with a sales revenue, a cost, a profit or no amount is refused; a non-refund row cannot carry a refund amount", () => {
      const a = person();
      const base = { row_number: 2, kind: "refund", customer_name: a.name, name_key: a.name.toLowerCase().replaceAll(" ", ""), phone: a.phone, phone_key: a.phone.slice(1), happened_on: "2025-03-10", revenue_minor: null, cost_minor: null, profit_minor: null, refund_minor: 22000, refund_source: "refund_column", issues: [], attachments: [] };
      const stageOne = (over) => failing(`select admin.hist_stage_batch($j$${JSON.stringify({ options: {}, rows: [{ ...base, ...over }] })}$j$::jsonb)`);
      assert.match(stageOne({ revenue_minor: 100 }).err, /carries no sales revenue/);
      assert.match(stageOne({ cost_minor: 100 }).err, /carries no sales revenue/);
      assert.match(stageOne({ refund_minor: null }).err, /refund amount above zero/);
      assert.match(stageOne({ refund_minor: 0 }).err, /refund amount above zero/);
      assert.match(stageOne({ refund_source: "guess" }).err, /which column the refund amount was read from/);
      assert.match(stageOne({ kind: "purchase", revenue_minor: 100 }).err, /only a refund row has a refund amount/);
    });

    it("the same content is one batch; a re-upload of a committed refund file is recognised", () => {
      const a = person();
      const text = csvOf([["P", a.name, a.phone, "2025-04-10", "1000", "700"], ["R", a.name, a.phone, "2025-04-12", "100", ""]]);
      const one = stage(text);
      const two = stage(text);
      assert.equal(two.batch_id, one.batch_id);
      assert.equal(two.reused, true);
    });

    it("the preview shows gross sales, refunds, net revenue and the profit after refunds; a refund on a sale with a cost lowers profit, the cost is untouched", () => {
      const a = person();
      const batch = stage(csvOf([["P", a.name, a.phone, "2025-05-10", "3390", "2900"], ["R", a.name, a.phone, "2025-05-20", "220"]]));
      link(batch.batch_id, rowOf(get(batch.batch_id), 3).id, "row", 2);
      const t = get(batch.batch_id).totals;
      assert.equal(t.gross_revenue_minor, 339000);
      assert.equal(t.refund_minor, 22000);
      assert.equal(t.net_revenue_minor, 317000);
      assert.equal(t.cost_minor, 290000);
      assert.equal(t.profit_minor, 49000);
      assert.equal(t.profit_after_refunds_minor, 27000);
      assert.equal(t.refunds_partial, 1);
      assert.equal(t.refunds_full, 0);
      assert.equal(t.refunds_unallocated, 0);
    });
  });

  // =================================================================================================================
  describe("B. where a refund belongs: never guessed, always the owner's choice", () => {
    it("nothing links a refund by itself: not the name, not the phone, not the amount; with no choice it is UNALLOCATED", () => {
      const a = person();
      const batch = stage(csvOf([["P", a.name, a.phone, "2025-06-10", "1000", "700"], ["R", a.name, a.phone, "2025-06-20", "200"]]));
      const got = get(batch.batch_id);
      const r = rowOf(got, 3);
      assert.equal(r.refund_target, "none");
      assert.equal(r.refund_link_row, null);
      assert.equal(r.refund_link_order, null);
      const flag = flagsOf(got, "refund_link")[0];
      assert.equal(flag.severity, "warning", "one possible sale: a suggestion, not a link");
      assert.match(flag.message, /NOT linked/);
      assert.equal(got.refund_candidates.length, 1);
      assert.equal(got.refund_candidates[0].row_number, 2);
      assert.equal(got.totals.refunds_unallocated, 1);
    });

    it("a refund whose name matches nobody's phone has no candidates at all (a name alone is never a candidate)", () => {
      const a = person();
      const b = person();
      const batch = stage(csvOf([["P", a.name, a.phone, "2025-06-10", "1000", "700"], ["R", a.name, b.phone, "2025-06-20", "200"]]));
      const got = get(batch.batch_id);
      assert.equal(got.refund_candidates.length, 0);
      assert.equal(rowOf(got, 3).refund_target, "none");
      assert.match(flagsOf(got, "refund_link")[0].message, /No original sale was found/);
    });

    it("several possible sales and no decision BLOCK the import until the owner chooses one or leaves it unallocated", () => {
      const a = person();
      const batch = stage(csvOf([["P", a.name, a.phone, "2025-06-10", "1000", "700"], ["P", a.name, a.phone, "2025-06-15", "2000", "1500"], ["R", a.name, a.phone, "2025-06-20", "200"]]));
      let got = get(batch.batch_id);
      assert.equal(got.refund_candidates.length, 2);
      const flag = flagsOf(got, "refund_link")[0];
      assert.equal(flag.severity, "error");
      assert.equal(flag.resolved, false);
      assert.ok(got.blocking >= 1);
      assert.match(failing(commitCall(batch.batch_id, confirmFor(got))).err, /still need your decision/);
      resolve(batch.batch_id, flag.flag_key, "leave_unallocated");
      got = get(batch.batch_id);
      assert.equal(got.blocking, 0);
      assert.equal(got.totals.refunds_unallocated, 1);
      // choosing a sale instead
      link(batch.batch_id, rowOf(got, 4).id, "row", 3);
      got = get(batch.batch_id);
      assert.equal(rowOf(got, 4).refund_target, "row");
      assert.equal(got.totals.refunds_unallocated, 0);
    });

    it("an unambiguous order reference in the file links the refund to that order, once, unless the owner chooses otherwise", () => {
      const id = lines(commit(`select admin.create_order('${ID.custA}', '${JSON.stringify(ONE(100000))}'::jsonb);`)).pop().trim();
      commit(`select admin.transition_order('${id}', 'awaiting_deposit');`);
      commit(`select admin.record_payment('${id}', 'balance', 100000, 'cash');`);
      for (const to of ["deposit_received", "sourcing", "building", "quality_check", "ready_for_delivery", "delivered"]) commit(`select admin.transition_order('${id}', '${to}');`);
      const ref = scalar(`select order_ref from public.orders where id = '${id}'`);
      const a = person();
      const t = qatarToday();
      const todayIso = `${t.y}-${String(t.m).padStart(2, "0")}-${String(t.d).padStart(2, "0")}`;
      const batch = stage(csvOf([["R", a.name, a.phone, todayIso, "250", ref]]));
      let got = get(batch.batch_id);
      assert.equal(rowOf(got, 2).refund_link_order, id);
      assert.equal(rowOf(got, 2).refund_target, "order");
      assert.equal(rowOf(got, 2).refund_target_ref, ref);
      assert.equal(got.blocking, 0);
      // the owner overrides: unallocated, and it stays so
      link(batch.batch_id, rowOf(got, 2).id, "unallocated");
      got = get(batch.batch_id);
      assert.equal(rowOf(got, 2).refund_target, "none");
      assert.equal(rowOf(got, 2).refund_link_order, null);
    });

    it("a refund dated before its sale, or larger than it, or on a sale that will not be imported, is an error with the reason; two refunds are summed", () => {
      const a = person();
      const batch = stage(csvOf([["P", a.name, a.phone, "2025-07-10", "1000", "700"], ["R", a.name, a.phone, "2025-07-05", "100"], ["R", a.name, a.phone, "2025-07-12", "600"], ["R", a.name, a.phone, "2025-07-13", "500"]]));
      let got = get(batch.batch_id);
      for (const n of [3, 4, 5]) link(batch.batch_id, rowOf(got, n).id, "row", 2);
      got = get(batch.batch_id);
      assert.match(rowOf(got, 3).refund_problem, /before the sale/);
      assert.equal(rowOf(got, 4).refund_problem, null);
      assert.equal(rowOf(got, 4).refund_scope, "partial");
      assert.match(rowOf(got, 5).refund_problem, /more than can still be refunded/);
      assert.ok(got.blocking >= 2);
      // skipping the sale blocks every refund tied to it
      commit(`select admin.hist_set_row_decision('${batch.batch_id}', '${rowOf(got, 2).id}', 'skip', 'test')`);
      got = get(batch.batch_id);
      assert.match(rowOf(got, 4).refund_problem, /will not be imported/);
    });

    it("a refund of the whole sale is a FULL refund; two partial ones that add up to it make the last one full", () => {
      const a = person();
      const batch = stage(csvOf([["P", a.name, a.phone, "2025-07-10", "1000", ""], ["R", a.name, a.phone, "2025-07-12", "400"], ["R", a.name, a.phone, "2025-07-13", "600"]]));
      let got = get(batch.batch_id);
      for (const n of [3, 4]) link(batch.batch_id, rowOf(got, n).id, "row", 2);
      got = get(batch.batch_id);
      assert.equal(rowOf(got, 3).refund_scope, "partial");
      assert.equal(rowOf(got, 4).refund_scope, "full");
      assert.equal(got.totals.refunds_full, 1);
      assert.equal(got.totals.refunds_partial, 1);
    });

    it("an ambiguous refund row is invalid and blocks until the owner corrects it into a refund (or skips it)", () => {
      const a = person();
      const text = `Customer,Phone Number,Date,Revenue,Cost,Profit,Month,Receipt,Type\n${a.name},${a.phone},2025-08-10,,220,,,,Refund\n`;
      const batch = stage(text);
      let got = get(batch.batch_id);
      assert.equal(rowOf(got, 2).kind, "invalid");
      assert.equal(flagsOf(got, "row_invalid").length, 1);
      assert.ok(got.blocking >= 1);
      const fixed = lib.pl.correctedRefundRow(2, { customer: a.name, phone: a.phone, date: "2025-08-10", refund: "220", reference: "" }, { today: qatarToday(), ratePerPointMinor: 1000 });
      assert.equal(fixed.ok, true);
      commit(`select admin.hist_update_row('${batch.batch_id}', '${rowOf(got, 2).id}', $r$${JSON.stringify(fixed.row)}$r$::jsonb)`);
      got = get(batch.batch_id);
      assert.equal(rowOf(got, 2).kind, "refund");
      assert.equal(rowOf(got, 2).refund_source, "owner");
      assert.equal(rowOf(got, 2).corrected, true);
      assert.equal(got.totals.refund_minor, 22000);
      // the owner may also choose the amount column when the file is staged
      const again = stage(text, { refundMapping: { amountFrom: "cost" } });
      assert.equal(rowOf(get(again.batch_id), 2).kind, "refund");
    });
  });

  // =================================================================================================================
  describe("C. the commit", () => {
    it("a sale and a partial refund of QAR 220 on QAR 3,390: the order, ONE confirmed refund tied to it, no payment, no change to the points awarded; net 3,170", () => {
      const a = person();
      const batch = stage(csvOf([["P", a.name, a.phone, "2025-09-10", "3390", "2900"], ["R", a.name, a.phone, "2025-09-20", "220"]]));
      let got = get(batch.batch_id);
      link(batch.batch_id, rowOf(got, 3).id, "row", 2);
      got = get(batch.batch_id);
      const res = doCommit(batch.batch_id, got);
      assert.equal(res.orders, 1);
      assert.equal(res.refunds, 1);
      assert.equal(res.refund_minor, 22000);
      assert.equal(res.net_revenue_minor, 317000);
      assert.equal(res.profit_after_refunds_minor, 27000);
      const [rf] = refundsOf(batch.batch_id);
      assert.equal(rf.status, "confirmed");
      assert.equal(rf.source, "historical_import");
      assert.equal(rf.allocation, "order");
      assert.equal(rf.scope, "partial");
      assert.equal(rf.amount_minor, 22000);
      assert.equal(rf.refund_date, "2025-09-20");
      assert.equal(rf.revenue_effect, true);
      const order = JSON.parse(scalar(`select row_to_json(o)::text from public.orders o where id = '${rf.order_id}'`));
      assert.equal(order.total_minor, 339000);
      assert.equal(order.origin, "historical_import");
      assert.equal(Number(scalar(`select count(*) from public.payments where order_id = '${rf.order_id}'`)), 0, "no payment is fabricated");
      assert.equal(Number(scalar(`select points from public.loyalty_ledger where order_id = '${rf.order_id}' and entry_type = 'award'`)), 339);
      assert.equal(Number(scalar(`select count(*) from public.loyalty_ledger where order_id = '${rf.order_id}' and entry_type <> 'award'`)), 0, "no points moved");
      assert.equal(scalar(`select status from private.refund_loyalty where refund_id = '${rf.id}'`), "pending_review");
      assert.equal(Number(scalar(`select count(*) from private.refund_import_provenance where refund_id = '${rf.id}' and source_row_number = 3`)), 1);
      const rep = report(2025, 9).period;
      assert.equal(rep.refunds_minor, 22000);
      assert.equal(rep.sales_revenue_minor - rep.refunds_minor, rep.net_revenue_after_refunds_minor);
      // the order now reads as partially refunded
      assert.equal(J(commit(`select admin.get_order_refunds('${rf.order_id}')`)).eligibility.refund_status, "partially_refunded");
    });

    it("the phrase, the owner's statement and the figures are all required, and a dry run changes nothing", () => {
      const a = person();
      const batch = stage(csvOf([["P", a.name, a.phone, "2025-10-10", "500", "300"], ["R", a.name, a.phone, "2025-10-12", "100"]]));
      let got = get(batch.batch_id);
      link(batch.batch_id, rowOf(got, 3).id, "row", 2);
      got = get(batch.batch_id);
      assert.match(failing(commitCall(batch.batch_id, confirmFor(got, { phrase: "IMPORT 1 ORDERS" }))).err, /type the confirmation exactly: IMPORT 1 ORDERS AND 1 REFUNDS/);
      assert.match(failing(commitCall(batch.batch_id, confirmFor(got, { attest: { refunds_returned: false } }))).err, /really returned to the customers/);
      assert.match(failing(commitCall(batch.batch_id, confirmFor(got, { expected: { refund_minor: 99 } }))).err, /no longer what you reviewed/);
      const before = counts();
      const dry = J(commit(commitCall(batch.batch_id, confirmFor(got), true)));
      assert.equal(dry.dry_run, true);
      assert.equal(dry.refunds, 1);
      assert.deepEqual(counts(), before, "a dry run leaves no trace");
      assert.equal(get(batch.batch_id).batch.status, "staged");
      doCommit(batch.batch_id, got);
      assert.equal(Number(scalar(`select count(*) from public.order_refunds r join private.refund_import_provenance p on p.refund_id = r.id where p.batch_id = '${batch.batch_id}'`)), 1);
    });

    it("committing twice (a double click) records once and answers the same", () => {
      const a = person();
      const batch = stage(csvOf([["P", a.name, a.phone, "2025-10-10", "500", ""], ["R", a.name, a.phone, "2025-10-12", "100"]]));
      let got = get(batch.batch_id);
      link(batch.batch_id, rowOf(got, 3).id, "row", 2);
      got = get(batch.batch_id);
      const first = doCommit(batch.batch_id, got);
      const second = J(commit(commitCall(batch.batch_id, confirmFor(got))));
      assert.equal(second.replayed, true);
      assert.equal(second.refunds, first.refunds);
      assert.equal(Number(scalar(`select count(*) from public.order_refunds r join private.refund_import_provenance p on p.refund_id = r.id where p.batch_id = '${batch.batch_id}'`)), 1);
    });

    it("an UNALLOCATED refund is recorded as a confirmed refund with no order and no customer; it appears in the reports and moves no points or payments", () => {
      const a = person();
      const before = counts();
      const batch = stage(csvOf([["R", a.name, a.phone, "2025-11-05", "350"]]));
      const got = get(batch.batch_id);
      assert.equal(got.totals.orders, 0);
      assert.equal(got.totals.refunds_unallocated, 1);
      assert.match(failing(commitCall(batch.batch_id, confirmFor(got, { phrase: "IMPORT 1 ORDERS" }))).err, /IMPORT 1 REFUNDS/);
      const res = doCommit(batch.batch_id, got);
      assert.equal(res.orders, 0);
      assert.equal(res.refunds_unallocated, 1);
      const [rf] = refundsOf(batch.batch_id);
      assert.equal(rf.allocation, "unallocated");
      assert.equal(rf.order_id, null);
      assert.equal(rf.customer_id, null);
      assert.equal(rf.status, "confirmed");
      const after = counts();
      assert.equal(after.refunds, before.refunds + 1);
      for (const k of ["orders", "customers", "payments", "loyalty"]) assert.equal(after[k], before[k], `${k} unchanged`);
      const rep = report(2025, 11).period;
      assert.ok(rep.refunds_minor >= 35000);
      assert.ok(rep.refunds_unallocated_minor >= 35000);
      assert.ok(rep.refunds_in_profit_minor >= 35000, "an unallocated refund always counts against profit: nothing shows which order's cost it reverses (the owner may state and verify a recovery)");
      assert.equal(scalar(`select status from private.refund_loyalty where refund_id = '${rf.id}'`), "not_applicable");
    });

    it("an unallocated refund can be tied to its order later: the same refund, counted once; its points wait for the owner", () => {
      const a = person();
      const sale = stage(csvOf([["P", a.name, a.phone, "2025-02-10", "1000", "600"]]));
      doCommit(sale.batch_id, get(sale.batch_id));
      const orderId = scalar(`select order_id from private.historical_orders where batch_id = '${sale.batch_id}'`);
      const ref = stage(csvOf([["R", a.name, a.phone, "2025-02-20", "150"]]));
      doCommit(ref.batch_id, get(ref.batch_id));
      const [rf] = refundsOf(ref.batch_id);
      const before = report(2025, 2).period;
      commit(`select admin.allocate_historical_refund('${rf.id}', '${orderId}', 'the customer confirmed it by message')`);
      const row = JSON.parse(scalar(`select row_to_json(r)::text from public.order_refunds r where id = '${rf.id}'`));
      assert.equal(row.allocation, "order");
      assert.equal(row.order_id, orderId);
      assert.equal(row.scope, "partial");
      const after = report(2025, 2).period;
      assert.equal(after.refunds_minor, before.refunds_minor, "tying it to an order does not count it again");
      assert.equal(after.refunds_unallocated_minor, before.refunds_unallocated_minor - 15000);
      assert.equal(scalar(`select status from private.refund_loyalty where refund_id = '${rf.id}'`), "pending_review");
      assert.match(failing(`select admin.allocate_historical_refund('${rf.id}', '${orderId}', 'again please')`).err, /only a confirmed, unallocated/);
      assert.equal(Number(scalar(`select count(*) from public.order_refunds where order_id = '${orderId}'`)), 1);
    });

    it("the same refund is never imported twice: a re-upload with another row beside it skips the refund already recorded", () => {
      const a = person();
      const b = person();
      const first = stage(csvOf([["R", a.name, a.phone, "2025-04-05", "99"]]));
      doCommit(first.batch_id, get(first.batch_id));
      const second = stage(csvOf([["R", a.name, a.phone, "2025-04-05", "99"], ["R", b.name, b.phone, "2025-04-06", "77"]]));
      const got = get(second.batch_id);
      assert.equal(rowOf(got, 2).decision, "skip");
      assert.match(rowOf(got, 2).skip_reason, /already imported/);
      assert.equal(got.totals.refunds, 1);
      assert.equal(got.totals.refund_minor, 7700);
      assert.equal(got.totals.skipped_already_imported, 1);
      doCommit(second.batch_id, got);
      assert.equal(Number(scalar(`select count(*) from private.refund_import_provenance where source_row_number = 3 and batch_id = '${second.batch_id}'`)), 1);
    });

    it("a refund that looks like one already recorded in the system (the same person, amount and a near date) needs the owner's word", () => {
      const a = person();
      const sale = stage(csvOf([["P", a.name, a.phone, "2025-01-10", "1000", ""]]));
      doCommit(sale.batch_id, get(sale.batch_id));
      const orderId = scalar(`select order_id from private.historical_orders where batch_id = '${sale.batch_id}'`);
      commit(`select admin.create_refund('${orderId}', 'partial', null, 12300, 'cash', '2025-01-20'::date, 'recorded in the app', null, null, true, 'leave', 'dup-key-${randomUUID()}', 0)`);
      const batch = stage(csvOf([["R", a.name, a.phone, "2025-01-21", "123"]]));
      let got = get(batch.batch_id);
      const dup = flagsOf(got, "possible_duplicate_refund");
      assert.equal(dup.length, 1);
      assert.equal(dup[0].severity, "error");
      assert.ok(got.blocking >= 1);
      resolve(batch.batch_id, dup[0].flag_key, "import_anyway");
      got = get(batch.batch_id);
      assert.equal(got.blocking, 0);
    });

    it("a refund row can be skipped; discarding a staged batch with refund rows leaves nothing", () => {
      const a = person();
      const batch = stage(csvOf([["P", a.name, a.phone, "2025-03-03", "300", ""], ["R", a.name, a.phone, "2025-03-04", "30"]]));
      const got = get(batch.batch_id);
      commit(`select admin.hist_set_row_decision('${batch.batch_id}', '${rowOf(got, 3).id}', 'skip', 'not a refund')`);
      assert.equal(get(batch.batch_id).totals.refunds, 0);
      commit(`select admin.hist_discard_batch('${batch.batch_id}', 'test discard')`);
      assert.equal(Number(scalar(`select count(*) from private.historical_import_rows where batch_id = '${batch.batch_id}'`)), 0);
    });

    it("a failure half-way leaves nothing: an over-large refund cannot be committed and nothing is recorded", () => {
      const a = person();
      const batch = stage(csvOf([["P", a.name, a.phone, "2025-03-03", "300", ""], ["R", a.name, a.phone, "2025-03-04", "900"]]));
      let got = get(batch.batch_id);
      link(batch.batch_id, rowOf(got, 3).id, "row", 2);
      got = get(batch.batch_id);
      const before = counts();
      assert.match(failing(commitCall(batch.batch_id, confirmFor(got))).err, /still need your decision/);
      assert.deepEqual(counts(), before);
    });
  });

  // =================================================================================================================
  describe("D. who may do it", () => {
    it("staff, customers and anonymous callers cannot set a refund link", () => {
      const a = person();
      const batch = stage(csvOf([["R", a.name, a.phone, "2025-03-04", "900"]]));
      const rowId = rowOf(get(batch.batch_id), 2).id;
      for (const who of [AS.sam, AS.alice, AS.anon, AS.oliviaAal1]) {
        const r = failing(`select admin.hist_set_refund_link('${batch.batch_id}', '${rowId}', 'unallocated', null, null)`, who);
        assert.equal(r.ok, false);
        assert.match(r.err, /permission|denied/i);
      }
    });
  });
});
