// PLAT-0011: the refund actions, driven through the website's OWN gateway, typed API and work functions (src/lib/staff/gateway.ts, api.ts, refund-work.ts,
// outcomes.ts) over a REAL connection to a disposable PostgreSQL server. No mocks of the driver or of the database.
//
// What it proves, as the screen would show it:
//   * a first save and a repeat: the same refund, and only the repeat says so; a double click or a retry never records twice;
//   * a stale form (the refunds moved since the page was drawn), an over-refund, a reused key with different data, and a refused permission each give a fixed, honest sentence;
//   * recording is a record, not a transfer: the message says so, the refund is PENDING, and only an explicit confirmation makes it returned;
//   * cancelling frees the amount again; a correction withdraws a confirmed refund from the books and says plainly that it returned no money;
//   * two simultaneous requests can never refund more than was paid.
import assert from "node:assert/strict";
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
let refunds = null;
let skip = haveServer ? false : "no PostgreSQL server programs were found";
try {
  gateway = await import("../../src/lib/staff/gateway.ts");
  api = await import("../../src/lib/staff/api.ts");
  outcomes = await import("../../src/lib/staff/outcomes.ts");
  work = await import("../../src/lib/staff/refund-work.ts");
  refunds = await import("../../src/lib/staff/refunds.ts");
} catch (error) {
  if (process.env.M1_REQUIRE_PG === "1") throw error;
  skip = `this Node version cannot import TypeScript directly (${error.code ?? error.message}); use Node 22.18 or newer`;
}
const suite = skip ? describe.skip : describe;

suite("the refund actions through the website's own gateway, over a real connection (PLAT-0011)", () => {
  let db;
  let h;
  const staff = (who = "olivia") => ({ userId: who === "olivia" ? ID.olivia : ID.sam, sessionId: SESSION[who], email: null });
  const owner = () => api.staffApi(staff());
  const refreshed = [];
  const revalidate = (path) => refreshed.push(path);
  const form = (fields) => {
    const data = new FormData();
    for (const [k, v] of Object.entries(fields)) if (v !== undefined && v !== null) data.set(k, String(v));
    return data;
  };
  const scalar = (sql) => h.scalar(sql);

  before(async () => {
    db = startDatabase({ schedule: "confirmed", tcp: true });
    seedIdempotencyFixtures(db);
    h = makeHelpers(db);
    db.commit("alter role m1_staff_gateway login;"); // the production role is a login role; the disposable database's trust rule lets it in without a password
    process.env.STAFF_GATEWAY_DATABASE_URL = `postgresql://m1_staff_gateway@127.0.0.1:${db.cluster.port}/${db.cluster.database}`;
  });
  after(async () => {
    await gateway?.closeGateway();
    db?.stop();
    delete process.env.STAFF_GATEWAY_DATABASE_URL;
  });

  // a completed, fully paid order
  const completedOrder = (total = 339000) => {
    const id = lines(db.commit(`${AS.olivia}select admin.create_order('${ID.custA}', '${JSON.stringify(ONE(total))}'::jsonb);`)).pop().trim();
    db.commit(`${AS.olivia}select admin.transition_order('${id}', 'awaiting_deposit');`);
    db.commit(`${AS.olivia}select admin.record_payment('${id}', 'balance', ${total}, 'cash');`);
    for (const to of ["deposit_received", "sourcing", "building", "quality_check", "ready_for_delivery", "delivered"]) db.commit(`${AS.olivia}select admin.transition_order('${id}', '${to}');`);
    return id;
  };
  const refundsOf = (orderId) => Number(scalar(`select count(*) from public.order_refunds where order_id = '${orderId}'`));
  const activeOf = (orderId) => Number(scalar(`select coalesce(sum(amount_minor), 0) from public.order_refunds where order_id = '${orderId}' and status in ('pending', 'confirmed')`));
  const statusOf = (refundId) => scalar(`select status from public.order_refunds where id = '${refundId}'`);
  const attempt = async (fn) => {
    try {
      return { value: await fn() };
    } catch (error) {
      return { error };
    }
  };
  const create = (orderId, over = {}) =>
    form({
      order_id: orderId, scope: "partial", amount: "220", method: "bank_transfer", refund_date: "", reason: "One component was returned", notes: "", reference: "", status: "pending", loyalty: "leave",
      expected_active_minor: String(activeOf(orderId)), acknowledged: "yes", idempotency_key: newKey("rf"), ...over,
    });
  const message = (error) => outcomes.failureState(error).message;

  // =================================================================================================================
  describe("recording a refund", () => {
    it("a first save is a PENDING record that says it moves no money; the same form sent again is answered with the original and records nothing new", async () => {
      const order = completedOrder();
      const key = newKey("rf");
      const first = await work.createRefundWork(owner(), create(order, { idempotency_key: key }), revalidate);
      assert.equal(first.status, "success");
      assert.match(first.message, /recorded as PENDING/);
      assert.match(first.message, /does not send any money/);
      assert.match(first.href, /^\/admin\/refunds\/[0-9a-f-]{36}$/);
      assert.equal(refundsOf(order), 1);
      const refundId = first.href.split("/").pop();
      assert.equal(statusOf(refundId), "pending", "recording is not marking money as returned");
      assert.equal(Number(scalar(`select amount_minor from public.order_refunds where id = '${refundId}'`)), 22000);

      const again = await work.createRefundWork(owner(), create(order, { idempotency_key: key, expected_active_minor: "0" }), revalidate);
      assert.equal(again.status, "success");
      assert.equal(again.message, work.REFUND_ALREADY_RECORDED);
      assert.equal(again.href, first.href, "the repeat points at the same refund");
      assert.equal(refundsOf(order), 1, "nothing was recorded twice");
      assert.ok(refreshed.includes(`/admin/orders/${order}`) && refreshed.includes("/admin/payments"), "the pages that show a refund are refreshed");
    });

    it("recording it as already returned is explicit, and then the refund is confirmed on its date", async () => {
      const order = completedOrder();
      const today = scalar("select private.qatar_today()::text");
      const saved = await work.createRefundWork(owner(), create(order, { status: "issued", refund_date: today, amount: "100" }), revalidate);
      assert.equal(saved.status, "success");
      assert.match(saved.message, /recorded as returned \(confirmed\)/);
      const id = saved.href.split("/").pop();
      assert.equal(statusOf(id), "confirmed");
      assert.equal(scalar(`select refund_date::text from public.order_refunds where id = '${id}'`), today);
    });

    it("a stale form is refused, with the figures it saw and the figures now, and nothing is recorded; the key is not spent", async () => {
      const order = completedOrder();
      await work.createRefundWork(owner(), create(order), revalidate);
      const stale = await attempt(() => work.createRefundWork(owner(), create(order, { expected_active_minor: "0" }), revalidate));
      assert.ok(stale.error instanceof gateway.StaffOperationError);
      assert.equal(stale.error.retireKey, false);
      assert.match(message(stale.error), /you saw QAR 0\.00, it is now QAR 220\.00/);
      assert.equal(refundsOf(order), 1);
    });

    it("refunding more than what is left is refused with an honest sentence, and nothing is recorded", async () => {
      const order = completedOrder(100000);
      const tooMuch = await attempt(() => work.createRefundWork(owner(), create(order, { amount: "1,000.01" }), revalidate));
      assert.ok(tooMuch.error instanceof gateway.StaffOperationError);
      assert.match(message(tooMuch.error), /refund|refundable/i);
      assert.doesNotMatch(message(tooMuch.error), /public\.|private\.|admin\.|constraint|relation/i, "no database detail reaches the screen");
      assert.equal(refundsOf(order), 0);
      // and after a pending refund, what it holds is no longer available
      await work.createRefundWork(owner(), create(order, { amount: "800" }), revalidate);
      const rest = await attempt(() => work.createRefundWork(owner(), create(order, { amount: "300" }), revalidate));
      assert.ok(rest.error, "800 + 300 passes the 1,000.00 that was paid");
      assert.equal(activeOf(order), 80000);
    });

    it("the same key with different data is refused and the key is retired; an order that cannot be refunded says why", async () => {
      const order = completedOrder();
      const key = newKey("rf");
      await work.createRefundWork(owner(), create(order, { idempotency_key: key, amount: "100" }), revalidate);
      const different = await attempt(() => work.createRefundWork(owner(), create(order, { idempotency_key: key, amount: "101", expected_active_minor: "10000" }), revalidate));
      assert.ok(different.error instanceof gateway.StaffOperationError);
      assert.equal(different.error.retireKey, true);
      assert.deepEqual(outcomes.failureState(different.error), { status: "error", message: "this idempotency key was already used for a different request; nothing was changed", keyRetired: true });
      // an unpaid order has nothing to refund
      const unpaid = lines(db.commit(`${AS.olivia}select admin.create_order('${ID.custA}', '${JSON.stringify(ONE(50000))}'::jsonb);`)).pop().trim();
      const none = await attempt(() => work.createRefundWork(owner(), create(unpaid, { expected_active_minor: "0" }), revalidate));
      assert.ok(none.error instanceof gateway.StaffOperationError);
      assert.equal(refundsOf(unpaid), 0);
    });

    it("ordinary staff are refused with the one fixed sentence, and nothing is recorded", async () => {
      const order = completedOrder();
      const denied = await attempt(() => work.createRefundWork(api.staffApi(staff("sam")), create(order), revalidate));
      assert.ok(denied.error instanceof gateway.StaffPermissionError);
      assert.equal(message(denied.error), outcomes.DENIED);
      assert.equal(refundsOf(order), 0);
    });

    it("a form with a missing reason or an unticked acknowledgement never reaches the database", async () => {
      const order = completedOrder();
      const noReason = await work.createRefundWork(owner(), create(order, { reason: "" }), revalidate);
      assert.equal(noReason.status, "error");
      assert.ok(noReason.fieldErrors.reason);
      const noAck = await work.createRefundWork(owner(), create(order, { acknowledged: "" }), revalidate);
      assert.ok(noAck.fieldErrors.acknowledged);
      const noKey = await work.createRefundWork(owner(), create(order, { idempotency_key: "" }), revalidate);
      assert.equal(noKey.message, "This form is out of date. Reload the page and try again. Nothing was changed.");
      assert.equal(refundsOf(order), 0);
    });

    it("two simultaneous requests with the same key record once; two with different keys can never pass what was paid", async () => {
      const order = completedOrder(100000);
      const key = newKey("rf");
      const same = await Promise.all([1, 2, 3].map(() => attempt(() => work.createRefundWork(owner(), create(order, { idempotency_key: key, amount: "400", expected_active_minor: "0" }), revalidate))));
      assert.equal(same.filter((r) => r.value?.status === "success").length, 3, "each answer is a success (the original, or a repeat of it)");
      assert.equal(refundsOf(order), 1, "recorded exactly once");
      const rest = 100000 - activeOf(order);
      const race = await Promise.all(
        [1, 2].map(() => attempt(() => work.createRefundWork(owner(), create(order, { idempotency_key: newKey("rf"), amount: String(rest / 100), expected_active_minor: String(activeOf(order)) }), revalidate))),
      );
      assert.equal(race.filter((r) => r.value).length, 1, "only one of two requests for the whole remainder can win");
      assert.equal(activeOf(order), 100000, "never more than was paid");
    });
  });

  // =================================================================================================================
  describe("confirming, cancelling and correcting", () => {
    const pending = async (order, amount = "220") => (await work.createRefundWork(owner(), create(order, { amount }), revalidate)).href.split("/").pop();
    const confirmForm = (id, over = {}) => form({ refund_id: id, acknowledged: "yes", issued_on: "", method: "", reference: "TX-1", loyalty: "", idempotency_key: newKey("cf"), ...over });
    const reasonForm = (id, over = {}) => form({ refund_id: id, reason: "It will not happen after all", idempotency_key: newKey("cx"), ...over });

    it("confirming says the money was returned; confirming again is answered as a repeat; a pending refund never counted before", async () => {
      const order = completedOrder();
      const id = await pending(order);
      assert.equal(Number(scalar(`select coalesce(sum(amount_minor), 0) from public.order_refunds where order_id = '${order}' and status = 'confirmed'`)), 0);
      const key = newKey("cf");
      const done = await work.confirmRefundWork(owner(), confirmForm(id, { idempotency_key: key }), revalidate);
      assert.equal(done.status, "success");
      assert.match(done.message, /confirmed: the money was returned/);
      assert.equal(statusOf(id), "confirmed");
      const again = await work.confirmRefundWork(owner(), confirmForm(id, { idempotency_key: key }), revalidate);
      assert.match(again.message, /already confirmed earlier/);
      assert.equal(statusOf(id), "confirmed");
    });

    it("confirming without the acknowledgement changes nothing", async () => {
      const order = completedOrder();
      const id = await pending(order);
      const refused = await work.confirmRefundWork(owner(), confirmForm(id, { acknowledged: "" }), revalidate);
      assert.equal(refused.status, "error");
      assert.ok(refused.fieldErrors.acknowledged);
      assert.equal(statusOf(id), "pending");
    });

    it("cancelling a pending refund (or marking it failed) frees the amount again and returns no money", async () => {
      const order = completedOrder(100000);
      const id = await pending(order, "600");
      assert.equal(activeOf(order), 60000);
      const cancelled = await work.cancelRefundWork(owner(), reasonForm(id), revalidate);
      assert.match(cancelled.message, /cancelled\. The amount can be refunded again/);
      assert.equal(statusOf(id), "cancelled");
      assert.equal(activeOf(order), 0);
      const second = await pending(order, "700");
      const failed = await work.cancelRefundWork(owner(), reasonForm(second, { outcome: "failed" }), revalidate);
      assert.match(failed.message, /marked as failed\. No money was returned/);
      assert.equal(statusOf(second), "failed");
      assert.equal(activeOf(order), 0);
    });

    it("a correction needs the typed word, withdraws the refund from the books, and says plainly that it returned no money", async () => {
      const order = completedOrder();
      const id = await pending(order);
      await work.confirmRefundWork(owner(), confirmForm(id), revalidate);
      const noWord = await work.correctRefundWork(owner(), reasonForm(id, { reason: "Recorded by mistake", typed_confirmation: "yes" }), revalidate);
      assert.equal(noWord.status, "error");
      assert.ok(noWord.fieldErrors.typed_confirmation);
      assert.equal(statusOf(id), "confirmed");
      const done = await work.correctRefundWork(owner(), reasonForm(id, { reason: "Recorded by mistake", typed_confirmation: "CORRECT" }), revalidate);
      assert.equal(done.status, "success");
      assert.match(done.message, /withdrawn from the books as recorded in error/);
      assert.match(done.message, /did NOT return any money or reverse any transfer/);
      assert.equal(statusOf(id), "corrected");
      assert.equal(activeOf(order), 0);
    });

    it("every step is in the audit trail of events (their being append-only is proved in refunds.db.test.mjs)", async () => {
      const order = completedOrder();
      const id = await pending(order);
      await work.confirmRefundWork(owner(), confirmForm(id), revalidate);
      const events = scalar(`select string_agg(event, ',' order by id) from private.order_refund_events where refund_id = '${id}'`);
      assert.match(events, /^requested,confirmed/, "recorded first, then confirmed (the points decision follows)");
    });
  });

  it("the sentences a person is shown are fixed text, not database output", () => {
    assert.match(refunds.NOT_A_TRANSFER, /does not send any money/);
    assert.equal(work.refundRecordedMessage("RF-2612-00001", "pending", false).includes("RF-2612-00001"), true);
    assert.equal(work.refundRecordedMessage("RF-2612-00001", "pending", true), work.REFUND_ALREADY_RECORDED);
    assert.match(work.refundRecordedMessage("RF-2612-00001", "confirmed", false), /recorded as returned \(confirmed\)/);
  });
});
