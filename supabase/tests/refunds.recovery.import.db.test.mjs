// PLAT-0011 (cost recovery): the recoverable product cost on the HISTORICAL IMPORT, database layer. Real PostgreSQL, the real migrations, the real staff functions
// (admin.hist_*) and the real importer library run on synthetic CSV text. Every name, phone and amount is SYNTHETIC; no real file is read.
//
// What it proves: the dedicated recovery column is read (and only it); the owner decides every refund row (an amount, 0, or not stated) before anything is
// imported; a refund of QAR 370 on a sale of 3,390 with cost 2,900 previews, commits and reports the SAME adjusted profit (the 490-versus-120 discrepancy is
// gone: it is 120 with nothing recovered and 290 with 170 recovered); a recovery never passes the cost it lands on; an unallocated refund's recovery is
// credited only when the owner verifies it; a refund already imported (with or without a recovery) is never recorded twice.
import assert from "node:assert/strict";
import { register } from "node:module";
import { after, before, describe, it } from "node:test";
import { findPgBin } from "./harness.mjs";
import { AS, startDatabase } from "./fixtures.mjs";
import { lines, makeHelpers, seedIdempotencyFixtures } from "./support/idempotency-helpers.mjs";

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
/** rows: ["P", name, phone, date, revenue, cost] a sale, ["R", name, phone, date, refund, orderRef?, recovery?] a refund (recovery "" = the file does not say). */
const csvOf = (rows) =>
  HEADER +
  rows
    .map((r) => {
      if (r[0] === "P") {
        const [, name, phone, date, revenue, cost = ""] = r;
        return [name, phone, date, revenue, cost, cost === "" ? "" : String(Number(revenue) - Number(cost)), "", "", "", "", "", ""].join(",");
      }
      const [, name, phone, date, refund, ref = "", recovery = ""] = r;
      return [name, phone, date, "", "", "", "", "", refund, ref, "", recovery].join(",");
    })
    .join("\n") +
  "\n";

let unique = 100;
const NAMES = ["Zulu", "Yankee", "Xray", "Whiskey", "Victor", "Uniform", "Tango", "Sierra", "Romeo", "Quebec", "Papa", "Oscar"];
const person = () => ({ name: `Recoverytest ${NAMES[unique % 12]} ${Math.floor(unique / 12)}`, phone: `+974552${String(10000 + unique++ * 17).slice(-5)}` });

suite("the recoverable product cost on the historical import: real PostgreSQL, real migrations, the real importer", () => {
  let db;
  let h = {};
  const last = (out) => lines(out).pop() ?? "";
  const J = (out) => JSON.parse(last(out));
  const commit = (sql, who = AS.olivia) => db.commit(`${who}${/;\s*$/.test(sql) ? sql : `${sql};`}`);
  const scalar = (sql, who = "") => h.scalar(sql, who);
  const failing = (sql, who = AS.olivia) => {
    const r = db.cluster.psql(`\\set VERBOSITY verbose\nbegin;\n${who}${/;\s*$/.test(sql) ? sql : `${sql};`}\ncommit;`);
    return { ok: r.ok, err: r.err ?? "" };
  };
  const stage = (text, extra = {}) => {
    const a = analyze(text, extra);
    assert.equal(a.ok, true, a.message);
    return J(commit(`select admin.hist_stage_batch($j$${JSON.stringify(lib.pl.stagePayload(a, "synthetic"))}$j$::jsonb)`));
  };
  const get = (id) => J(commit(`select admin.hist_get_batch('${id}')`));
  const link = (id, rowId, choice, linkRow = null) => J(commit(`select admin.hist_set_refund_link('${id}', '${rowId}', '${choice}', ${linkRow ?? "null"}, null)`));
  const setRecovery = (id, rowId, choice, amount = null) => J(commit(`select admin.hist_set_refund_recovery('${id}', '${rowId}', '${choice}', ${amount === null ? "null" : amount})`));
  const resolve = (id, flagKey, resolution) => commit(`select admin.hist_resolve_flag('${id}', '${flagKey}', '${resolution}', null)`);
  const rowOf = (got, n) => got.rows.find((r) => r.row_number === n);
  const flagsOf = (got, kind) => got.flags.filter((f) => f.kind === kind);
  const confirmFor = (got, over = {}) => {
    const t = got.totals;
    const parts = [];
    if (t.orders > 0) parts.push(`${t.orders} ORDERS`);
    if (t.refunds > 0) parts.push(`${t.refunds} REFUNDS`);
    return {
      phrase: over.phrase ?? `IMPORT ${parts.join(" AND ")}`,
      attest: { date_is_completion_date: true, revenue_is_final_payable: true, orders_fully_paid: true, costs_complete: true, refunds_returned: true },
      expected: { orders: t.orders, revenue_minor: t.revenue_minor, cost_minor: t.cost_minor, points: t.points, refunds: t.refunds, refund_minor: t.refund_minor, recovered_minor: t.recovered_minor, ...(over.expected ?? {}) },
    };
  };
  const commitCall = (id, confirmation, dry = false) => `select admin.hist_commit_batch('${id}', $c$${JSON.stringify(confirmation)}$c$::jsonb, ${dry})`;
  const report = (year, month) => J(commit(`select admin.financial_report_net(${year}, ${month})`));
  const recoveryRow = (refundId) => JSON.parse(scalar(`select coalesce((select row_to_json(c)::text from private.refund_cost_recoveries c where c.refund_id = '${refundId}'), 'null')`));
  const counts = () => JSON.parse(scalar(`select json_build_object('orders', (select count(*) from public.orders), 'refunds', (select count(*) from public.order_refunds), 'recoveries', (select count(*) from private.refund_cost_recoveries), 'costs', (select count(*) from private.order_costs), 'payments', (select count(*) from public.payments))`));

  before(() => {
    db = startDatabase({ schedule: "confirmed" });
    seedIdempotencyFixtures(db);
    h = makeHelpers(db);
  });
  after(() => db?.stop());

  /** A staged sale of 3,390 (cost 2,900) and one refund row linked to it. */
  const saleAndRefund = (date, refundDate, refund, recovery = "") => {
    const a = person();
    const batch = stage(csvOf([["P", a.name, a.phone, date, "3390", "2900"], ["R", a.name, a.phone, refundDate, refund, "", recovery]]));
    let got = get(batch.batch_id);
    link(batch.batch_id, rowOf(got, 3).id, "row", 2);
    got = get(batch.batch_id);
    return { id: batch.batch_id, got, a };
  };

  // =================================================================================================================
  describe("the owner decides every refund row before anything is imported", () => {
    it("a refund row with no recovery stated blocks the import until the owner says: an amount, 0, or not stated; nothing is assumed from the refund or from the file's cost", () => {
      const { id, got } = saleAndRefund("2025-02-10", "2025-02-20", "220");
      const row = rowOf(got, 3);
      assert.equal(row.refund_recovery_decided, false);
      assert.equal(row.refund_recovery_minor, null);
      const flag = flagsOf(got, "refund_recovery")[0];
      assert.equal(flag.severity, "error");
      assert.equal(flag.resolved, false);
      assert.ok(got.blocking >= 1);
      assert.match(failing(commitCall(id, confirmFor(got))).err, /still need your decision/);
      // "not stated" credits nothing and is a decision
      setRecovery(id, row.id, "not_stated");
      let after = get(id);
      assert.equal(rowOf(after, 3).refund_recovery_decided, true);
      assert.equal(rowOf(after, 3).refund_recovery_minor, null);
      assert.equal(after.blocking, 0);
      assert.equal(after.totals.recovered_minor, 0);
      assert.equal(after.totals.recoveries_not_stated, 1);
      // 0 is a different decision: stated, nothing recovered
      setRecovery(id, row.id, "amount", 0);
      after = get(id);
      assert.equal(rowOf(after, 3).refund_recovery_minor, 0);
      assert.equal(after.totals.recoveries_stated, 1);
      assert.equal(after.totals.recoveries_not_stated, 0);
      // a malformed decision is refused
      assert.match(failing(`select admin.hist_set_refund_recovery('${id}', '${row.id}', 'amount', null)`).err, /enter the recoverable product cost/);
      assert.match(failing(`select admin.hist_set_refund_recovery('${id}', '${row.id}', 'amount', -1)`).err, /enter the recoverable product cost/);
      assert.match(failing(`select admin.hist_set_refund_recovery('${id}', '${row.id}', 'guess', null)`).err, /an amount \(0 when nothing was recovered\) or not stated/);
    });

    it("only the owner (import.manage) can decide it", () => {
      const { id, got } = saleAndRefund("2025-02-11", "2025-02-21", "220");
      const denied = failing(`select admin.hist_set_refund_recovery('${id}', '${rowOf(got, 3).id}', 'amount', 0)`, AS.sam);
      assert.equal(denied.ok, false);
      assert.equal(get(id).rows.find((r) => r.row_number === 3).refund_recovery_decided, false);
    });
  });

  // =================================================================================================================
  describe("the 490-versus-120 discrepancy: one adjusted profit in the preview, the committed result and the monthly reports", () => {
    it("a sale of 3,390 (cost 2,900) and a refund of 370: adjusted profit is 120 with nothing recovered and 290 with 170 recovered, and the commit and the report say the same", () => {
      const { id } = saleAndRefund("2025-11-10", "2025-11-20", "370");
      let got = get(id);
      const row = rowOf(got, 3);
      setRecovery(id, row.id, "amount", 0);
      got = get(id);
      const t0 = got.totals;
      assert.equal(t0.gross_revenue_minor, 339000);
      assert.equal(t0.refund_minor, 37000);
      assert.equal(t0.net_revenue_minor, 302000);
      assert.equal(t0.original_costs_minor, 290000);
      assert.equal(t0.profit_after_refunds_minor, 12000, "gross - refunds - original costs + recovered = 3,390 - 370 - 2,900 + 0 = 120, not 490");
      assert.equal(t0.profit_reduction_minor, 37000);
      setRecovery(id, row.id, "amount", 17000);
      got = get(id);
      const t = got.totals;
      assert.deepEqual([t.recovered_minor, t.adjusted_direct_costs_minor, t.profit_after_refunds_minor, t.profit_reduction_minor], [17000, 273000, 29000, 20000]);
      // a stale figure is refused: the owner reviewed 170, not another amount
      assert.match(failing(commitCall(id, confirmFor(got, { expected: { recovered_minor: 0 } }))).err, /no longer what you reviewed/);
      const res = J(commit(commitCall(id, confirmFor(got))));
      assert.deepEqual([res.recovered_minor, res.adjusted_direct_costs_minor, res.profit_after_refunds_minor, res.profit_reduction_minor], [17000, 273000, 29000, 20000], "the committed result is the preview");
      const p = report(2025, 11).period;
      assert.equal(p.profit_after_refunds_minor, 29000, "and the month's report says the same");
      assert.equal(p.recovered_costs_minor, 17000);
      assert.equal(p.adjusted_direct_costs_minor, 273000);
      assert.equal(p.refunds_minor, 37000);
    });

    it("an order with no recorded cost: the refund does not move profit and no recovery above 0 can be entered", () => {
      const a = person();
      const batch = stage(csvOf([["P", a.name, a.phone, "2025-12-02", "1000", ""], ["R", a.name, a.phone, "2025-12-03", "100", "", "50"]]));
      let got = get(batch.batch_id);
      link(batch.batch_id, rowOf(got, 3).id, "row", 2);
      got = get(batch.batch_id);
      assert.match(rowOf(got, 3).refund_recovery_problem, /no recorded cost, so there is no cost to recover/);
      assert.ok(got.blocking >= 1);
      setRecovery(batch.batch_id, rowOf(got, 3).id, "amount", 0);
      got = get(batch.batch_id);
      assert.equal(got.blocking, 0);
      assert.equal(got.totals.profit_after_refunds_minor, 0, "no recorded cost, so no profit and no change to it");
    });
  });

  // =================================================================================================================
  describe("the file's own recovery column", () => {
    it("a value in the dedicated column is the starting point (0 included); a blank cell is not a statement; the identity of the row is computed the same in the importer and the database", () => {
      const a = person();
      const text = csvOf([
        ["P", a.name, a.phone, "2025-04-01", "3390", "2900"],
        ["R", a.name, a.phone, "2025-04-05", "100", "", "170"],
        ["R", a.name, a.phone, "2025-04-06", "110", "", "0"],
        ["R", a.name, a.phone, "2025-04-07", "120", "", ""],
      ]);
      const analysis = analyze(text);
      assert.equal(analysis.ok, true);
      assert.deepEqual(analysis.rows.map((r) => r.recoveryMinor), [null, 17000, 0, null]);
      const batch = stage(text);
      const got = get(batch.batch_id);
      const dbRows = [3, 4, 5].map((n) => rowOf(got, n));
      assert.deepEqual(dbRows.map((r) => [r.refund_recovery_file_minor, r.refund_recovery_decided]), [[17000, true], [0, true], [null, false]]);
      for (const n of [3, 4, 5]) {
        const fp = scalar(`select fingerprint from private.historical_import_rows where batch_id = '${batch.batch_id}' and row_number = ${n}`);
        assert.equal(fp, analysis.rows[n - 2].fingerprint, `row ${n}: the importer and the database compute the same identity`);
      }
      assert.ok(analysis.rows[1].fingerprint !== analysis.rows[3].fingerprint);
    });

    it("the ordinary Cost column of a refund row is never read as a recovery", () => {
      const a = person();
      const text = `Customer,Phone Number,Date,Revenue,Cost,Profit,Month,Receipt,Refund\n${a.name},${a.phone},2025-04-10,,170,,,,220\n`;
      const analysis = analyze(text);
      assert.equal(analysis.ok, true);
      assert.equal(analysis.rows[0].kind, "refund");
      assert.equal(analysis.rows[0].recoveryMinor, null);
      assert.ok(analysis.rows[0].issues.some((i) => i.code === "refund_cost_ignored"));
    });
  });

  // =================================================================================================================
  describe("a recovery never passes the cost it lands on", () => {
    it("one row above the recorded cost is refused at the review with the figures; two rows on one sale are added together", () => {
      const a = person();
      const batch = stage(csvOf([
        ["P", a.name, a.phone, "2025-05-01", "1000", "700"],
        ["R", a.name, a.phone, "2025-05-05", "300", "", "800"],
        ["R", a.name, a.phone, "2025-05-06", "300", "", "400"],
        ["R", a.name, a.phone, "2025-05-07", "300", "", "400"],
      ]));
      let got = get(batch.batch_id);
      for (const n of [3, 4, 5]) link(batch.batch_id, rowOf(got, n).id, "row", 2);
      got = get(batch.batch_id);
      assert.match(rowOf(got, 3).refund_recovery_problem, /more than the cost still recoverable/, "800 is more than the 700 recorded");
      assert.ok(got.blocking >= 1);
      assert.match(failing(commitCall(batch.batch_id, confirmFor(got))).err, /still need your decision/);
      // the owner corrects the first row; the rows after it are judged again, with what the earlier rows of the file take
      setRecovery(batch.batch_id, rowOf(got, 3).id, "amount", 0);
      got = get(batch.batch_id);
      assert.equal(rowOf(got, 3).refund_recovery_problem, null);
      assert.equal(rowOf(got, 4).refund_recovery_problem, null, "400 of the 700");
      assert.match(rowOf(got, 5).refund_recovery_problem, /more than the cost still recoverable/, "400 + 400 passes the 700 recorded: 300 is left");
      setRecovery(batch.batch_id, rowOf(got, 5).id, "amount", 30000);
      got = get(batch.batch_id);
      assert.equal(got.blocking, 0);
      assert.equal(got.totals.recovered_minor, 70000, "0 + 400 + 300 = exactly the recorded cost");
    });
  });

  // =================================================================================================================
  describe("the commit", () => {
    it("stores each recovery as its own record next to the refund (the file's value or the owner's), leaves the order and its cost untouched, and a dry run changes nothing", () => {
      const a = person();
      const batch = stage(csvOf([
        ["P", a.name, a.phone, "2025-06-01", "3390", "2900"],
        ["R", a.name, a.phone, "2025-06-05", "100", "", "170"],
        ["R", a.name, a.phone, "2025-06-06", "110", "", ""],
      ]));
      let got = get(batch.batch_id);
      for (const n of [3, 4]) link(batch.batch_id, rowOf(got, n).id, "row", 2);
      setRecovery(batch.batch_id, rowOf(got, 4).id, "amount", 0);
      got = get(batch.batch_id);
      const before = counts();
      const dry = J(commit(commitCall(batch.batch_id, confirmFor(got), true)));
      assert.equal(dry.dry_run, true);
      assert.deepEqual(counts(), before, "a dry run writes nothing");
      const res = J(commit(commitCall(batch.batch_id, confirmFor(got))));
      assert.equal(res.refunds, 2);
      assert.equal(res.recovered_minor, 17000);
      const refunds = JSON.parse(scalar(`select json_agg(json_build_object('id', r.id, 'order', r.order_id, 'amount', r.amount_minor) order by r.amount_minor) from public.order_refunds r join private.refund_import_provenance p on p.refund_id = r.id where p.batch_id = '${batch.batch_id}'`));
      const [r100, r110] = refunds;
      assert.deepEqual([recoveryRow(r100.id).amount_minor, recoveryRow(r100.id).basis, recoveryRow(r100.id).verified], [17000, "imported_file", false]);
      assert.deepEqual([recoveryRow(r110.id).amount_minor, recoveryRow(r110.id).basis], [0, "import_review"], "the owner's own 0 on a row the file did not state");
      assert.equal(recoveryRow(r100.id).order_id, r100.order);
      assert.equal(scalar(`select count(*) || ':' || sum(amount_minor) from private.order_costs where order_id = '${r100.order}'`), "1:290000", "the order's cost is untouched");
      assert.equal(Number(scalar(`select count(*) from private.order_refund_events where refund_id = '${r100.id}' and event = 'cost_recovery'`)), 1);
      // the committed batch is replayed, not repeated
      assert.equal(J(commit(commitCall(batch.batch_id, confirmFor(got)))).replayed, true);
      assert.equal(Number(scalar(`select count(*) from private.refund_cost_recoveries where refund_id in ('${r100.id}', '${r110.id}')`)), 2);
    });
  });

  // =================================================================================================================
  describe("a refund that belongs to no order", () => {
    it("its recovery above 0 is credited only after the owner verifies it, and a changed amount needs verifying again; 0 and not stated need nothing", () => {
      const a = person();
      const batch = stage(csvOf([["R", a.name, a.phone, "2025-07-05", "300", "", "170"], ["R", a.name, a.phone, "2025-07-06", "200", "", "0"]]));
      let got = get(batch.batch_id);
      const flag = flagsOf(got, "unallocated_recovery")[0];
      assert.ok(flag, "an unallocated recovery above 0 needs the owner's word");
      assert.equal(flag.severity, "error");
      assert.equal(flagsOf(got, "unallocated_recovery").length, 1, "the 0 needs nothing");
      assert.equal(got.totals.recovered_minor, 0, "not credited until verified");
      assert.match(failing(commitCall(batch.batch_id, confirmFor(got))).err, /still need your decision/);
      resolve(batch.batch_id, flag.flag_key, "verify_unallocated_recovery");
      got = get(batch.batch_id);
      assert.equal(got.blocking, 0);
      assert.equal(got.totals.recovered_minor, 17000);
      // a different amount is a different statement: it must be verified again
      setRecovery(batch.batch_id, rowOf(got, 2).id, "amount", 18000);
      got = get(batch.batch_id);
      assert.ok(got.blocking >= 1);
      assert.equal(got.totals.recovered_minor, 0);
      resolve(batch.batch_id, flagsOf(got, "unallocated_recovery")[0].flag_key, "verify_unallocated_recovery");
      got = get(batch.batch_id);
      const res = J(commit(commitCall(batch.batch_id, confirmFor(got))));
      assert.equal(res.recovered_minor, 18000);
      const stored = JSON.parse(scalar(`select json_agg(json_build_object('amount', c.amount_minor, 'verified', c.verified, 'order', c.order_id) order by c.amount_minor desc) from private.refund_cost_recoveries c join private.refund_import_provenance p on p.refund_id = c.refund_id where p.batch_id = '${batch.batch_id}'`));
      assert.deepEqual(stored, [{ amount: 18000, verified: true, order: null }, { amount: 0, verified: false, order: null }]);
      const p = report(2025, 7).period;
      assert.equal(p.recovered_costs_minor, 18000, "an unallocated refund always reduces profit and its verified recovery is credited in the same month");
      assert.equal(p.refunds_in_profit_minor, 50000);
    });
  });

  // =================================================================================================================
  describe("duplicates", () => {
    it("a refund imported with a recovery is never recorded a second time: the same file is the same batch, another file holding it skips the row, and the same refund without a recovery is flagged for the owner", () => {
      const { id, a } = saleAndRefund("2025-08-01", "2025-08-05", "220", "170");
      let got = get(id);
      J(commit(commitCall(id, confirmFor(got))));
      const refundsBefore = Number(scalar("select count(*) from public.order_refunds"));
      // 1. the very same content is the same (committed) batch
      const sameText = csvOf([["P", a.name, a.phone, "2025-08-01", "3390", "2900"], ["R", a.name, a.phone, "2025-08-05", "220", "", "170"]]);
      const again = stage(sameText);
      assert.equal(again.reused, true);
      assert.equal(again.batch_id, id);
      // 2. a different file that holds the same refund row: that row is skipped as already imported
      const b = person();
      const other = stage(csvOf([["R", a.name, a.phone, "2025-08-05", "220", "", "170"], ["P", b.name, b.phone, "2025-08-09", "500", "300"]]));
      got = get(other.batch_id);
      const dup = got.rows.find((r) => r.kind === "refund");
      assert.equal(dup.status, "skipped");
      assert.match(dup.skip_reason, /already imported/);
      // 3. the same refund, this time with no recovery in the file: the SAME identity, so it is skipped as already imported (the recovery never decides identity)
      const noRecovery = stage(csvOf([["R", a.name, a.phone, "2025-08-05", "220", "", ""]]));
      got = get(noRecovery.batch_id);
      const same = got.rows.find((r) => r.kind === "refund");
      assert.equal(same.status, "skipped");
      assert.match(same.skip_reason, /already imported/);
      assert.equal(Number(scalar("select count(*) from public.order_refunds")), refundsBefore, "nothing was recorded twice");
    });

    it("adding or changing a recovery on a refund that was already imported creates no second refund; the owner is told, and separate identical refunds stay separate", () => {
      const { id, a, got: first } = saleAndRefund("2025-09-01", "2025-09-05", "220", "");
      setRecovery(id, rowOf(first, 3).id, "not_stated");
      J(commit(commitCall(id, confirmFor(get(id)))));
      const before = Number(scalar("select count(*) from public.order_refunds"));
      // the same refund, now with a recovery the first file did not state
      const later = stage(csvOf([["R", a.name, a.phone, "2025-09-05", "220", "", "170"]]));
      let got = get(later.batch_id);
      const row = got.rows.find((r) => r.kind === "refund");
      assert.equal(row.status, "skipped");
      assert.match(row.skip_reason, /already imported/);
      const warn = got.flags.find((f) => f.kind === "already_imported" && f.severity === "warning" && /recorded recovery is not stated/.test(f.message));
      assert.ok(warn, "a differing recovery is reported, never applied silently");
      assert.match(warn.message, /170\.00/);
      assert.equal(got.blocking, 0);
      const noRef = got.flags.find((f) => f.kind === "already_imported" && /no reference/.test(f.message));
      assert.ok(noRef, "a match that rests on customer, date and amount alone is flagged as ambiguous");
      assert.equal(Number(scalar("select count(*) from public.order_refunds")), before);
      // two identical refund lines in ONE file are two refunds, never merged
      const c = person();
      const two = stage(csvOf([["P", c.name, c.phone, "2025-09-10", "3000", "2000"], ["R", c.name, c.phone, "2025-09-12", "100", "", "0"], ["R", c.name, c.phone, "2025-09-12", "100", "", "0"]]));
      got = get(two.batch_id);
      assert.equal(got.rows.filter((r) => r.kind === "refund" && r.status !== "skipped").length, 2);
    });
  });
});
