// PLAT-0018: the calculated deposit is a RECOMMENDATION. Staff record whatever was actually received (below, equal to or above it) and decide when the deposit is sufficiently paid;
// the move to Deposit confirmed (and every move after it) is no longer refused because the recorded payments are below the recommended amount. A real PostgreSQL with the real
// migrations and synthetic data (nothing hosted). The money rules stay: any payment is the exact amount received, never rounded, never turned into a discount, never more than the
// net payable, never on a cancelled order; the balance is always worked out from the real payments; changing a status creates no payment.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { findPgBin } from "./harness.mjs";
import { AS, ID, startDatabase } from "./fixtures.mjs";
import { ROOT } from "./support/browser.mjs";

const haveServer = Boolean(findPgBin());
if (!haveServer && process.env.M1_REQUIRE_PG === "1") throw new Error("M1_REQUIRE_PG=1 but no PostgreSQL server programs were found (set PG_BIN)");
const suite = haveServer ? describe : describe.skip;
const TOTAL = 339000; // QAR 3,390.00: a 25 % deposit of QAR 847.50 (the owner's example)
const RECOMMENDED = 84750;

suite("flexible deposit confirmation (PLAT-0018)", () => {
  let db;
  before(() => {
    db = startDatabase({ schedule: "confirmed" });
  });
  after(() => db?.stop());
  const one = (script, who = AS.olivia) => {
    const r = db.cluster.psql(`begin;\n${who}\\pset tuples_only on\n\\pset format unaligned\n${script}\ncommit;`);
    assert.ok(r.ok, r.err);
    return (r.out.trim().split("\n").filter((l) => l && l !== "BEGIN" && l !== "COMMIT").pop() ?? "").trim();
  };
  const denied = (script, who, pattern = /ERROR/) => {
    const r = db.cluster.psql(`begin;\n${who}${script}\nrollback;`);
    assert.ok(!r.ok, `expected an error, got: ${r.out}`);
    assert.match(r.err, pattern);
  };
  const scalar = (sql) => one(sql, AS.superuser);
  const json = (sql, who = AS.olivia) => JSON.parse(one(sql, who));
  let seq = 0;
  const newOrder = (total = TOTAL) => one(`select admin.create_simple_order('${ID.custA}', 'component', 'Gaming PC ${++seq}', 1, ${total}, 'flex-${seq}-key', (admin.preview_deposit(${total}) ->> 'amount_minor')::bigint);`);
  const awaiting = (total = TOTAL) => {
    const id = newOrder(total);
    one(`select admin.transition_order('${id}', 'awaiting_deposit');`);
    return id;
  };
  const pay = (id, amount, who = AS.olivia) => one(`select admin.record_payment('${id}', 'deposit', ${amount}, 'cash');`, who);
  const state = (id) => json(`select jsonb_build_object('status', status, 'total', total_minor, 'net', net_payable_minor, 'recommended', deposit_required_minor, 'paid', amount_paid_minor, 'balance', balance_due_minor)::text from public.orders where id = '${id}';`, AS.superuser);
  const payments = (id) => scalar(`select count(*) || ':' || coalesce(sum(amount_minor), 0) from public.payments where order_id = '${id}';`);
  const move = (id, to, who = AS.olivia) => one(`select admin.transition_order('${id}', '${to}');`, who);
  const ladder = ["order_confirmed", "live_tracking"];

  it("the recommended deposit is still the calculated percentage: QAR 3,390 recommends QAR 847.50 (25 %)", () => {
    const id = awaiting();
    assert.equal(state(id).recommended, RECOMMENDED);
    assert.equal(json(`select admin.preview_deposit(${TOTAL})::text;`).amount_minor, RECOMMENDED);
  });

  for (const [label, received, balance] of [
    ["below the recommendation (QAR 840 of QAR 847.50)", 84000, 255000],
    ["equal to the recommendation (QAR 847.50)", 84750, 254250],
    ["above the recommendation (QAR 900)", 90000, 249000],
    ["nothing recorded yet (the staff still decide)", 0, TOTAL],
  ]) {
    it(`${label}: recorded exactly, the deposit can be confirmed, the order moves on, and the balance is worked out from what was received`, () => {
      const id = awaiting();
      if (received > 0) pay(id, received);
      assert.deepEqual([state(id).paid, state(id).balance], [received, balance]);
      move(id, "deposit_received");
      for (const to of ladder) move(id, to);
      const s = state(id);
      assert.equal(s.status, "live_tracking");
      assert.equal(s.paid, received, "never rounded or adjusted to the recommendation");
      assert.equal(s.balance, balance, "the outstanding balance follows the real payments");
      assert.equal(s.net, TOTAL, "a shortfall is never turned into a discount");
      assert.equal(payments(id), received > 0 ? `1:${received}` : "0:0", "changing the status invented no payment");
      assert.equal(scalar(`select count(*) from public.orders where id = '${id}' and discount_minor <> 0;`), "0");
    });
  }

  it("the next-step list never offers the deposit as a reason a move is blocked", () => {
    const id = awaiting();
    pay(id, 84000);
    const nexts = json(`select (admin.get_order('${id}') -> 'next_statuses')::text;`, AS.sam);
    const dep = nexts.find((n) => n.code === "deposit_received");
    assert.ok(dep, "Deposit confirmed is offered");
    assert.equal(dep.blocked_reason, null);
  });

  it("top-ups after confirmation, and a reversed payment, keep the balance exact", () => {
    const id = awaiting();
    pay(id, 84000);
    move(id, "deposit_received");
    one(`select admin.record_payment('${id}', 'balance', 100000, 'cash');`);
    assert.deepEqual([state(id).paid, state(id).balance], [184000, 155000]);
    const pid = scalar(`select id from public.payments where order_id = '${id}' and amount_minor = 100000 and entry_type = 'payment';`);
    one(`select admin.reverse_payment('${pid}', 'entered twice');`);
    assert.deepEqual([state(id).paid, state(id).balance], [84000, 255000]);
    move(id, "order_confirmed"); // still the staff's decision
    assert.equal(state(id).status, "order_confirmed");
  });

  it("payment validation is unchanged: zero, negative, future, over the net payable and cancelled orders are refused and record nothing", () => {
    const id = awaiting();
    pay(id, 84000);
    const before = payments(id);
    denied(`select admin.record_payment('${id}', 'deposit', 0, 'cash');`, AS.olivia, /greater than zero/);
    denied(`select admin.record_payment('${id}', 'deposit', -500, 'cash');`, AS.olivia, /greater than zero/);
    denied(`select admin.record_payment('${id}', 'deposit', 1000, 'cash', now() + interval '3 days');`, AS.olivia, /future/);
    denied(`select admin.record_payment('${id}', 'balance', ${TOTAL}, 'cash');`, AS.olivia, /exceed/);
    assert.equal(payments(id), before);
    const c = awaiting();
    move(c, "cancelled");
    denied(`select admin.record_payment('${c}', 'deposit', 100, 'cash');`, AS.olivia, /cancelled order cannot receive a payment/);
  });

  it("authorization is unchanged: customers, anonymous callers and staff without the permission cannot confirm a deposit or record a payment", () => {
    const id = awaiting();
    pay(id, 84000);
    denied(`select admin.transition_order('${id}', 'deposit_received');`, AS.alice, /permission denied/);
    denied(`select admin.transition_order('${id}', 'deposit_received');`, AS.anon, /permission denied/);
    denied(`select admin.record_payment('${id}', 'deposit', 100, 'cash');`, AS.alice, /permission denied/);
    denied(`select admin.record_payment('${id}', 'deposit', 100, 'cash');`, AS.sam, /permission denied: payments\.record/);
    assert.equal(state(id).status, "awaiting_deposit");
    denied(`update public.orders set status = 'deposit_received' where id = '${id}';`, AS.superuser, /only be changed through the staff functions/);
    // the other transition safeguards remain: the workflow's own moves, and a move that is not in the rules
    denied(`select admin.transition_order('${id}', 'live_tracking');`, AS.olivia, /cannot move from awaiting_deposit/);
  });

  it("an order is still held to 'paid in full' where the owner has set that rule (the deposit rule was the only one removed)", () => {
    const id = awaiting();
    pay(id, 84000);
    move(id, "deposit_received");
    try {
      one(`select admin.set_policy('orders.full_payment', '{"required_before_status": "live_tracking"}', 'unconfirmed_default', 'PLAT-0018 test');`);
      move(id, "order_confirmed");
      denied(`select admin.transition_order('${id}', 'live_tracking');`, AS.olivia, /must be paid in full before live_tracking/);
      one(`select admin.record_payment('${id}', 'balance', ${TOTAL - 84000}, 'cash');`);
      move(id, "live_tracking");
      assert.deepEqual([state(id).status, state(id).balance], ["live_tracking", 0]);
    } finally {
      one(`select admin.set_policy('orders.full_payment', '{"required_before_status": null}', 'unconfirmed_default', 'PLAT-0018 test restore');`);
    }
  });

  it("the staff and customer screens say 'Recommended deposit' and warn, without blocking, about a shortfall", () => {
    const read = (rel) => readFileSync(join(ROOT, rel), "utf8");
    const order = read("src/app/admin/orders/[id]/page.tsx");
    assert.match(order, /Recommended deposit/);
    assert.match(order, /data-testid="deposit-shortfall-note"[\s\S]*does not stop you confirming the deposit/);
    assert.match(read("src/components/admin/forms.tsx"), /label="Recommended deposit"/);
    assert.match(read("src/components/admin/finance.tsx"), /label: "Recommended deposit"/);
    assert.match(read("src/components/account/dashboard.tsx"), /Recommended deposit/);
    for (const rel of ["src/app/admin/orders/[id]/page.tsx", "src/components/admin/forms.tsx", "src/components/admin/finance.tsx", "src/components/account/dashboard.tsx", "src/app/account/orders/[ref]/page.tsx", "src/app/account/payments/page.tsx", "src/components/account/orders-table.tsx"]) {
      assert.doesNotMatch(read(rel), /Deposit required|Required deposit|The deposit is not fully paid yet|"Deposit still to pay|>Deposit still to pay/, `${rel} uses the recommended-deposit wording`);
    }
    // the warning never asks for an override, a reason, a second factor or an approval
    assert.doesNotMatch(order.slice(order.indexOf("deposit-shortfall-note") - 200, order.indexOf("deposit-shortfall-note") + 700), /override|approve|MFA|reason/i);
  });

  it("the migration changes one function, and its rollback restores the earlier refusal exactly", () => {
    const sql = readFileSync(join(ROOT, "supabase/release/flexible_deposit_rollback.sql"), "utf8");
    const id = awaiting();
    pay(id, 84000);
    const live = db.cluster.psql(`begin;\n${AS.superuser}${sql}\n${AS.olivia}select admin.transition_order('${id}', 'deposit_received');\nrollback;`);
    assert.ok(!live.ok && /deposit has not been fully paid \(84000 of 84750/.test(live.err), `after the rollback the earlier rule is back: ${live.err}`);
    assert.equal(state(id).status, "awaiting_deposit", "the rollback was inside a rolled-back transaction here: nothing changed");
    move(id, "deposit_received");
    assert.equal(state(id).status, "deposit_received");
  });
});
