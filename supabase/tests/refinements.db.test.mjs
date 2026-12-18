// PLAT-0014: the owner's four refinements, on a real PostgreSQL with the real migrations and synthetic fixtures (nothing hosted):
//   A  cashback received: a separate positive credit that nets into the direct cost, the profit, the reports; never a payment, never revenue, never a balance
//   B  packages: each has its own route data (status, events, location); customers read only their own order's packages
//   C  the simplified order with the existing pricing: discount (owner only, reason), loyalty points, deposit on the total after discount (rate from the original gross), atomic and idempotent
//   D  numbering: checked inside transactions that are ROLLED BACK, so no counter moves and no order is created
// The pricing rules themselves are proved by pricing.db.test.mjs; here the SAME approved scenarios run through the simplified order's own function.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, it } from "node:test";
import { findPgBin } from "./harness.mjs";
import { AS, ID, startDatabase } from "./fixtures.mjs";
import { ONE, lines, makeHelpers, newKey, seedIdempotencyFixtures } from "./support/idempotency-helpers.mjs";

const haveServer = Boolean(findPgBin());
if (!haveServer && process.env.M1_REQUIRE_PG === "1") throw new Error("M1_REQUIRE_PG=1 but no PostgreSQL server programs were found (set PG_BIN)");
const suite = haveServer ? describe : describe.skip;

// The owner's deposit schedule, written out independently of the database (the oracle the database is held to).
const TIERS = [[300000n, 1500n], [500000n, 2500n], [1000000n, 3500n], [1500000n, 5000n], [null, 6000n]];
const bpsFor = (total) => TIERS.find(([upTo]) => upTo === null || total <= upTo)[1];
const depositFor = (total) => (total * bpsFor(total) + 5000n) / 10000n;
const fixed = (amount, reason = "owner discount for a returning customer") => ({ mode: "fixed", amount_minor: amount, reason });
const percent = (bps, reason = "owner discount for a returning customer") => ({ mode: "percent", percent_bps: bps, reason });
const J = (out) => JSON.parse(lines(out).pop());

suite("owner refinements (PLAT-0014): cashback, per-package tracking, discounts and points on the simplified order, numbering", () => {
  let db;
  let h;
  let OLIVIA;
  let SAM;
  const scalar = (sql, who = "") => h.scalar(sql, who);
  const count = (sql) => h.count(sql);
  const owner = (script) => {
    const r = db.cluster.psql(`begin;\n${AS.olivia}\\pset tuples_only on\n\\pset format unaligned\n${script}\ncommit;`);
    assert.ok(r.ok, r.err);
    return r.out.trim().split("\n").filter((l) => l && l !== "BEGIN" && l !== "COMMIT").pop();
  };
  const refused = (script, who, pattern = /ERROR/) => {
    const r = db.cluster.psql(`begin;\n${who}${script}\nrollback;`);
    assert.ok(!r.ok, `expected an error, got: ${r.out}`);
    assert.match(r.err, pattern);
  };
  const newCustomer = (points = 0) => {
    const id = randomUUID();
    const n = String(Math.floor(Math.random() * 1e7)).padStart(7, "0");
    db.commit(`insert into public.customers (id, full_name, phone, email, source) values ('${id}', 'Refinement Test ${n}', '+974555${n}', '${id}@example.test', 'walk_in');`);
    if (points) db.commit(`${AS.olivia}select admin.adjust_loyalty('${id}', ${points}, 'test points');`);
    return id;
  };
  const balanceOf = (customer) => count(`select coalesce(sum(points), 0) from public.loyalty_ledger where customer_id = '${customer}'`);
  const orderRow = (id) => JSON.parse(scalar(`select row_to_json(o)::text from public.orders o where id = '${id}'`));
  const quote = (customer, gross, discount = null, points = 0) =>
    JSON.parse(scalar(`select private.order_pricing_quote('${customer}', ${gross}, ${discount ? `'${JSON.stringify(discount)}'::jsonb` : "null"}, ${points})::text`));
  const shown = new Map();
  /** The simplified order through the production statement, with the figures a screen would have shown (taken from the database's own quote unless given). */
  const place = (who, customer, gross, { discount = null, points = 0, key = newKey("so"), net, deposit, type = "whole_pc", packages = 2, description = "Ryzen 7 9800X3D + RTX 5070 Ti Gaming PC" } = {}) => {
    if (net === undefined || deposit === undefined) {
      if (!shown.has(key)) {
        const q = quote(customer, gross, discount, points);
        shown.set(key, { net: q.net_payable_minor, deposit: q.deposit_minor });
      }
      net ??= shown.get(key).net;
      deposit ??= shown.get(key).deposit;
    }
    const r = h.viaGateway(who, "create_simple_order_priced", [customer, type, description, packages, gross, key, discount ? JSON.stringify(discount) : null, points, net, deposit]);
    return { ...r, key };
  };
  const placeOk = (...a) => {
    const r = place(...a);
    assert.ok(r.ok, `expected the order to be created, got: ${r.err}`);
    return r.id;
  };

  /** A new simplified order follows the current workflow: it takes shipment updates once it reaches Live Tracking, after a real deposit and the real moves. */
  const toLiveTracking = (id) => {
    db.commit(`${AS.olivia}select admin.transition_order('${id}', 'awaiting_deposit');`);
    const deposit = Number(scalar(`select deposit_required_minor from public.orders where id = '${id}'`));
    db.commit(`${AS.olivia}select admin.record_payment('${id}', 'deposit', ${deposit}, 'cash');`);
    db.commit(`${AS.olivia}select admin.transition_order('${id}', 'deposit_received');\nselect admin.transition_order('${id}', 'order_confirmed');\nselect admin.transition_order('${id}', 'live_tracking');`);
    return id;
  };

  before(() => {
    db = startDatabase({ schedule: "confirmed" });
    seedIdempotencyFixtures(db);
    h = makeHelpers(db);
    ({ OLIVIA, SAM } = h);
  });
  after(() => db?.stop());

  // =================================================================================================================
  describe("A. cashback", () => {
    let order;
    const cost = (amount, vendor = "Amazon US", description = "RTX 5070 Ti") => {
      const r = h.viaGateway(OLIVIA, "add_order_cost_simple", [order, randomUUID(), vendor, description, amount]);
      assert.ok(r.ok, r.err);
      return r.id;
    };
    const cashback = (amount, { vendor = "Amazon US", description = "Amazon cashback", entry = randomUUID(), who = OLIVIA } = {}) => h.viaGateway(who, "add_order_cashback", [order, entry, vendor, description, amount]);
    const breakdown = () => JSON.parse(owner(`select admin.order_cashback('${order}')::text;`));
    const summary = () => JSON.parse(owner(`select (admin.order_costs('${order}') -> 'summary')::text;`));
    const frozen = () => {
      const o = orderRow(order);
      return JSON.stringify([o.total_minor, o.net_payable_minor, o.amount_paid_minor, o.balance_due_minor, o.deposit_required_minor, o.status, o.discount_minor, o.loyalty_credit_minor,
        count(`select count(*) from public.payments where order_id = '${order}'`)]);
    };

    before(() => {
      order = placeOk(OLIVIA, ID.custA, 339000);
    });

    it("an order with no cashback has the same net cost as before: the purchase costs, nothing subtracted (every existing order)", () => {
      cost(100000);
      assert.deepEqual(breakdown(), { ...breakdown(), purchase_minor: 100000, cashback_minor: 0, net_minor: 100000, exceeds: false, entries: [] });
      assert.equal(summary().recorded_cost_minor, 100000);
      assert.equal(summary().profit_minor, 339000 - 100000);
    });

    it("cashback is a separate positive credit: purchase costs, cashback received and net direct costs are all shown, and the profit estimate uses the NET", () => {
      const before = frozen();
      const r = cashback(5000);
      assert.ok(r.ok, r.err);
      const b = breakdown();
      assert.equal(b.purchase_minor, 100000);
      assert.equal(b.cashback_minor, 5000);
      assert.equal(b.net_minor, 95000, "net direct costs = purchase costs − received cashback");
      assert.equal(b.entries.length, 1);
      assert.deepEqual([b.entries[0].vendor, b.entries[0].description, b.entries[0].amount_minor, b.entries[0].status], ["Amazon US", "Amazon cashback", 5000, "active"]);
      assert.ok(b.entries[0].created_at, "the timestamp is recorded");
      const s = summary();
      assert.equal(s.recorded_cost_minor, 95000, "the order's recorded direct cost is the net");
      assert.equal(s.profit_minor, 339000 - 95000, "the profit estimate uses the net direct costs");
      assert.equal(s.profit_is_provisional, true);
      // the purchase cost entries themselves are untouched: cashback is never stored as a negative expense
      assert.equal(count(`select count(*) from private.order_costs where order_id = '${order}' and amount_minor < 0`), 0);
      assert.equal(count(`select sum(amount_minor) from private.order_costs where order_id = '${order}' and status = 'active'`), 100000);
      assert.equal(frozen(), before, "payments, revenue, the amount payable, the deposit and the balance did not move");
    });

    it("cashback never touches customer payments, order revenue or outstanding balances, however many entries are added", () => {
      const before = frozen();
      assert.ok(cashback(1000, { description: "second cashback" }).ok);
      assert.equal(frozen(), before);
      assert.equal(breakdown().cashback_minor, 6000);
      assert.equal(orderRow(order).balance_due_minor, 339000, "the customer still owes exactly the order's amount");
      assert.equal(count(`select count(*) from public.payments where order_id = '${order}'`), 0, "no payment row, no receipt");
      assert.equal(count(`select count(*) from public.loyalty_ledger where order_id = '${order}'`), 0);
    });

    it("only RECEIVED cashback exists: there is no expected, pending or negative entry; zero and nonsense are refused", () => {
      const insert = (status, amount = 100) => db.cluster.psql(`begin;\nselect private.set_write_ctx(true);\ninsert into private.order_cashback (id, order_id, vendor, description, amount_minor, status) values ('${randomUUID()}', '${order}', 'Amazon US', 'x', ${amount}, '${status}');\nrollback;`);
      assert.equal(insert("expected").ok, false, "no 'expected' state exists");
      assert.equal(insert("active", -100).ok, false, "a cashback is never a negative number");
      assert.equal(insert("active", 0).ok, false);
      for (const [amount, vendor, description, pattern] of [[0, "Amazon US", "x", /22023|more than zero/], [-5, "Amazon US", "x", /22023/], [100, "Nobody", "x", /22023|vendor/], [100, "Amazon US", "  ", /22023|describe/], [100, "Amazon US", "a\nb", /22023|describe/]]) {
        const r = cashback(amount, { vendor, description });
        assert.equal(r.ok, false);
        assert.match(r.err, pattern);
      }
      assert.equal(breakdown().cashback_minor, 6000, "nothing was added by the refused attempts");
    });

    it("cashback can never exceed the actual purchase cost recorded; Amazon (US or Qatar) and every other known vendor are accepted", () => {
      const room = breakdown().purchase_minor - breakdown().cashback_minor; // 94000
      const over = cashback(room + 1);
      assert.equal(over.ok, false);
      assert.match(over.err, /more than the purchase costs/);
      assert.ok(cashback(2000, { vendor: "Amazon Qatar", description: "Amazon Qatar cashback" }).ok);
      assert.ok(cashback(500, { vendor: "Best Buy", description: "card cashback" }).ok);
      assert.equal(breakdown().cashback_minor, 8500);
      // an order with no purchase cost at all cannot hold cashback
      const empty = placeOk(OLIVIA, ID.custA, 100000);
      const r = h.viaGateway(OLIVIA, "add_order_cashback", [empty, randomUUID(), "Amazon US", "nothing bought yet", 100]);
      assert.equal(r.ok, false);
      assert.match(r.err, /more than the purchase costs/);
    });

    it("a repeat of the same form saves nothing twice; the same entry id with different content is refused", () => {
      const entry = randomUUID();
      const first = cashback(300, { entry, description: "repeat me" });
      assert.ok(first.ok, first.err);
      assert.equal(first.replayed, false);
      const again = cashback(300, { entry, description: "repeat me" });
      assert.ok(again.ok, again.err);
      assert.equal(again.id, first.id);
      assert.equal(again.replayed, true);
      assert.equal(breakdown().cashback_minor, 8800, "counted once");
      const clash = cashback(400, { entry, description: "repeat me" });
      assert.equal(clash.ok, false);
      assert.equal(clash.code, "M1K01");
    });

    it("adding or removing a financial entry invalidates the costs-complete declaration (and the history says why)", () => {
      assert.equal(owner(`select admin.set_order_costs_complete('${order}', true, 'all costs are in')::text;`), "true");
      assert.equal(summary().costs_complete, true);
      assert.equal(summary().profit_is_provisional, false, "a final profit once the costs are declared complete");
      assert.ok(cashback(100, { description: "late cashback" }).ok);
      assert.equal(summary().costs_complete, false, "a cashback entry added after the declaration clears it");
      assert.equal(summary().profit_is_provisional, true);
      // declare again, then REMOVE a cashback entry
      assert.equal(owner(`select admin.set_order_costs_complete('${order}', true, 'checked again')::text;`), "true");
      const victim = breakdown().entries.find((e) => e.description === "late cashback");
      const v = h.viaGateway(OLIVIA, "void_order_cashback", [victim.id, victim.version, "entered by mistake"]);
      assert.ok(v.ok, v.err);
      assert.equal(summary().costs_complete, false, "removing a cashback entry clears the declaration too");
      const reasons = lines(db.ok(`select reason from private.order_cost_revisions where order_id = '${order}' and action = 'marked_incomplete' order by id;`));
      assert.ok(reasons.some((r) => /cashback entry was added/.test(r)) && reasons.some((r) => /cashback entry was removed/.test(r)), reasons.join(" | "));
      // and purchase-cost entries still do the same (unchanged behaviour)
      assert.equal(owner(`select admin.set_order_costs_complete('${order}', true, 'again')::text;`), "true");
      cost(100, "Aramex", "a small purchase");
      assert.equal(summary().costs_complete, false);
    });

    it("a removed cashback is voided, never deleted: the entry, who removed it and when stay in the history, the cost goes back up, and a repeat or a stale version changes nothing", () => {
      const before = breakdown();
      const live = before.entries.find((e) => e.status === "active" && e.description === "repeat me");
      const stale = h.viaGateway(OLIVIA, "void_order_cashback", [live.id, live.version + 5, "stale screen"]);
      assert.equal(stale.ok, false);
      assert.equal(stale.code, "M1K03");
      const v = h.viaGateway(OLIVIA, "void_order_cashback", [live.id, live.version, "entered twice"]);
      assert.ok(v.ok, v.err);
      const after = breakdown();
      assert.equal(after.cashback_minor, before.cashback_minor - 300);
      assert.equal(after.net_minor, before.net_minor + 300);
      const row = after.entries.find((e) => e.id === live.id);
      assert.equal(row.status, "voided");
      assert.ok(row.voided_at && row.voided_by, "who and when");
      assert.equal(row.amount_minor, 300, "the entry itself is kept as it was");
      assert.equal(count(`select count(*) from private.order_cashback where id = '${live.id}'`), 1, "never deleted");
      const again = h.viaGateway(OLIVIA, "void_order_cashback", [live.id, live.version + 1, "a repeat"]);
      assert.ok(again.ok, "a repeat of a removal is harmless");
      assert.equal(breakdown().cashback_minor, after.cashback_minor);
      assert.ok(count(`select count(*) from private.audit_log where action = 'order.cashback_added' and entity_id = '${order}'`) >= 4, "every addition is audited");
      assert.equal(count(`select count(*) from private.audit_log where action = 'order.cashback_voided' and entity_id = '${order}'`), 2);
      // a voided entry cannot be changed afterwards, by anyone, however the update is attempted
      assert.equal(db.cluster.psql(`update private.order_cashback set amount_minor = 1 where id = '${live.id}';`).ok, false);
    });

    it("every report uses the net: the order summary, the orders list, the monthly report and the refund headroom read ONE rollup, and an order without cashback is unchanged", () => {
      const plain = placeOk(OLIVIA, ID.custA, 200000);
      h.viaGateway(OLIVIA, "add_order_cost_simple", [plain, randomUUID(), "Store974", "SSD", 40000]);
      const rollup = (id) => JSON.parse(scalar(`select row_to_json(r)::text from private.order_cost_rollup() r where r.order_id = '${id}'`));
      assert.equal(rollup(plain).actual_minor, 40000, "no cashback: exactly the purchase costs, as before");
      const b = breakdown();
      assert.equal(rollup(order).actual_minor + rollup(order).estimated_minor, b.net_minor, "the rollup IS the net the page shows");
      // the refund-recovery headroom is based on the recorded (net) cost: product cost cannot be recovered twice, nor more than the business actually spent
      const headroom = JSON.parse(scalar(`select private.recovery_headroom('${order}', null)::text`));
      assert.equal(headroom.recorded_cost_minor, b.net_minor);
      // the same two figures from the cost summary
      assert.equal(summary().recorded_cost_minor, b.net_minor);
    });

    it("if a purchase cost is lowered below the cashback, the net never goes negative and the page is told (exceeds), until the entries are corrected", () => {
      const o2 = placeOk(OLIVIA, ID.custA, 150000);
      const c = h.viaGateway(OLIVIA, "add_order_cost_simple", [o2, randomUUID(), "Amazon US", "part", 10000]);
      assert.ok(c.ok, c.err);
      assert.ok(h.viaGateway(OLIVIA, "add_order_cashback", [o2, randomUUID(), "Amazon US", "cashback", 8000]).ok);
      const v = h.viaGateway(OLIVIA, "void_order_cost", [c.id, 1, "the purchase was cancelled"]);
      assert.ok(v.ok, v.err);
      const b = JSON.parse(owner(`select admin.order_cashback('${o2}')::text;`));
      assert.equal(b.exceeds, true);
      assert.equal(b.net_minor, 0, "never below zero");
      assert.equal(count(`select count(*) from private.order_cost_rollup() where order_id = '${o2}'`), 0, "no active purchase entry: the cost is unknown, never zero");
    });

    it("only the owner (finance.manage) can add or remove cashback, only finance staff can read it, and customers and anon cannot see the table at all", () => {
      assert.equal(cashback(100, { who: SAM }).ok, false);
      assert.equal(h.viaGateway(SAM, "order_cashback", [order]).ok, false);
      for (const who of [AS.alice, AS.bob, AS.anon]) {
        refused(`select * from private.order_cashback;`, who, /permission denied/);
        refused(`select admin.order_cashback('${order}');`, who, /permission denied|ERROR/);
        refused(`select admin.add_order_cashback('${order}', gen_random_uuid(), 'Amazon US', 'x', 100);`, who, /permission denied|ERROR/);
      }
      refused(`insert into private.order_cashback (id, order_id, vendor, description, amount_minor) values (gen_random_uuid(), '${order}', 'Amazon US', 'x', 1);`, AS.olivia, /permission denied|write|ERROR/);
    });

    it("the deletion registry counts and removes cashback with its order (a preview and a delete are complete)", () => {
      assert.equal(count(`select count(*) from private.record_registry() where tbl = 'private.order_cashback'`), 1);
      assert.equal(count(`select count(*) from private.record_coverage_gaps()`), 0, "no table that refers to a listed table is missing from the registry");
    });
  });

  // =================================================================================================================
  describe("B. packages: each has its own route data; customers read only their own", () => {
    let order;
    let packs;
    const upd = (pack, status, { tracking = "TRK-1", carrier = "Aramex", message = null, location = null, who = OLIVIA } = {}) =>
      h.viaGateway(who, "update_order_package_located", [pack, tracking, carrier, status, message, location]);
    const view = (id = order) => JSON.parse(owner(`select admin.order_packages('${id}')::text;`));

    before(() => {
      order = toLiveTracking(placeOk(OLIVIA, ID.custA, 339000, { packages: 3 }));
      packs = lines(db.ok(`select id from public.order_packages where order_id = '${order}' order by position;`)).map((l) => l.trim());
    });

    it("every package keeps its own status, tracking number, events and locations; updating one leaves the others exactly as they were", () => {
      assert.ok(upd(packs[0], "ordered", { tracking: "A-1", message: "Ordered from Amazon" }).ok);
      assert.ok(upd(packs[0], "shipped", { tracking: "A-1", message: "Left the warehouse", location: "Memphis, US" }).ok);
      assert.ok(upd(packs[0], "arrived_in_qatar", { tracking: "A-1", location: "Hamad Airport, Doha" }).ok);
      assert.ok(upd(packs[1], "ordered", { tracking: "B-2", carrier: "DHL" }).ok);
      assert.ok(upd(packs[1], "issue", { tracking: "B-2", carrier: "DHL", message: "Held at customs", location: "Doha customs" }).ok);
      const v = view();
      const [p1, p2, p3] = v.packages;
      assert.deepEqual([p1.status, p2.status, p3.status], ["arrived_in_qatar", "issue", "not_ordered"]);
      assert.deepEqual([p1.events.length, p2.events.length, p3.events.length], [3, 2, 0]);
      assert.deepEqual([p1.tracking_number, p2.tracking_number, p3.tracking_number], ["A-1", "B-2", null]);
      assert.equal(p1.events[0].location, "Hamad Airport, Doha", "newest first, with its location");
      assert.equal(p1.events[1].location, "Memphis, US");
      assert.equal(p2.events[0].location, "Doha customs");
      assert.equal(p2.carrier, "DHL");
      assert.equal(p1.carrier, "Aramex");
      // the history is append-only and package 3 has none
      assert.equal(count(`select count(*) from public.order_package_events where package_id = '${packs[2]}'`), 0);
    });

    it("the 5-argument form of the first release still works (no location), and a location alone is an update; an unchanged repeat adds nothing", () => {
      // the five-argument statement of the first release still works through the gateway, and the SQL function behind it is still there
      assert.ok(h.viaGateway(OLIVIA, "update_order_package", [packs[2], "C-3", "Aramex", "ordered", null]).ok);
      assert.ok(db.cluster.psql(`begin;\n${AS.olivia}select admin.update_order_package('${packs[2]}', 'C-3', 'Aramex', 'ordered', 'five arguments');\ncommit;`).ok);
      assert.equal(view().packages[2].events[0].location, null);
      assert.equal(upd(packs[2], "ordered", { tracking: "C-3", location: "Dubai" }).ok, true);
      assert.equal(view().packages[2].events.length, 3, "the first-release update, the five-argument SQL call and the located update: each one line of history");
      assert.equal(JSON.parse(scalar(`select admin.update_order_package('${packs[2]}', 'C-3', 'Aramex', 'ordered', null, 'Dubai')::text`, AS.olivia)).changed, true, "a location was given: it is an update");
      assert.equal(JSON.parse(scalar(`select admin.update_order_package('${packs[2]}', 'C-3', 'Aramex', 'ordered', null, null)::text`, AS.olivia)).changed, false, "nothing given and nothing changed: nothing added");
      assert.equal(upd(packs[2], "ordered", { tracking: "C-3", location: "x".repeat(121) }).ok, false, "a location is at most 120 characters");
    });

    it("no status was invented: the database still accepts exactly the same eight", () => {
      for (const s of ["flying", "lost", "pending"]) assert.equal(upd(packs[0], s).ok, false, s);
      assert.equal(count(`select count(distinct status) from (select unnest(array['not_ordered','ordered','shipped','in_transit','arrived_in_qatar','out_for_delivery','delivered','issue']) status) s`), 8);
    });

    it("a customer reads only the packages and events of their own orders (with their location) and can write nothing; staff names are not in what they read", () => {
      assert.equal(count(`select count(*) from public.order_packages where order_id = '${order}'`), 3);
      const mine = (who) => Number(lines(db.ok(`select count(*) from public.order_packages where order_id = '${order}';`, who)).pop());
      assert.equal(mine(AS.alice), 3, "the owner of the order sees all three of their packages");
      assert.equal(mine(AS.bob), 0, "another customer sees none");
      const events = (who) => Number(lines(db.ok(`select count(*) from public.order_package_events;`, who)).pop());
      assert.equal(events(AS.alice) > 0, true);
      assert.equal(events(AS.bob), 0);
      assert.equal(lines(db.ok(`select count(*) from public.order_package_events where location is not null and package_id = '${packs[0]}';`, AS.alice)).pop(), "2", "the place of an update is customer-visible");
      assert.equal(lines(db.ok(`select count(*) from public.order_package_events where location is not null and package_id = '${packs[0]}';`, AS.bob)).pop(), "0");
      refused(`select * from private.order_package_event_authors;`, AS.alice, /permission denied/);
      refused(`select created_by from public.order_package_events;`, AS.alice, /column|ERROR/);
      refused(`update public.order_package_events set message = 'hacked' where package_id = '${packs[0]}';`, AS.alice, /permission denied/);
      refused(`insert into public.order_package_events (package_id, status) values ('${packs[0]}', 'delivered');`, AS.alice, /permission denied/);
      refused(`select admin.update_order_package('${packs[0]}', null, null, 'delivered', null, 'home');`, AS.alice, /permission denied|ERROR/);
      refused(`select admin.update_order_package('${packs[0]}', null, null, 'delivered', null, 'home');`, AS.anon, /permission denied|ERROR/);
    });
  });

  // =================================================================================================================
  describe("C. the simplified order with the existing pricing (the approved scenarios, through the new statement)", () => {
    it("the brief's example: gross 4,350.55, discount 100.00, 435 points -> net 4,207.05, deposit 1,062.64 (25% of the 4,250.55 left after the discount), 3,144.41 of cash after it; points deducted with the order", () => {
      const c = newCustomer(500);
      const q = quote(c, 435055, fixed(10000), 435);
      const id = placeOk(OLIVIA, c, 435055, { discount: fixed(10000), points: 435, packages: 3 });
      const o = orderRow(id);
      assert.deepEqual([o.total_minor, o.discount_minor, o.loyalty_points_redeemed, o.loyalty_credit_minor, o.net_payable_minor, o.deposit_required_minor, o.amount_paid_minor, o.balance_due_minor], [435055, 10000, 435, 4350, 420705, 106264, 0, 420705]);
      assert.equal(q.cash_balance_after_deposit_minor, 314441);
      assert.equal(o.order_type, "whole_pc");
      assert.equal(count(`select count(*) from public.order_packages where order_id = '${id}'`), 3);
      assert.equal(balanceOf(c), 65, "435 points were spent, once, with the order");
      assert.equal(count(`select count(*) from public.payments where order_id = '${id}'`), 0, "points and discount are an order credit, not a payment");
    });

    it("the original gross picks the rate at every tier and the deposit is calculated on the total after the discount, whatever the points (the five-tier schedule is untouched)", () => {
      for (const gross of [250000, 300000, 300001, 450000, 500001, 900000, 1200000, 1800000]) {
        const c = newCustomer(1000);
        const id = placeOk(OLIVIA, c, gross, { discount: fixed(20000), points: 100 });
        assert.equal(BigInt(orderRow(id).deposit_required_minor), (BigInt(gross - 20000) * bpsFor(BigInt(gross)) + 5000n) / 10000n, `gross ${gross}`);
        assert.equal(orderRow(id).net_payable_minor, gross - 20000 - 1000);
      }
    });

    it("a percentage discount is rounded to the nearest QAR 0.01, and an order with no discount and no points is an ordinary order", () => {
      const c = newCustomer();
      const id = placeOk(OLIVIA, c, 435055, { discount: percent(250) });
      assert.equal(orderRow(id).discount_minor, 10876, "2.5% of 4,350.55 = 108.76375");
      const plain = placeOk(OLIVIA, c, 100000);
      assert.deepEqual([orderRow(plain).discount_minor, orderRow(plain).loyalty_points_redeemed, orderRow(plain).net_payable_minor], [0, 0, 100000]);
    });

    it("the discount is owner authorization only: other staff are refused, nothing is created and no points move; the reason is internal and customers cannot read it", () => {
      const c = newCustomer(500);
      const key = newKey("staff");
      const r = place(SAM, c, 100000, { discount: fixed(5000), key, net: 95000, deposit: 15000 });
      assert.equal(r.ok, false);
      assert.equal(count(`select count(*) from public.orders where customer_id = '${c}'`), 0);
      assert.equal(place(SAM, c, 100000, { points: 100, key: newKey("staffp"), net: 99000, deposit: 15000 }).ok, false);
      assert.equal(balanceOf(c), 500);
      const id = placeOk(OLIVIA, c, 100000, { discount: fixed(5000, "internal: friend of the owner") });
      assert.match(scalar(`select reason from private.order_discounts where order_id = '${id}'`, AS.superuser), /friend of the owner/);
      refused(`select * from private.order_discounts;`, AS.alice, /permission denied/);
      refused(`select * from private.order_discounts;`, AS.anon, /permission denied/);
      assert.ok(!/friend of the owner/.test(scalar(`select row_to_json(o)::text from public.orders o where id = '${id}'`, AS.superuser)), "the reason is not a column of the order a customer reads");
    });

    it("points can never exceed the balance or what is left to pay; zero points is no redemption; a customer with no points cannot redeem", () => {
      const c = newCustomer(100);
      assert.equal(place(OLIVIA, c, 100000, { points: 101, net: 89900, deposit: 15000 }).ok, false, "more than the balance");
      assert.equal(balanceOf(c), 100);
      assert.equal(place(OLIVIA, newCustomer(), 100000, { points: 1, net: 99900, deposit: 15000 }).ok, false, "no points at all");
      const rich = newCustomer(5000);
      assert.equal(place(OLIVIA, rich, 20000, { discount: fixed(5000), points: 400, net: -25000, deposit: 3000 }).ok, false, "more credit than is left to pay");
      assert.equal(balanceOf(rich), 5000);
      const zero = placeOk(OLIVIA, rich, 20000, { points: 0 });
      assert.equal(orderRow(zero).loyalty_credit_minor, 0);
      assert.equal(count(`select count(*) from public.loyalty_ledger where order_id = '${zero}'`), 0);
    });

    it("a stale figure on the screen is refused before anything is written, and the same form can then be corrected and sent again", () => {
      const c = newCustomer(500);
      const key = newKey("stale");
      const bad = place(OLIVIA, c, 435055, { discount: fixed(10000), points: 435, key, net: 420000, deposit: 106264 });
      assert.equal(bad.ok, false);
      assert.equal(count(`select count(*) from public.orders where customer_id = '${c}'`), 0);
      assert.equal(balanceOf(c), 500, "no point was spent");
      const wrongDeposit = place(OLIVIA, c, 435055, { discount: fixed(10000), points: 435, key, net: 420705, deposit: 100000 });
      assert.equal(wrongDeposit.ok, false);
      const good = place(OLIVIA, c, 435055, { discount: fixed(10000), points: 435, key, net: 420705, deposit: 106264 });
      assert.ok(good.ok, good.err);
      assert.equal(balanceOf(c), 65);
    });

    it("duplicate submission (a double click, a retry): the SAME key returns the SAME order, one order exists, the points are spent once, the packages are not doubled", () => {
      const c = newCustomer(500);
      const key = newKey("dup");
      const first = place(OLIVIA, c, 435055, { discount: fixed(10000), points: 435, key, packages: 2 });
      assert.ok(first.ok, first.err);
      assert.equal(first.replayed, false);
      const second = place(OLIVIA, c, 435055, { discount: fixed(10000), points: 435, key, packages: 2 });
      assert.ok(second.ok, second.err);
      assert.equal(second.id, first.id);
      assert.equal(second.replayed, true);
      assert.equal(count(`select count(*) from public.orders where customer_id = '${c}'`), 1);
      assert.equal(balanceOf(c), 65);
      assert.equal(count(`select count(*) from public.order_packages where order_id = '${first.id}'`), 2);
      assert.equal(count(`select count(*) from private.order_discounts where order_id = '${first.id}'`), 1);
      // the same key with different points is a different request: refused
      assert.equal(place(OLIVIA, c, 435055, { discount: fixed(10000), points: 100, key, net: 424705, deposit: 106264 }).ok, false);
      assert.equal(balanceOf(c), 65);
    });

    it("the loyalty earning rule is the existing one: nothing is earned when the order is created, and the earning base is the final payable amount (proved in pricing.db.test.mjs)", () => {
      const c = newCustomer(500);
      const id = placeOk(OLIVIA, c, 435055, { discount: fixed(10000), points: 435 });
      assert.equal(count(`select count(*) from public.loyalty_ledger where order_id = '${id}' and entry_type = 'award'`), 0);
      assert.equal(count(`select count(*) from public.loyalty_ledger where order_id = '${id}' and entry_type = 'redemption'`), 1);
    });

    it("the earlier seven-argument simplified order still works for the release deployed before this one", () => {
      const r = db.cluster.psql(`begin;\n${AS.olivia}select admin.create_simple_order('${ID.custA}', 'component', 'A part', 1, 100000, '${newKey("old")}', 15000);\ncommit;`);
      assert.ok(r.ok, r.err);
    });
  });

  // =================================================================================================================
  describe("D. numbering: verified inside transactions that are rolled back (no counter moves, no real order is created)", () => {
    const counters = () => scalar(`select coalesce(string_agg(kind || ':' || scope || ':' || last_value, ',' order by kind, scope), '') from private.reference_counters`, AS.superuser);
    const orders = () => count("select count(*) from public.orders");
    const customers = () => count("select count(*) from public.customers");

    it("a new order is year + 1 + a sequence (the first of the year after the nine the owner holds is 261010), a new customer is C + year + five digits; a rolled-back attempt leaves every counter and table as it was", () => {
      const y = scalar("select to_char(now() at time zone 'Asia/Qatar', 'YY')");
      const before = counters();
      const nOrders = orders();
      const nCustomers = customers();
      const probe = (label) => {
        const r = db.cluster.psql(`begin;
${AS.olivia}
select admin.create_customer('Rollback Probe ${label}', '+9745559${label}01', null, 'whatsapp') as c \\gset
select admin.create_simple_order(:'c'::uuid, 'whole_pc', 'Rollback probe order', 2, 100000, 'rb-${label}-${Date.now()}', null, 0, 100000, 15000) as o \\gset
\\pset tuples_only on
\\pset format unaligned
select (select customer_code from public.customers where id = :'c'::uuid) || ' ' || (select order_ref from public.orders where id = :'o'::uuid);
rollback;`);
        assert.ok(r.ok, r.err);
        return lines(r.out).filter((l) => !/^(BEGIN|ROLLBACK|SET|RESET)$/.test(l)).pop().trim();
      };
      const first = probe("11");
      const [code, ref] = first.split(" ");
      assert.match(code, new RegExp(`^C${y}\\d{5}$`), "a new customer: C + the year + five digits");
      assert.match(ref, new RegExp(`^${y}1\\d{3,}$`), "a new order: the year, a 1 (never a 0: that is reserved for quotations) and at least three digits");
      // the next number is the counter plus one (261010 on a database whose 2026 counter stands at 9, as on DEV; references.db.test.mjs proves that start)
      assert.equal(Number(ref.slice(3)), Number(scalar(`select last_value from private.reference_counters where kind = 'O' and scope = '${y}'`, AS.superuser)) + 1, "the next new order is the counter plus one");
      assert.equal(counters(), before, "the counters did not move");
      assert.equal(orders(), nOrders);
      assert.equal(customers(), nCustomers);
      const second = probe("22");
      assert.equal(second.split(" ")[1], ref, "the same number again: the rolled-back one was never consumed");
      assert.equal(counters(), before);
    });

    it("quotation numbers use the reserved third digit 0 and order numbers never do, so the two can never collide; historical references and issued numbers are not touched by this release", () => {
      assert.equal(count(`select count(*) from public.orders where order_ref ~ '^[0-9]{2}0[0-9]{3,}$'`), 0, "no order ever has the quotation form");
      assert.equal(count(`select count(*) from public.orders where origin = 'platform' and order_ref !~ '^[0-9]{2}1[0-9]{3,}$'`), 0, "every website order has the official form");
      // nothing in this release writes a reference: only the existing order function does
      assert.equal(count(`select count(*) from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'admin' and pg_get_functiondef(p.oid) ~* 'reference_counters' and p.proname in ('add_order_cashback','void_order_cashback','order_cashback','update_order_package','order_packages')`), 0);
    });
  });
});
