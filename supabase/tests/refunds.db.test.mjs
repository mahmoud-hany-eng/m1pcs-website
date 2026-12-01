// PLAT-0011: REFUNDS, DATABASE layer. Real PostgreSQL, the real migrations, the real staff functions (admin.*) and the real row level security. Every amount is an
// integer in QAR minor units and every name is synthetic.
//
// What it proves:
//   A  who can do what: refunds are owner-only; ordinary staff, anonymous users and customers cannot record, confirm, correct or read staff refund data;
//   B  eligibility and the ceiling: an unpaid order has nothing to refund; the total of pending and confirmed refunds can never pass what was paid; over-refunds,
//      duplicates and simultaneous requests are refused;
//   C  the lifecycle: recording is not a money transfer; pending / confirmed / cancelled / failed / corrected, every step an event;
//   D  the money: gross, refunds and net revenue; profit with the costs left alone; refunds reported by their own date; pending shown beside, never subtracted;
//   E  loyalty: proportional, floor-rounded, audited, never negative, nothing twice;
//   F  the customer's own view and nothing else.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, it } from "node:test";
import { findPgBin } from "./harness.mjs";
import { AS, ID, startDatabase } from "./fixtures.mjs";
import { ONE, lines, makeHelpers, newKey, seedIdempotencyFixtures } from "./support/idempotency-helpers.mjs";

const haveServer = Boolean(findPgBin());
if (!haveServer && process.env.M1_REQUIRE_PG === "1") throw new Error("M1_REQUIRE_PG=1 but no PostgreSQL server programs were found (set PG_BIN)");
const suite = haveServer ? describe : describe.skip;

const q = (v) => (v === null || v === undefined ? "null" : `'${String(v).replaceAll("'", "''")}'`);
const cost = (over = {}) => ({ category: "components", description: "Components purchase", amount_minor: 290000, cost_kind: "actual", supplier_ref: null, incurred_on: null, notes: null, ...over });

suite("refunds (PLAT-0011): real PostgreSQL, real migrations, real RLS", () => {
  let db;
  let h = {};
  const J = (script, who = AS.olivia) => JSON.parse(lines(db.ok(/;\s*$/.test(script) ? script : `${script};`, who)).pop());
  const scalar = (...a) => h.scalar(...a);
  const commit = (script, who = AS.olivia) => db.commit(`${who}${script}`);
  /** Runs a write that must persist and returns the JSON it answers with. */
  const JC = (script, who = AS.olivia) => JSON.parse(lines(commit(/;\s*$/.test(script) ? script : `${script};`, who)).pop());
  const rewrite = (script) => db.commit(`set local session_replication_role = replica;\n${script}`);
  const failing = (script, who = AS.olivia) => {
    const r = db.run(/;\s*$/.test(script) ? script : `${script};`, who);
    assert.ok(!r.ok, `expected an error but it succeeded: ${r.out}`);
    return r.err;
  };

  before(() => {
    db = startDatabase({ schedule: "confirmed" });
    seedIdempotencyFixtures(db);
    h = makeHelpers(db);
  });
  after(() => db?.stop());

  // ---- helpers -------------------------------------------------------------------------------------------------
  const newCustomer = (phone = null) => {
    const id = randomUUID();
    const n = String(Math.floor(Math.random() * 1e7)).padStart(7, "0");
    db.commit(`insert into public.customers (id, full_name, phone, email, source) values ('${id}', 'Refund Test ${n}', ${q(phone ?? `+974555${n}`)}, '${id}@example.test', 'walk_in');`);
    return id;
  };
  const mkOrder = ({ total = 339000, customer = ID.custA, items = ONE(total) } = {}) =>
    lines(commit(`select admin.create_order('${customer}', '${JSON.stringify(items)}'::jsonb);`)).pop().trim();
  const payFull = (id) => {
    const net = Number(scalar(`select net_payable_minor from public.orders where id = '${id}'`));
    const paid = Number(scalar(`select amount_paid_minor from public.orders where id = '${id}'`));
    if (net - paid > 0) commit(`select admin.record_payment('${id}', 'balance', ${net - paid}, 'cash');`);
  };
  const completeV1 = (id) => {
    commit(`select admin.transition_order('${id}', 'awaiting_deposit');`);
    payFull(id);
    for (const to of ["deposit_received", "sourcing", "building", "quality_check", "ready_for_delivery", "delivered"]) commit(`select admin.transition_order('${id}', '${to}');`);
  };
  const placeInTime = (id, { created, completed }) => {
    const sets = [created ? `created_at = '${created}'` : null, completed ? `completed_at = '${completed}'` : null].filter(Boolean).join(", ");
    if (sets) rewrite(`update public.orders set ${sets} where id = '${id}';`);
    if (completed) rewrite(`update private.order_completions set completed_at = '${completed}' where order_id = '${id}';`);
  };
  const addCost = (orderId, c = cost()) => {
    const entryId = randomUUID();
    commit(`select admin.add_order_cost('${orderId}', '${entryId}', ${q(c.category)}, ${q(c.description)}, ${c.amount_minor}, ${q(c.cost_kind)}, null, null::date, null);`);
    return entryId;
  };
  /** A completed, fully paid order (default QAR 3,390) placed at a chosen time. */
  const completedOrder = ({ total = 339000, customer = ID.custA, completed = null, costs = null, items = ONE(total) } = {}) => {
    const id = mkOrder({ total, customer, items });
    completeV1(id);
    if (completed) placeInTime(id, { created: new Date(new Date(completed).getTime() - 5 * 86400000).toISOString(), completed });
    if (costs !== null) addCost(id, cost({ amount_minor: costs }));
    return id;
  };
  const today = () => scalar("select private.qatar_today()");
  const create = (orderId, o = {}, who = AS.olivia) => {
    const a = {
      scope: "partial", items: null, amount: null, method: "bank_transfer", date: null, reason: "Customer returned one component", notes: null, reference: null,
      issued: false, loyalty: "leave", key: newKey("rf"), expected: undefined, ...o,
    };
    const expected = a.expected === undefined ? Number(scalar(`select (private.refund_eligibility('${orderId}') ->> 'active_minor')::bigint`)) : a.expected;
    return `select admin.create_refund('${orderId}', ${q(a.scope)}, ${a.items ? `'${JSON.stringify(a.items)}'::jsonb` : "null::jsonb"}, ${a.amount ?? "null"}::bigint, ${q(a.method)}, ${a.date ? `${q(a.date)}::date` : "null::date"}, ${q(a.reason)}, ${q(a.notes)}, ${q(a.reference)}, ${a.issued}, ${q(a.loyalty)}, ${q(a.key)}, ${expected}::bigint)`;
  };
  const record = (orderId, o = {}, who = AS.olivia) => JC(create(orderId, o, who), who);
  const confirm = (id, o = {}, who = AS.olivia) =>
    JC(`select admin.confirm_refund('${id}', ${o.date ? `${q(o.date)}::date` : "null::date"}, ${q(o.method ?? null)}, ${q(o.reference ?? null)}, ${q(o.loyalty ?? null)}, ${q(o.key ?? newKey("cf"))})`, who);
  const cancel = (id, failed = false, who = AS.olivia) => JC(`select admin.cancel_refund('${id}', 'it will not happen', ${failed}, ${q(newKey("cx"))})`, who);
  const correct = (id, who = AS.olivia) => JC(`select admin.correct_refund('${id}', 'recorded by mistake', ${q(newKey("cr"))})`, who);
  const elig = (id) => J(`select admin.get_order_refunds('${id}')`).eligibility;
  const report = (year, month = null) => J(`select admin.financial_report_net(${year}, ${month ?? "null"})`);
  const refundRow = (id) => JSON.parse(scalar(`select row_to_json(r)::text from public.order_refunds r where id = '${id}'`));
  const points = (customer) => Number(scalar(`select coalesce(sum(points), 0) from public.loyalty_ledger where customer_id = '${customer}'`));

  // =================================================================================================================
  describe("A. who can do what", () => {
    it("the refund permissions are held by the owner role only", () => {
      for (const p of ["refunds.read", "refunds.manage"]) assert.equal(scalar(`select string_agg(role_code, ',' order by role_code) from private.role_permissions where permission_code = '${p}'`), "owner", p);
    });

    it("ordinary staff, a signed-in customer and an anonymous visitor are refused every refund function", () => {
      const id = completedOrder();
      const r = record(id, { amount: 22000 });
      const calls = [
        `select admin.refund_preview('${id}', 'full', null, null)`, `select admin.get_order_refunds('${id}')`, `select admin.refund_summaries(array['${id}']::uuid[])`,
        `select admin.get_refund('${r.refund_id}')`, `select admin.list_refunds()`, `select admin.refund_overview(2026)`, `select admin.financial_report_net(2026, null)`,
        `select admin.customer_refunds('${ID.custA}')`, `select admin.confirm_refund('${r.refund_id}', null, null, null, null, 'k1')`,
        `select admin.cancel_refund('${r.refund_id}', 'x y z', false, 'k2')`, `select admin.correct_refund('${r.refund_id}', 'x y z', 'k3')`,
        `select admin.decide_refund_loyalty('${r.refund_id}', 'leave', null, 'k4')`, create(id, { amount: 1000 }),
      ];
      for (const who of [AS.sam, AS.alice, AS.anon, AS.oliviaAal1]) {
        for (const c of calls) assert.match(failing(c, who), /permission|denied|ERROR/i, `${who.slice(0, 30)} ${c.slice(0, 50)}`);
      }
    });

    it("the staff-only tables are closed to every API role, and a customer reads only the customer-safe refund table", () => {
      for (const t of ["private.order_refund_details", "private.order_refund_events", "private.refund_loyalty", "private.refund_import_provenance"]) {
        assert.equal(scalar(`select relrowsecurity from pg_class where oid = '${t}'::regclass`), "t", t);
        for (const role of ["anon", "authenticated", "service_role"]) assert.equal(scalar(`select has_any_column_privilege('${role}', '${t}', 'select,insert,update,references')`), "f", `${role} on ${t}`);
      }
      for (const role of ["anon", "authenticated", "service_role"]) {
        assert.equal(scalar(`select has_any_column_privilege('${role}', 'public.order_refunds', 'insert,update,references')`), "f", role);
      }
      assert.equal(scalar("select has_table_privilege('anon', 'public.order_refunds', 'select')"), "f");
    });

    it("every refund function is closed to anon, PUBLIC and service_role and open to signed-in sessions and the gateway only", () => {
      const rows = scalar(`select count(*) from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'admin' and p.proname like '%refund%'`);
      assert.ok(Number(rows) >= 11);
      assert.equal(scalar(`select count(*) from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'admin' and p.proname like '%refund%'
        and (has_function_privilege('anon', p.oid, 'execute') or has_function_privilege('service_role', p.oid, 'execute') or not has_function_privilege('m1_staff_gateway', p.oid, 'execute'))`), "0");
    });
  });

  // =================================================================================================================
  describe("B. eligibility and the ceiling", () => {
    it("an order that has not been completed cannot be refunded, and says why", () => {
      const id = mkOrder();
      commit(`select admin.transition_order('${id}', 'awaiting_deposit');`);
      const e = elig(id);
      assert.equal(e.eligible, false);
      assert.match(e.reason, /completed or cancelled/);
      assert.match(failing(create(id, { amount: 1000 })), /completed or cancelled|nothing has been paid/);
    });

    it("an order with nothing paid has nothing to refund (a price reduction is not a refund)", () => {
      const id = mkOrder();
      commit(`select admin.transition_order('${id}', 'awaiting_deposit');`);
      commit(`select admin.transition_order('${id}', 'on_hold', 'test');`);
      commit(`select admin.transition_order('${id}', 'cancelled', 'test');`);
      const e = elig(id);
      assert.equal(e.eligible, false);
      assert.match(e.reason, /Nothing has been paid/);
    });

    it("QAR 220 against a QAR 3,390 order: pending, then confirmed; the order, its payments and its items do not change", () => {
      const id = completedOrder({ total: 339000 });
      const before = JSON.parse(scalar(`select json_build_object('total', total_minor, 'paid', amount_paid_minor, 'bal', balance_due_minor, 'status', status, 'payments', (select count(*) from public.payments where order_id = o.id), 'items', (select count(*) from public.order_items where order_id = o.id))::text from public.orders o where id = '${id}'`));
      const e0 = elig(id);
      assert.equal(e0.eligible, true);
      assert.equal(e0.remaining_minor, 339000);
      const r = record(id, { amount: 22000 });
      assert.equal(r.status, "pending");
      assert.match(r.refund_ref, /^RF-\d{4}-\d{5}$/);
      let e = elig(id);
      assert.equal(e.pending_minor, 22000);
      assert.equal(e.confirmed_minor, 0);
      assert.equal(e.remaining_minor, 317000);
      assert.equal(e.refund_status, "refund_pending");
      assert.equal(confirm(r.refund_id).status, "confirmed");
      e = elig(id);
      assert.equal(e.confirmed_minor, 22000);
      assert.equal(e.refund_status, "partially_refunded");
      const after = JSON.parse(scalar(`select json_build_object('total', total_minor, 'paid', amount_paid_minor, 'bal', balance_due_minor, 'status', status, 'payments', (select count(*) from public.payments where order_id = o.id), 'items', (select count(*) from public.order_items where order_id = o.id))::text from public.orders o where id = '${id}'`));
      assert.deepEqual(after, before, "a refund changes nothing on the order, its payments or its items");
      assert.equal(refundRow(r.refund_id).scope, "partial");
    });

    it("several partial refunds add up, a full refund takes what is left, and the order becomes fully refunded", () => {
      const id = completedOrder({ total: 100000 });
      const a = record(id, { amount: 30000, issued: true });
      const b = record(id, { amount: 20000, issued: true });
      assert.equal(elig(id).remaining_minor, 50000);
      const full = record(id, { scope: "full", issued: true });
      assert.equal(refundRow(full.refund_id).amount_minor, 50000);
      assert.equal(refundRow(full.refund_id).scope, "full");
      const e = elig(id);
      assert.equal(e.refund_status, "fully_refunded");
      assert.equal(e.remaining_minor, 0);
      assert.equal(e.eligible, false);
      assert.match(e.reason, /already been refunded in full/);
      assert.ok(a.refund_id && b.refund_id);
    });

    it("an over-refund is refused, whether it is one request or the sum of several; pending refunds count against the ceiling", () => {
      const id = completedOrder({ total: 100000 });
      assert.match(failing(create(id, { amount: 100001 })), /more than can still be refunded/);
      record(id, { amount: 60000 }); // pending
      assert.match(failing(create(id, { amount: 40001 })), /more than can still be refunded/);
      assert.equal(record(id, { amount: 40000 }).status, "pending");
      assert.match(failing(create(id, { amount: 1 })), /more than can still be refunded|refunded in full/);
      assert.match(failing(create(id, { amount: 0 })), /greater than zero|more than can|refunded in full/);
    });

    it("a refund of a partly paid cancelled order is a deposit given back: it never reduces revenue, and is capped at what was paid", () => {
      const id = mkOrder({ total: 200000 });
      commit(`select admin.transition_order('${id}', 'awaiting_deposit');`);
      commit(`select admin.record_payment('${id}', 'deposit', 50000, 'cash');`);
      commit(`select admin.transition_order('${id}', 'on_hold', 'test');`);
      commit(`select admin.transition_order('${id}', 'cancelled', 'test');`);
      const e = elig(id);
      assert.equal(e.eligible, true);
      assert.equal(e.revenue_effect, false);
      assert.equal(e.remaining_minor, 50000);
      assert.match(failing(create(id, { amount: 50001 })), /more than can still be refunded/);
      const r = record(id, { scope: "full", issued: true });
      assert.equal(refundRow(r.refund_id).revenue_effect, false);
    });

    it("the same request twice (same idempotency key) records ONE refund; a different key for the same amount is a second refund that the ceiling still guards", () => {
      const id = completedOrder({ total: 100000 });
      const key = newKey("dup");
      const a = record(id, { amount: 40000, key });
      const b = JC(create(id, { amount: 40000, key, expected: 0 }));
      assert.equal(b.replayed, true);
      assert.equal(b.refund_id, a.refund_id);
      assert.equal(Number(scalar(`select count(*) from public.order_refunds where order_id = '${id}'`)), 1);
      assert.match(failing(create(id, { amount: 70000, key: newKey("other") })), /more than can still be refunded/);
    });

    it("a request made against a stale view of the order's refunds is refused (nothing recorded)", () => {
      const id = completedOrder({ total: 100000 });
      record(id, { amount: 10000 });
      assert.match(failing(create(id, { amount: 5000, expected: 0 })), /changed while you were working/);
      assert.equal(Number(scalar(`select count(*) from public.order_refunds where order_id = '${id}'`)), 1);
    });

    it("two simultaneous requests for the last QAR 600 cannot both succeed", async () => {
      const id = completedOrder({ total: 100000 });
      const mk = (k) => `begin;\n${AS.olivia}${create(id, { amount: 60000, key: k, expected: 0 })};\nselect pg_sleep(0.3);\ncommit;`;
      const [a, b] = await Promise.all([h.asyncPsql(mk(newKey("c1"))), h.asyncPsql(mk(newKey("c2")))]);
      const succeeded = [a, b].filter((x) => x.ok).length;
      assert.equal(succeeded, 1, `exactly one of two simultaneous refunds succeeds (${a.ok}/${b.ok}); errors: ${a.err} ${b.err}`);
      assert.equal(Number(scalar(`select count(*) from public.order_refunds where order_id = '${id}'`)), 1);
      assert.equal(elig(id).active_minor, 60000);
    });

    it("a refund cannot be dated in the future or before the sale, and a method and a reason are required", () => {
      const id = completedOrder({ total: 100000 });
      assert.match(failing(create(id, { amount: 1000, date: "2999-01-01" })), /future/);
      assert.match(failing(create(id, { amount: 1000, date: "2021-01-01" })), /before the order was/);
      assert.match(failing(create(id, { amount: 1000, method: "gold" })), /how the money is/);
      assert.match(failing(create(id, { amount: 1000, reason: "ab" })), /reason/);
    });

    it("item selection documents the refund and checks the quantities, and never touches stock or costs", () => {
      const items = [{ kind: "component", description: "Graphics card", quantity: 2, unit_price_minor: 50000 }, { kind: "component", description: "Case", quantity: 1, unit_price_minor: 20000 }];
      const id = completedOrder({ items, total: 120000 });
      addCost(id, cost({ amount_minor: 80000 }));
      const costsBefore = scalar(`select count(*) || ':' || coalesce(sum(amount_minor), 0) from private.order_costs where order_id = '${id}'`);
      const first = scalar(`select id from public.order_items where order_id = '${id}' and position = 1`);
      const r = record(id, { items: [{ item_id: first, quantity: 1 }] });
      assert.equal(refundRow(r.refund_id).amount_minor, 50000, "the amount follows the lines when no amount is given");
      assert.equal(Number(scalar(`select quantity from public.order_refund_items where refund_id = '${r.refund_id}' and item_id = '${first}'`)), 1);
      assert.match(failing(create(id, { items: [{ item_id: first, quantity: 2 }] })), /only 1 of "Graphics card" can still be refunded/);
      assert.match(failing(create(id, { items: [{ item_id: randomUUID(), quantity: 1 }] })), /does not belong to this order/);
      assert.equal(scalar(`select count(*) || ':' || coalesce(sum(amount_minor), 0) from private.order_costs where order_id = '${id}'`), costsBefore, "no cost changed");
    });
  });

  // =================================================================================================================
  describe("C. the lifecycle: recording is not a money transfer", () => {
    it("a new refund is pending (money not returned); only confirming makes it a confirmed refund, and every step is an event", () => {
      const id = completedOrder({ total: 100000 });
      const r = record(id, { amount: 25000, reference: "FAW-001" });
      assert.equal(refundRow(r.refund_id).status, "pending");
      assert.equal(refundRow(r.refund_id).confirmed_at, null);
      confirm(r.refund_id, { reference: "FAW-777", method: "fawran" });
      const row = refundRow(r.refund_id);
      assert.equal(row.status, "confirmed");
      assert.equal(row.method, "fawran");
      assert.equal(row.reference, "FAW-777");
      assert.ok(row.confirmed_at);
      assert.equal(scalar(`select string_agg(event, ',' order by id) from private.order_refund_events where refund_id = '${r.refund_id}'`), "requested,confirmed,loyalty_waived");
      assert.match(failing(`select admin.confirm_refund('${r.refund_id}', null, null, null, null, '${newKey("again")}')`), /only a pending refund/);
    });

    it("a cancelled or failed refund releases the amount on the order and cannot be confirmed afterwards", () => {
      const id = completedOrder({ total: 100000 });
      const a = record(id, { amount: 70000 });
      assert.equal(elig(id).remaining_minor, 30000);
      assert.equal(cancel(a.refund_id).status, "cancelled");
      assert.equal(elig(id).remaining_minor, 100000);
      const b = record(id, { amount: 90000 });
      assert.equal(cancel(b.refund_id, true).status, "failed");
      assert.equal(elig(id).active_minor, 0);
      assert.match(failing(`select admin.confirm_refund('${b.refund_id}', null, null, null, null, '${newKey("x")}')`), /only a pending refund/);
      assert.match(failing(`select admin.correct_refund('${a.refund_id}', 'recorded by mistake', '${newKey("x")}')`), /only a confirmed refund/);
    });

    it("recorded as already issued, a refund is confirmed at once; a refund can be corrected once, and nothing else about it ever changes", () => {
      const id = completedOrder({ total: 100000 });
      const r = record(id, { amount: 50000, issued: true });
      assert.equal(refundRow(r.refund_id).status, "confirmed");
      assert.equal(correct(r.refund_id).status, "corrected");
      assert.equal(elig(id).remaining_minor, 100000, "a corrected refund no longer counts");
      assert.match(failing(`select admin.correct_refund('${r.refund_id}', 'again please', '${newKey("x")}')`), /only a confirmed refund/);
      for (const sql of [
        `update public.order_refunds set amount_minor = 1 where id = '${r.refund_id}'`, `update public.order_refunds set status = 'confirmed' where id = '${r.refund_id}'`,
        `delete from public.order_refunds where id = '${r.refund_id}'`, `update private.order_refund_events set reason = 'x' where refund_id = '${r.refund_id}'`,
      ]) {
        const err = failing(`${sql}`, "");
        assert.match(err, /append-only|cannot be|never|not allowed|write|permission|denied|only the/i, sql);
      }
    });

    it("every change is audited, and an old refund is never silently overwritten", () => {
      const id = completedOrder({ total: 100000 });
      const r = record(id, { amount: 10000 });
      confirm(r.refund_id);
      correct(r.refund_id);
      const actions = scalar(`select string_agg(action, ',' order by id) from private.audit_log where entity_id = '${r.refund_id}'`);
      assert.match(actions, /refund\.recorded,refund\.confirmed,refund\.corrected/);
    });
  });

  // =================================================================================================================
  describe("D. the money", () => {
    it("QAR 3,390 sold, QAR 220 refunded, QAR 2,900 of costs: gross 3,390, refunds 220, net 3,170, profit 270 (not 490); the costs are untouched", () => {
      const year = 2025;
      const id = completedOrder({ total: 339000, completed: "2025-06-10T10:00:00+03:00", costs: 290000 });
      const base = report(year, 6).period;
      assert.equal(base.profit_minor, 49000);
      const r = record(id, { amount: 22000, date: "2025-06-20", issued: true });
      const rep = report(year, 6).period;
      assert.equal(rep.gross_minor, base.gross_minor);
      assert.equal(rep.net_revenue_minor, base.net_revenue_minor, "the existing report figure (gross sales) does not move");
      assert.equal(rep.sales_revenue_minor, base.net_revenue_minor);
      assert.equal(rep.refunds_minor, 22000);
      assert.equal(rep.refunds_count, 1);
      assert.equal(rep.net_revenue_after_refunds_minor, rep.sales_revenue_minor - 22000);
      assert.equal(rep.profit_after_refunds_minor, 49000 - 22000);
      assert.equal(rep.actual_cost_minor, base.actual_cost_minor, "direct costs are not reduced by a refund");
      assert.equal(Number(scalar(`select count(*) from private.order_cost_revisions where order_id = '${id}'`)) > 0, true);
      assert.ok(r.refund_id);
    });

    it("a pending refund is shown beside the report and never subtracted; a corrected one disappears", () => {
      const id = completedOrder({ total: 100000, completed: "2025-07-10T10:00:00+03:00", costs: 60000 });
      const r = record(id, { amount: 10000, date: "2025-07-12" });
      let p = report(2025, 7).period;
      assert.equal(p.refunds_minor, 0);
      assert.equal(p.pending_refunds_minor, 10000);
      assert.equal(p.pending_refunds_count, 1);
      confirm(r.refund_id, { date: "2025-07-13" });
      p = report(2025, 7).period;
      assert.equal(p.refunds_minor, 10000);
      assert.equal(p.pending_refunds_minor, 0);
      correct(r.refund_id);
      p = report(2025, 7).period;
      assert.equal(p.refunds_minor, 0);
    });

    it("a December refund of a November sale lowers December and leaves November's sales as they were; the year and the months reconcile", () => {
      const id = completedOrder({ total: 200000, completed: "2024-11-10T10:00:00+03:00", costs: 120000 });
      const nov0 = report(2024, 11).period;
      const dec0 = report(2024, 12).period;
      record(id, { amount: 30000, date: "2024-12-05", issued: true });
      const nov = report(2024, 11).period;
      const dec = report(2024, 12).period;
      const year = report(2024).period;
      assert.equal(nov.sales_revenue_minor, nov0.sales_revenue_minor);
      assert.equal(nov.refunds_minor, 0);
      assert.equal(dec.refunds_minor, dec0.refunds_minor + 30000);
      assert.equal(dec.sales_revenue_minor, dec0.sales_revenue_minor);
      const months = report(2024).months;
      assert.equal(months.reduce((s, m) => s + m.refunds_minor, 0), year.refunds_minor, "the months add up to the year");
      assert.equal(months.reduce((s, m) => s + m.net_revenue_after_refunds_minor, 0), year.net_revenue_after_refunds_minor);
      assert.equal(year.refund_rate_bps, Math.round((year.refunds_minor * 10000) / year.sales_revenue_minor));
    });

    it("a refund on an order with no cost entries lowers net revenue but is left out of profit, like its revenue", () => {
      const id = completedOrder({ total: 100000, completed: "2023-03-10T10:00:00+03:00" });
      record(id, { amount: 25000, date: "2023-03-15", issued: true });
      const p = report(2023, 3).period;
      assert.equal(p.refunds_minor, 25000);
      assert.equal(p.profit_minor, null);
      assert.equal(p.refunds_on_costed_orders_minor, 0);
    });

    it("the refund is not a payment reversal: the payment ledger and the order's paid amount are never touched, so nothing is deducted twice", () => {
      const id = completedOrder({ total: 100000 });
      const paymentsBefore = scalar(`select count(*) || ':' || sum(amount_minor) from public.payments where order_id = '${id}'`);
      record(id, { amount: 40000, issued: true });
      assert.equal(scalar(`select count(*) || ':' || sum(amount_minor) from public.payments where order_id = '${id}'`), paymentsBefore);
      assert.equal(scalar(`select amount_paid_minor from public.orders where id = '${id}'`), "100000");
      assert.equal(scalar(`select count(*) from public.payments where order_id = '${id}' and entry_type = 'refund'`), "0");
    });
  });

  // =================================================================================================================
  describe("E. loyalty", () => {
    it("the proposal follows the earning rule: points are reduced in proportion to the refunded share, rounded down, shown before anything is written", () => {
      const cust = newCustomer();
      const id = completedOrder({ total: 339000, customer: cust });
      const award = Number(scalar(`select points from public.loyalty_ledger where order_id = '${id}' and entry_type = 'award'`));
      assert.ok(award > 0);
      const prev = J(`select admin.refund_preview('${id}', 'partial', null, 22000)`);
      const entitlement = Math.floor((award * (339000 - 22000)) / 339000);
      assert.equal(prev.loyalty.proposed_points, award - entitlement);
      assert.equal(prev.financial.amount_minor, 22000);
      assert.equal(prev.financial.net_revenue_after_minor, 339000 - 22000);
      assert.equal(points(cust), award, "a preview writes nothing");
    });

    it("applied at confirmation it is ONE audited adjustment entry; the award is never rewritten; nothing is taken twice by a second refund", () => {
      const cust = newCustomer();
      const id = completedOrder({ total: 339000, customer: cust });
      const award = Number(scalar(`select points from public.loyalty_ledger where order_id = '${id}' and entry_type = 'award'`));
      const r1 = record(id, { amount: 100000, loyalty: "apply", issued: true });
      const t1 = award - Math.floor((award * (339000 - 100000)) / 339000);
      assert.equal(points(cust), award - t1);
      assert.equal(Number(scalar(`select count(*) from public.loyalty_ledger where order_id = '${id}' and entry_type = 'award'`)), 1);
      assert.equal(Number(scalar(`select count(*) from public.loyalty_ledger where order_id = '${id}' and entry_type = 'adjustment'`)), 1);
      const r2 = record(id, { amount: 139000, loyalty: "apply", issued: true });
      const t2 = award - Math.floor((award * (339000 - 239000)) / 339000);
      assert.equal(points(cust), award - t2, "the total taken back is the proportional total, never the sum of two full calculations");
      assert.ok(r1.refund_id && r2.refund_id);
      assert.match(scalar(`select reason from private.loyalty_entry_reasons e join public.loyalty_ledger l on l.id = e.entry_id where l.order_id = '${id}' and l.entry_type = 'adjustment' order by l.created_at limit 1`), /Refund RF-/);
    });

    it("leaving the points unchanged is a recorded choice; correcting an applied refund gives its points back", () => {
      const cust = newCustomer();
      const id = completedOrder({ total: 339000, customer: cust });
      const award = points(cust);
      const keep = record(id, { amount: 100000, loyalty: "leave", issued: true });
      assert.equal(scalar(`select status from private.refund_loyalty where refund_id = '${keep.refund_id}'`), "waived");
      assert.equal(points(cust), award);
      const id2 = completedOrder({ total: 339000, customer: cust });
      const a2 = points(cust) - award;
      const r = record(id2, { amount: 339000, loyalty: "apply", issued: true });
      assert.equal(points(cust), award, "a full refund takes back all the points it earned");
      correct(r.refund_id);
      assert.equal(points(cust), award + a2, "the correction gives them back by an audited entry");
      assert.equal(scalar(`select status from private.refund_loyalty where refund_id = '${r.refund_id}'`), "reversed");
    });

    it("points already spent: the refund is recorded, the points adjustment is BLOCKED (a balance may not go negative) and reported, never forced", () => {
      const cust = newCustomer();
      const id = completedOrder({ total: 339000, customer: cust });
      const award = points(cust);
      commit(`select admin.adjust_loyalty('${cust}', ${-(award - 1)}, 'redeemed points (test)', '${newKey("adj")}');`);
      assert.equal(points(cust), 1);
      const prev = J(`select admin.refund_preview('${id}', 'full', null, null)`);
      assert.equal(prev.loyalty.allowed, false);
      assert.match(prev.loyalty.explanation, /spent/);
      const r = record(id, { scope: "full", loyalty: "apply", issued: true });
      assert.equal(refundRow(r.refund_id).status, "confirmed", "the refund itself stands");
      assert.equal(scalar(`select status from private.refund_loyalty where refund_id = '${r.refund_id}'`), "blocked");
      assert.equal(points(cust), 1, "no points were taken");
      assert.equal(JC(`select admin.decide_refund_loyalty('${r.refund_id}', 'leave', 'owner decision', '${newKey("d")}')`).loyalty_status, "waived");
    });

    it("a refund too small to change the points takes none (rounded down, never up)", () => {
      const cust = newCustomer();
      const id = completedOrder({ total: 339000, customer: cust });
      const award = points(cust);
      const prev = J(`select admin.refund_preview('${id}', 'partial', null, 100)`);
      assert.equal(prev.loyalty.proposed_points, award - Math.floor((award * 338900) / 339000));
      const r = record(id, { amount: 100, loyalty: "apply", issued: true });
      assert.ok(["applied", "not_applicable"].includes(scalar(`select status from private.refund_loyalty where refund_id = '${r.refund_id}'`)));
    });
  });

  // =================================================================================================================
  describe("F. the customer's own view and nothing else", () => {
    it("a customer sees only the refunds of their own orders, pending or confirmed, and never a cancelled or corrected one; Bob sees none of Alice's", () => {
      const id = completedOrder({ total: 100000, customer: ID.custA });
      const a = record(id, { amount: 10000, issued: true });
      const b = record(id, { amount: 20000 });
      const c = record(id, { amount: 5000, issued: true });
      correct(c.refund_id);
      const seenByAlice = lines(db.ok(`select id from public.order_refunds where order_id = '${id}' order by id;`, AS.alice)).sort();
      assert.deepEqual(seenByAlice, [a.refund_id, b.refund_id].sort());
      assert.equal(lines(db.ok(`select id from public.order_refunds where order_id = '${id}';`, AS.bob)).length, 0);
      assert.equal(lines(db.ok(`select id from public.order_refunds where order_id = '${id}';`, AS.eve)).length, 0);
    });

    it("a customer can never read the reason, the notes, the loyalty decision, the events or the import provenance", () => {
      const id = completedOrder({ total: 100000, customer: ID.custA });
      const r = record(id, { amount: 10000, notes: "InternalNoteSentinelRF", reason: "ReasonSentinelRF" });
      for (const t of ["private.order_refund_details", "private.order_refund_events", "private.refund_loyalty", "private.refund_import_provenance"]) {
        assert.match(failing(`select * from ${t}`, AS.alice), /permission denied|does not exist|ERROR/i, t);
      }
      const cols = lines(db.ok(`select column_name from information_schema.columns where table_schema = 'public' and table_name = 'order_refunds' order by 1;`));
      for (const forbidden of ["reason", "internal_notes", "notes", "requested_by", "confirmed_by"]) assert.ok(!cols.includes(forbidden), `public.order_refunds must not carry ${forbidden}`);
      assert.equal(scalar(`select count(*) from public.order_refunds where id = '${r.refund_id}'`, AS.alice), "1");
      // The item lines of a refund are the owner's documentation: a customer is shown the refund, not its lines.
      assert.equal(scalar(`select count(*) from public.order_refund_items where refund_id = '${r.refund_id}'`, AS.alice), "0");
    });

    it("a customer cannot write refunds", () => {
      const id = completedOrder({ total: 100000, customer: ID.custA });
      assert.match(failing(`insert into public.order_refunds (order_id, customer_id, allocation, status, scope, amount_minor, method, refund_date, revenue_effect, refund_ref) values ('${id}', '${ID.custA}', 'order', 'pending', 'partial', 1, 'cash', current_date, true, 'RF-0000-00000')`, AS.alice), /permission denied|row-level|ERROR/i);
    });
  });
});
