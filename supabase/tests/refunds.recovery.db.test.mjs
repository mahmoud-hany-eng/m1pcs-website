// PLAT-0011 (cost recovery): the recoverable product cost of a refund, driven through the website's OWN gateway, typed API and work functions
// (src/lib/staff/gateway.ts, api.ts, refund-work.ts) over a REAL connection to a disposable PostgreSQL server. No mocks of the driver or of the database.
//
// The three worked examples of the owner's task (an order of QAR 3,390 with QAR 2,900 of recorded direct cost):
//   A. refund 220, recovered cost 170  -> net revenue 3,170 | adjusted direct costs 2,730 | adjusted profit 440 | profit reduction 50
//   B. refund 220, recovered cost 0    -> net revenue 3,170 | adjusted direct costs 2,900 | adjusted profit 270 | profit reduction 220
//   C. full refund 3,390, recovered 2,900 -> 0 | 0 | 0 | profit reduction 490
// and everything around them: 0 is not blank, the cumulative cap, the lifecycle (pending / confirmed / failed / cancelled / corrected), a later correction, repeats and races,
// permissions, the old statements of the deployed website, the reports, the historical import, and that a customer can never see a cost.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { register } from "node:module";
import { after, before, describe, it } from "node:test";
import { findPgBin } from "./harness.mjs";
import { AS, ID, startDatabase } from "./fixtures.mjs";
import { ONE, SESSION, lines, makeHelpers, newKey, seedIdempotencyFixtures } from "./support/idempotency-helpers.mjs";

register("./support/alias-loader.mjs", import.meta.url);

const haveServer = Boolean(findPgBin());
if (!haveServer && process.env.M1_REQUIRE_PG === "1") throw new Error("M1_REQUIRE_PG=1 but no PostgreSQL server programs were found (set PG_BIN)");

let gateway = null;
let api = null;
let outcomes = null;
let work = null;
let skip = haveServer ? false : "no PostgreSQL server programs were found";
try {
  gateway = await import("../../src/lib/staff/gateway.ts");
  api = await import("../../src/lib/staff/api.ts");
  outcomes = await import("../../src/lib/staff/outcomes.ts");
  work = await import("../../src/lib/staff/refund-work.ts");
} catch (error) {
  if (process.env.M1_REQUIRE_PG === "1") throw error;
  skip = `this Node version cannot import TypeScript directly (${error.code ?? error.message}); use Node 22.18 or newer`;
}
const suite = skip ? describe.skip : describe;

suite("the recoverable product cost of a refund, over a real connection (PLAT-0011 cost recovery)", () => {
  let db;
  let h;
  const staff = (who = "olivia") => ({ userId: who === "olivia" ? ID.olivia : ID.sam, sessionId: SESSION[who], email: null });
  const owner = () => api.staffApi(staff());
  const revalidate = () => {};
  const form = (fields) => {
    const data = new FormData();
    for (const [k, v] of Object.entries(fields)) if (v !== undefined && v !== null) data.set(k, String(v));
    return data;
  };
  const scalar = (sql) => h.scalar(sql);
  const today = () => scalar("select private.qatar_today()::text");
  const attempt = async (fn) => {
    try {
      return { value: await fn() };
    } catch (error) {
      return { error };
    }
  };
  const message = (error) => outcomes.failureState(error).message;

  before(async () => {
    db = startDatabase({ schedule: "confirmed", tcp: true });
    seedIdempotencyFixtures(db);
    h = makeHelpers(db);
    db.commit("alter role m1_staff_gateway login;");
    process.env.STAFF_GATEWAY_DATABASE_URL = `postgresql://m1_staff_gateway@127.0.0.1:${db.cluster.port}/${db.cluster.database}`;
  });
  after(async () => {
    await gateway?.closeGateway();
    db?.stop();
    delete process.env.STAFF_GATEWAY_DATABASE_URL;
  });

  /** A completed, fully paid order of `total` minor units, with `cost` minor units of recorded direct cost (null = no cost recorded). */
  const order = (total = 339000, cost = 290000, customer = ID.custA) => {
    const id = lines(db.commit(`${AS.olivia}select admin.create_order('${customer}', '${JSON.stringify(ONE(total))}'::jsonb);`)).pop().trim();
    db.commit(`${AS.olivia}select admin.transition_order('${id}', 'awaiting_deposit');`);
    db.commit(`${AS.olivia}select admin.record_payment('${id}', 'balance', ${total}, 'cash');`);
    for (const to of ["deposit_received", "sourcing", "building", "quality_check", "ready_for_delivery", "delivered"]) db.commit(`${AS.olivia}select admin.transition_order('${id}', '${to}');`);
    if (cost !== null) addCost(id, cost);
    return id;
  };
  const addCost = (id, amount) =>
    db.commit(`${AS.olivia}select admin.add_order_cost('${id}', '${randomUUID()}', 'components', 'Components', ${amount}, 'actual', null, null::date, null);`);
  const activeOf = (id) => Number(scalar(`select coalesce(sum(amount_minor), 0) from public.order_refunds where order_id = '${id}' and status in ('pending', 'confirmed')`));
  const costRows = (id) => scalar(`select count(*) || ':' || coalesce(sum(amount_minor), 0) from private.order_costs where order_id = '${id}'`);
  const fin = async (id) => (await owner().orderRefunds(id)).financials;
  const createForm = (id, over = {}) =>
    form({
      order_id: id, scope: "partial", amount: "220", method: "bank_transfer", refund_date: "", reason: "One component was returned", notes: "", reference: "", status: "issued", loyalty: "leave",
      recovery: "", expected_active_minor: String(activeOf(id)), acknowledged: "yes", idempotency_key: newKey("rf"), ...over,
    });
  /** Records a refund (confirmed by default) and answers its id. */
  const refund = async (id, over = {}) => {
    const saved = await work.createRefundWork(owner(), createForm(id, over), revalidate);
    assert.equal(saved.status, "success", JSON.stringify(saved));
    return saved.href.split("/").pop();
  };
  const confirmForm = (id, over = {}) => form({ refund_id: id, acknowledged: "yes", issued_on: "", method: "", reference: "TX-1", loyalty: "", recovery: "", recovery_initial: "", idempotency_key: newKey("cf"), ...over });
  const recoveryForm = (id, over = {}) => form({ refund_id: id, recovery: "170", effective_date: "", note: "The product came back", idempotency_key: newKey("rr"), ...over });
  const recoveryOf = (id) => scalar(`select coalesce(amount_minor::text, 'NULL') from private.refund_cost_recoveries where refund_id = '${id}'`);

  // =================================================================================================================
  describe("the three worked examples (3,390 of revenue, 2,900 of recorded direct cost)", () => {
    it("A: refund 220 with 170 recovered -> net revenue 3,170, adjusted direct costs 2,730, adjusted profit 440, profit reduction 50; the order and its costs are untouched", async () => {
      const o = order();
      const before = { order: scalar(`select total_minor || ':' || amount_paid_minor || ':' || status from public.orders where id = '${o}'`), costs: costRows(o) };
      await refund(o, { amount: "220", recovery: "170" });
      const f = await fin(o);
      assert.equal(f.gross_revenue_minor, 339000);
      assert.equal(f.refunds_minor, 22000);
      assert.equal(f.net_revenue_minor, 317000);
      assert.equal(f.original_costs_minor, 290000);
      assert.equal(f.recovered_costs_minor, 17000);
      assert.equal(f.adjusted_costs_minor, 273000);
      assert.equal(f.adjusted_profit_minor, 44000);
      assert.equal(f.profit_reduction_minor, 5000);
      assert.deepEqual({ order: scalar(`select total_minor || ':' || amount_paid_minor || ':' || status from public.orders where id = '${o}'`), costs: costRows(o) }, before, "the original order and cost records are untouched: the recovery is its own record");
    });

    it("B: refund 220 with recovery 0 -> 3,170 / 2,900 / 270, profit reduction 220; zero is stored as zero, not as blank", async () => {
      const o = order();
      const id = await refund(o, { amount: "220", recovery: "0" });
      const f = await fin(o);
      assert.deepEqual([f.net_revenue_minor, f.adjusted_costs_minor, f.adjusted_profit_minor, f.profit_reduction_minor, f.recovered_costs_minor], [317000, 290000, 27000, 22000, 0]);
      assert.equal(recoveryOf(id), "0", "a stated zero is a 0 in the ledger");
      const detail = await owner().refund(id);
      assert.equal(detail.recovery.stated, true);
      assert.equal(detail.recovery.amount_minor, 0);
      assert.equal(detail.recovery.state, "recognised");
    });

    it("C: a full refund of 3,390 with 2,900 recovered -> 0 / 0 / 0, profit reduction 490", async () => {
      const o = order();
      await refund(o, { scope: "full", amount: "", recovery: "2900" });
      const f = await fin(o);
      assert.deepEqual([f.net_revenue_minor, f.adjusted_costs_minor, f.adjusted_profit_minor, f.profit_reduction_minor, f.recovered_costs_minor], [0, 0, 0, 49000, 290000]);
    });
  });

  // =================================================================================================================
  describe("zero is an answer, blank is not, and nothing is assumed", () => {
    it("a blank field is 'not stated': nothing is credited, it is never turned into 0 or into the refund amount; it can be stated later", async () => {
      const o = order();
      const id = await refund(o, { amount: "220", recovery: "" });
      assert.equal(recoveryOf(id), "NULL", "no amount was invented");
      const f = await fin(o);
      assert.deepEqual([f.recovered_costs_minor, f.adjusted_costs_minor, f.adjusted_profit_minor, f.recoveries_not_stated], [0, 290000, 27000, 1]);
      const detail = await owner().refund(id);
      assert.equal(detail.recovery.stated, false);
      assert.equal(detail.recovery.state, "not_stated");
      const later = await work.recordRecoveryWork(owner(), recoveryForm(id, { recovery: "0" }), revalidate, today());
      assert.equal(later.status, "success", JSON.stringify(later));
      assert.equal(recoveryOf(id), "0", "stating 0 later is a statement, different from blank");
      assert.equal((await fin(o)).recoveries_not_stated, 0);
    });

    it("there is no rule that the recovery must be smaller than the refund: a recovery larger than the refund is accepted and the profit reduction is negative", async () => {
      const o = order();
      await refund(o, { amount: "100", recovery: "170" });
      const f = await fin(o);
      assert.equal(f.net_revenue_minor, 329000);
      assert.equal(f.adjusted_costs_minor, 273000);
      assert.equal(f.adjusted_profit_minor, 329000 - 273000);
      assert.equal(f.profit_reduction_minor, 10000 - 17000, "refund 100 minus recovery 170: the profit is higher than before the refund");
    });

    it("the form never fills the field from the refund amount or from the order's cost: parsing 'empty', '0', '0.00' and 'QAR 0' keeps blank and zero apart", async () => {
      const refunds = await import("../../src/lib/staff/refunds.ts");
      assert.deepEqual(refunds.parseRecoveryAmount(""), { ok: true, minor: null });
      assert.deepEqual(refunds.parseRecoveryAmount("   "), { ok: true, minor: null });
      assert.deepEqual(refunds.parseRecoveryAmount("0"), { ok: true, minor: 0 });
      assert.deepEqual(refunds.parseRecoveryAmount("0.00"), { ok: true, minor: 0 });
      assert.deepEqual(refunds.parseRecoveryAmount("170"), { ok: true, minor: 17000 });
      assert.deepEqual(refunds.parseRecoveryAmount("1,000.50"), { ok: true, minor: 100050 });
      for (const bad of ["-1", "abc", "1.234", "1e3", "170 QAR extra"]) assert.equal(refunds.parseRecoveryAmount(bad).ok, false, `"${bad}" is not an amount`);
    });
  });

  // =================================================================================================================
  describe("what can be recovered", () => {
    it("the recovery of one refund and of all refunds together can never pass the direct cost recorded: exactly the cost is accepted, one unit more is refused with the figures", async () => {
      const o = order(339000, 290000);
      const tooMuch = await attempt(() => work.createRefundWork(owner(), createForm(o, { amount: "220", recovery: "2900.01" }), revalidate));
      assert.ok(tooMuch.error instanceof gateway.StaffOperationError);
      assert.match(message(tooMuch.error), /more than the direct cost still recoverable/);
      assert.match(message(tooMuch.error), /2,?900\.00 is recorded/);
      assert.equal(activeOf(o), 0, "nothing was recorded by the refused request");
      await refund(o, { amount: "1000", recovery: "2000" });
      const second = await attempt(() => work.createRefundWork(owner(), createForm(o, { amount: "500", recovery: "901" }), revalidate));
      assert.ok(second.error, "2,000 + 901 passes the 2,900 of recorded cost");
      assert.match(message(second.error), /900\.00 is left/);
      await refund(o, { amount: "500", recovery: "900" });
      assert.equal((await fin(o)).recovered_costs_minor, 290000, "exactly the recorded cost");
      assert.equal((await fin(o)).recoverable_remaining_minor, 0);
    });

    it("an order with no recorded cost can only take 0 or blank; an order whose revenue was never recognised (cancelled, deposit returned) can only take 0", async () => {
      const noCost = order(339000, null);
      const refused = await attempt(() => work.createRefundWork(owner(), createForm(noCost, { recovery: "100" }), revalidate));
      assert.match(message(refused.error), /no recorded direct cost/);
      await refund(noCost, { recovery: "0" });
      const f = await fin(noCost);
      assert.equal(f.original_costs_minor, null, "an unknown cost is null, never 0");
      assert.equal(f.adjusted_profit_minor, null);
      // a cancelled order whose deposit is given back: no revenue was ever recognised, so none of its cost is in the reports
      const unfinished = lines(db.commit(`${AS.olivia}select admin.create_order('${ID.custA}', '${JSON.stringify(ONE(100000))}'::jsonb);`)).pop().trim();
      db.commit(`${AS.olivia}select admin.transition_order('${unfinished}', 'awaiting_deposit');`);
      addCost(unfinished, 50000);
      db.commit(`${AS.olivia}select admin.record_payment('${unfinished}', 'deposit', 15000, 'cash');`);
      db.commit(`${AS.olivia}select admin.transition_order('${unfinished}', 'cancelled');`);
      const dep = await attempt(() => work.createRefundWork(owner(), createForm(unfinished, { amount: "100", recovery: "10" }), revalidate));
      assert.ok(dep.error, "a recovery above 0 on an order with no recognised revenue is refused");
      assert.match(message(dep.error), /no revenue was recognised/i);
    });

    it("the cost entries cannot be voided or lowered below what refunds have recovered (the order's costs stay authoritative)", () => {
      const o = order(339000, 290000);
      return refund(o, { amount: "220", recovery: "2000" }).then(() => {
        const costId = scalar(`select id from private.order_costs where order_id = '${o}' and status = 'active' limit 1`);
        const version = Number(scalar(`select version from private.order_costs where id = '${costId}'`));
        db.denied(`select admin.void_order_cost('${costId}', ${version}, 'entered by mistake');`, AS.olivia, /recovered product cost/);
        db.denied(`select admin.edit_order_cost('${costId}', ${version}, 'components', 'Components', 150000::bigint, 'actual', null, null::date, null, 'corrected');`, AS.olivia, /recovered product cost/);
        assert.equal(costRows(o), "1:290000", "nothing changed");
        // lowering it to what is still enough, or raising it, is fine
        db.commit(`${AS.olivia}select admin.edit_order_cost('${costId}', ${version}, 'components', 'Components', 250000::bigint, 'actual', null, null::date, null, 'corrected');`);
        assert.equal(costRows(o), "1:250000");
      });
    });
  });

  // =================================================================================================================
  describe("the life of a refund and of its recovery", () => {
    it("a recovery proposed on a PENDING refund counts for nothing until the refund is confirmed; confirming makes it count, in the month of the refund", async () => {
      const o = order();
      const id = await refund(o, { status: "pending", amount: "220", recovery: "170" });
      assert.equal(recoveryOf(id), "17000");
      let f = await fin(o);
      assert.deepEqual([f.recovered_costs_minor, f.proposed_recovery_minor, f.refunds_minor, f.pending_refunds_minor], [0, 17000, 0, 22000]);
      assert.equal((await owner().refund(id)).recovery.state, "proposed");
      const done = await work.confirmRefundWork(owner(), confirmForm(id, { recovery: "170.00", recovery_initial: "170.00" }), revalidate);
      assert.equal(done.status, "success", JSON.stringify(done));
      f = await fin(o);
      assert.deepEqual([f.recovered_costs_minor, f.proposed_recovery_minor, f.refunds_minor], [17000, 0, 22000]);
      assert.equal((await owner().refund(id)).recovery.state, "recognised");
    });

    it("the owner can change the proposed recovery while confirming (a different amount, 0, or blank); an untouched field keeps what was proposed", async () => {
      const o = order();
      const a = await refund(o, { status: "pending", amount: "100", recovery: "50" });
      await work.confirmRefundWork(owner(), confirmForm(a, { recovery: "50.00", recovery_initial: "50.00" }), revalidate);
      assert.equal(recoveryOf(a), "5000", "untouched: kept");
      const b = await refund(o, { status: "pending", amount: "100", recovery: "50" });
      await work.confirmRefundWork(owner(), confirmForm(b, { recovery: "0", recovery_initial: "50.00" }), revalidate);
      assert.equal(recoveryOf(b), "0", "changed to a stated zero");
      const c = await refund(o, { status: "pending", amount: "100", recovery: "50" });
      await work.confirmRefundWork(owner(), confirmForm(c, { recovery: "", recovery_initial: "50.00" }), revalidate);
      assert.equal(recoveryOf(c), "NULL", "changed to not stated");
    });

    it("cancelling or failing a pending refund, and correcting a confirmed one, releases its recovery: the figures return to what they were, and the history says so", async () => {
      const o = order();
      const base = await fin(o);
      const pend = await refund(o, { status: "pending", amount: "100", recovery: "60" });
      await work.cancelRefundWork(owner(), form({ refund_id: pend, reason: "It will not happen", idempotency_key: newKey("cx") }), revalidate);
      assert.equal((await fin(o)).proposed_recovery_minor, 0);
      const conf = await refund(o, { amount: "100", recovery: "60" });
      assert.equal((await fin(o)).recovered_costs_minor, 6000);
      const corrected = await work.correctRefundWork(owner(), form({ refund_id: conf, reason: "Recorded by mistake", typed_confirmation: "CORRECT", idempotency_key: newKey("cx") }), revalidate);
      assert.equal(corrected.status, "success", JSON.stringify(corrected));
      const f = await fin(o);
      assert.deepEqual([f.recovered_costs_minor, f.refunds_minor, f.adjusted_costs_minor, f.adjusted_profit_minor], [0, 0, base.adjusted_costs_minor, base.adjusted_profit_minor]);
      const events = scalar(`select string_agg(details ->> 'action', ',' order by id) from private.order_refund_events where refund_id = '${conf}' and event = 'cost_recovery'`);
      assert.match(events, /recorded.*released/, "the history shows the recovery and its release");
      assert.equal(recoveryOf(conf), "6000", "the ledger row stays (its figure is history); it simply stopped counting");
    });

    it("a recovery can be recorded or corrected later, dated; the earlier figure stays in the history and the reports use the recovery's own date", async () => {
      const o = order();
      const id = await refund(o, { amount: "220", recovery: "" });
      const first = await work.recordRecoveryWork(owner(), recoveryForm(id, { recovery: "100", effective_date: "" }), revalidate, today());
      assert.equal(first.status, "success", JSON.stringify(first));
      const second = await work.recordRecoveryWork(owner(), recoveryForm(id, { recovery: "170", effective_date: "", note: "The first figure was wrong" }), revalidate, today());
      assert.equal(second.status, "success", JSON.stringify(second));
      assert.equal(recoveryOf(id), "17000");
      assert.equal(Number(scalar(`select revision from private.refund_cost_recoveries where refund_id = '${id}'`)), 3, "created (1), recorded 100 (2), changed to 170 (3)");
      const changes = scalar(`select string_agg(coalesce(details ->> 'from_minor', 'none') || '>' || (details ->> 'amount_minor'), ' ' order by id) from private.order_refund_events where refund_id = '${id}' and event = 'cost_recovery'`);
      assert.match(changes, /none>10000/, "the first figure (100) was recorded");
      assert.match(changes, /10000>17000/, "and then changed from 100 to 170: the earlier figure stays in the history");
    });
  });

  // =================================================================================================================
  describe("repeats, races and permissions", () => {
    it("the same key repeats the original answer and records nothing new; a reused key with another amount is refused", async () => {
      const o = order();
      const id = await refund(o, { amount: "220", recovery: "" });
      const key = newKey("rr");
      const first = await work.recordRecoveryWork(owner(), recoveryForm(id, { recovery: "170", idempotency_key: key }), revalidate, today());
      assert.equal(first.status, "success");
      const again = await work.recordRecoveryWork(owner(), recoveryForm(id, { recovery: "170", idempotency_key: key }), revalidate, today());
      assert.match(again.message, /already recorded earlier/);
      assert.equal(Number(scalar(`select revision from private.refund_cost_recoveries where refund_id = '${id}'`)), 2, "created (1) and recorded once (2): the repeat added nothing");
      const different = await attempt(() => work.recordRecoveryWork(owner(), recoveryForm(id, { recovery: "171", idempotency_key: key }), revalidate, today()));
      assert.ok(different.error instanceof gateway.StaffOperationError);
      assert.equal(different.error.retireKey, true);
      assert.equal(recoveryOf(id), "17000");
    });

    it("two simultaneous recoveries on two refunds of one order can never pass the cost recorded", async () => {
      const o = order(339000, 290000);
      const a = await refund(o, { amount: "100", recovery: "" });
      const b = await refund(o, { amount: "100", recovery: "" });
      const race = await Promise.all([a, b].map((id) => attempt(() => work.recordRecoveryWork(owner(), recoveryForm(id, { recovery: "2000" }), revalidate, today()))));
      assert.equal(race.filter((r) => r.value?.status === "success").length, 1, "only one of two requests for 2,000 of a 2,900 cost can win");
      assert.equal(Number((await fin(o)).recovered_costs_minor), 200000);
    });

    it("ordinary staff, and a signed-out visitor, can neither record nor read a recovery", async () => {
      const o = order();
      const id = await refund(o, { amount: "220", recovery: "170" });
      const deniedRecord = await attempt(() => work.recordRecoveryWork(api.staffApi(staff("sam")), recoveryForm(id, { recovery: "10" }), revalidate, today()));
      assert.ok(deniedRecord.error instanceof gateway.StaffPermissionError);
      assert.equal(message(deniedRecord.error), outcomes.DENIED);
      const deniedCreate = await attempt(() => work.createRefundWork(api.staffApi(staff("sam")), createForm(o, { amount: "10", recovery: "5" }), revalidate));
      assert.ok(deniedCreate.error instanceof gateway.StaffPermissionError);
      assert.equal(recoveryOf(id), "17000");
      for (const who of [AS.anon, AS.sam, AS.alice]) {
        assert.equal(h.rowsSeen(who, "select count(*) from private.refund_cost_recoveries"), "DENIED", "the ledger is not readable by a visitor, a customer or ordinary staff");
      }
      h.refused(h.attempt(AS.sam, `select admin.record_refund_recovery('${id}', 1, null, 'x', 'k1')`), /./, "ordinary staff calling the database function directly");
      h.refused(h.attempt(AS.anon, `select admin.record_refund_recovery('${id}', 1, null, 'x', 'k2')`), /./, "a visitor calling it");
    });

    it("the statements of the already-deployed website (13 arguments for a refund, 6 for a confirmation) still work and state no recovery", async () => {
      const o = order();
      const old = JSON.parse(lines(db.commit(`${AS.olivia}select admin.create_refund('${o}', 'partial', null::jsonb, 22000::bigint, 'bank_transfer', null::date, 'returned', null, null, true, 'leave', '${newKey("rf")}', 0::bigint);`)).pop());
      assert.equal(old.status, "confirmed");
      assert.equal(recoveryOf(old.refund_id), "NULL", "an older client states nothing, so nothing is credited");
      const pending = JSON.parse(lines(db.commit(`${AS.olivia}select admin.create_refund('${o}', 'partial', null::jsonb, 10000::bigint, 'bank_transfer', null::date, 'returned', null, null, false, 'leave', '${newKey("rf")}', 22000::bigint);`)).pop());
      const confirmed = JSON.parse(lines(db.commit(`${AS.olivia}select admin.confirm_refund('${pending.refund_id}', null::date, null, null, null, '${newKey("cf")}');`)).pop());
      assert.equal(confirmed.status, "confirmed");
      assert.equal((await fin(o)).recovered_costs_minor, 0);
    });
  });

  // =================================================================================================================
  describe("reports and confidentiality", () => {
    it("the month's report, the order's figures and the period agree: profit after refunds = profit - refunds + recovered; adjusted direct costs = recorded - recovered", async () => {
      const o = order(339000, 290000);
      await refund(o, { amount: "220", recovery: "170" });
      const year = Number(scalar("select extract(year from private.qatar_today())"));
      const month = Number(scalar("select extract(month from private.qatar_today())"));
      const report = await owner().financialReportNet(year, month);
      const p = report.period;
      assert.ok(p.refunds_minor >= 22000);
      assert.ok(p.recovered_costs_minor >= 17000, "the recovery is in the period");
      assert.equal(p.profit_after_refunds_minor, p.profit_minor - p.refunds_in_profit_minor + p.recovered_costs_minor);
      assert.equal(p.adjusted_direct_costs_minor, p.recorded_cost_minor - p.recovered_costs_minor);
      assert.equal(p.profit_reduction_minor, p.refunds_in_profit_minor - p.recovered_costs_minor);
      const m = report.months.find((x) => x.month === month);
      assert.equal(m.recovered_costs_minor, p.recovered_costs_minor, "the month holds the period's recovery (it is the only month with refunds)");
      const overview = await owner().refundOverview(year);
      assert.equal(overview.recovered_costs_minor, p.recovered_costs_minor);
    });

    it("a customer can never see a cost or a recovery: the customer's own order view, its refund list and the receipt data carry neither", async () => {
      const customer = ID.custA;
      const o = order(339000, 290000, customer);
      await refund(o, { amount: "220", recovery: "170" });
      const columns = scalar(`select string_agg(column_name, ',') from information_schema.columns where table_schema = 'public' and table_name = 'order_refunds'`);
      assert.doesNotMatch(columns, /recover|cost/i, "the customer-readable refund table has no cost column");
      const customerAnswer = scalar(`select (to_jsonb(r))::text from public.order_refunds r where r.order_id = '${o}' limit 1`);
      assert.doesNotMatch(customerAnswer, /recover|cost/i);
      for (const table of ["refund_cost_recoveries", "order_costs"]) {
        for (const role of ["anon", "authenticated", "service_role"]) {
          assert.equal(scalar(`select has_table_privilege('${role}', 'private.${table}', 'select')`), "f", `${role} cannot read private.${table}`);
        }
      }
    });
  });
});
