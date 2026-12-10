// PLAT-0015: the order status journey per order type, the nested Live Tracking (package events that never move the order), the guard on leaving it, the audited corrections,
// the earlier orders left exactly as they were, and the owner's deletion of TEST orders (DEV only). A real PostgreSQL with the real migrations and synthetic fixtures (nothing hosted).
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

const MIGRATION = "20261210120000_order_status_and_tracking.sql";
const DEV_ONLY = (name) => readFileSync(join(ROOT, `supabase/dev-only/test-record-deletion/${name}.sql`), "utf8");
const EXCEPTIONS = new Set(["on_hold", "cancelled"]);

suite("order status journey, nested Live Tracking and test-record deletion (PLAT-0015)", () => {
  let db;
  const ids = {};
  before(() => {
    db = startDatabase({ schedule: "confirmed" });
  });
  after(() => db?.stop());

  // one value: runs a script as `who` (committed) and returns the last line of its output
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
  let keySeq = 0;
  const create = (type, desc, packageCount, total, customer = ID.custA) =>
    one(`select admin.create_simple_order('${customer}', '${type}', '${desc}', ${packageCount}, ${total}, 'status-tracking-${++keySeq}', (admin.preview_deposit(${total}) ->> 'amount_minor')::bigint);`);
  const status = (id) => scalar(`select status from public.orders where id='${id}';`);
  const label = (id) => json(`select admin.get_order('${id}')::text;`).status_label;
  const nexts = (id) => json(`select admin.get_order('${id}')::text;`).next_statuses.map((n) => n.code).filter((c) => !EXCEPTIONS.has(c));
  const move = (id, to) => one(`select admin.transition_order('${id}', '${to}');`);
  const deposit = (id) => scalar(`select deposit_required_minor from public.orders where id='${id}';`);
  const packagesOf = (id) => scalar(`select string_agg(id::text, ',' order by position) from public.order_packages where order_id='${id}';`).split(",");
  const arrive = (id) => packagesOf(id).forEach((p) => one(`select admin.update_order_package('${p}', null, null, 'arrived_in_qatar', 'Arrived', 'Doha');`));
  const toLive = (id) => {
    move(id, "awaiting_deposit");
    one(`select admin.record_payment('${id}', 'deposit', ${deposit(id)}, 'cash');`);
    for (const to of ["deposit_received", "order_confirmed", "live_tracking"]) move(id, to);
  };

  const WHOLE = ["awaiting_deposit", "deposit_received", "order_confirmed", "live_tracking", "arrived_in_qatar", "carrier_delivering", "building", "quality_check", "ready_for_delivery", "delivered"];
  const PARTS = ["awaiting_deposit", "deposit_received", "order_confirmed", "live_tracking", "arrived_in_qatar", "carrier_delivering", "items_arrived", "awaiting_scheduling", "ready_for_delivery", "delivered"];
  const WORDS = {
    awaiting_deposit: "Awaiting deposit", deposit_received: "Deposit confirmed", order_confirmed: "Order confirmed", live_tracking: "Live Tracking", arrived_in_qatar: "Order has arrived in Qatar",
    carrier_delivering: "Carrier is delivering the order to M1", building: "M1 is building your PC", quality_check: "Final quality checks", items_arrived: "Items have arrived at M1",
    awaiting_scheduling: "Awaiting pickup or delivery scheduling", ready_for_delivery: "Ready for delivery or pickup", delivered: "Delivered / Collected",
  };

  // ---------------------------------------------------------------------------------------------------------------------------------------------------------
  describe("A. the journey of each order type", () => {
    for (const [type, desc, journey, branch] of [
      ["whole_pc", "Ryzen 7 9800X3D + RTX 5070 Ti Gaming PC", WHOLE, "custom_pc_build"],
      ["component", "Gigabyte RTX 5070 12GB", PARTS, "parts_only"],
      ["bundle", "Ryzen 5 9600X + Motherboard + 32GB RAM Bundle", PARTS, "parts_only"],
    ]) {
      it(`${type}: a new order takes the current workflow and the ${branch} branch from its type, and walks exactly the owner's sequence, one next step at a time, in the owner's words`, () => {
        const id = create(type, desc, 2, 200000);
        assert.equal(scalar(`select workflow_version from public.orders where id='${id}';`), "2");
        assert.equal(scalar(`select fulfillment_type from public.orders where id='${id}';`), branch);
        const stages = json(`select admin.get_order('${id}')::text;`).stages.map((s) => s.code).filter((c) => c !== "pending_confirmation");
        assert.deepEqual(stages, journey, "the stage list is the common stages plus the branch of its type");
        assert.deepEqual(nexts(id), ["awaiting_deposit"]);
        for (const step of journey) {
          assert.deepEqual(nexts(id).filter((c) => c === step), [step], `${step} is offered`);
          if (step === "deposit_received") one(`select admin.record_payment('${id}', 'deposit', ${deposit(id)}, 'cash');`);
          if (step === "arrived_in_qatar") arrive(id);
          if (step === "delivered") one(`select admin.record_payment('${id}', 'balance', ${200000 - Number(deposit(id))}, 'cash');`);
          move(id, step);
          assert.equal(status(id), step);
          assert.equal(label(id), WORDS[step], "the customer-facing wording is the owner's");
        }
        assert.deepEqual(nexts(id), [], "nothing follows Delivered / Collected");
        assert.equal(scalar(`select string_agg(to_status, ',' order by id) from private.order_status_history where order_id='${id}';`), ["pending_confirmation", ...journey].join(","));
      });
    }

    it("the steps do not skip: from Order confirmed the only way on is Live Tracking, and from Live Tracking only Order has arrived in Qatar", () => {
      const id = create("component", "A part", 1, 100000);
      move(id, "awaiting_deposit");
      denied(`select admin.transition_order('${id}', 'live_tracking');`, AS.olivia, /ERROR/);
      one(`select admin.record_payment('${id}', 'deposit', ${deposit(id)}, 'cash');`);
      move(id, "deposit_received");
      move(id, "order_confirmed");
      assert.deepEqual(nexts(id), ["live_tracking"]);
      denied(`select admin.transition_order('${id}', 'arrived_in_qatar');`, AS.olivia, /ERROR/);
      move(id, "live_tracking");
      assert.deepEqual(nexts(id), ["arrived_in_qatar"]);
    });

    it("the deposit rule is unchanged: Deposit confirmed needs the whole deposit; a customer cannot move an order", () => {
      const id = create("whole_pc", "A PC", 1, 300000);
      move(id, "awaiting_deposit");
      one(`select admin.record_payment('${id}', 'deposit', ${Number(deposit(id)) - 1}, 'cash');`);
      denied(`select admin.transition_order('${id}', 'deposit_received');`, AS.olivia, /deposit has not been fully paid/);
      one(`select admin.record_payment('${id}', 'deposit', 1, 'cash');`);
      move(id, "deposit_received");
      denied(`select admin.transition_order('${id}', 'order_confirmed');`, AS.alice, /ERROR|permission/);
    });
  });

  // ---------------------------------------------------------------------------------------------------------------------------------------------------------
  describe("B. Live Tracking: package events, per package, never moving the order", () => {
    const b = {};
    it("shipment updates are refused before Live Tracking and accepted in it; the order stays in Live Tracking whatever arrives", () => {
      b.pc = create("whole_pc", "Tracking PC", 3, 339000);
      const [p1, p2, p3] = packagesOf(b.pc);
      denied(`select admin.update_order_package('${p1}', 'AB-1', 'Aramex', 'shipped', 'too early', 'Miami');`, AS.olivia, /open when the order reaches Live Tracking/);
      toLive(b.pc);
      const historyBefore = scalar(`select count(*) from private.order_status_history where order_id='${b.pc}';`);
      one(`select admin.update_order_package('${p1}', 'AB-1', 'Aramex', 'shipped', 'Left the warehouse', 'Miami, USA');`);
      one(`select admin.update_order_package('${p1}', 'AB-1', 'Aramex', 'in_transit', 'Cleared customs', 'Doha');`);
      one(`select admin.update_order_package('${p2}', 'CD-2', 'https://track.example.test/CD-2', 'shipped', 'Left the depot', 'Dubai, UAE');`);
      assert.equal(status(b.pc), "live_tracking", "adding events never changes the order's status");
      assert.equal(scalar(`select count(*) from private.order_status_history where order_id='${b.pc}';`), historyBefore, "and writes no status history");
      // independent histories, in order, with their location and time
      const events = (p) => json(`select coalesce(jsonb_agg(jsonb_build_object('status', status, 'message', message, 'location', location) order by created_at, id), '[]'::jsonb)::text from public.order_package_events where package_id='${p}';`, AS.superuser);
      assert.deepEqual(events(p1), [{ status: "shipped", message: "Left the warehouse", location: "Miami, USA" }, { status: "in_transit", message: "Cleared customs", location: "Doha" }]);
      assert.deepEqual(events(p2), [{ status: "shipped", message: "Left the depot", location: "Dubai, UAE" }]);
      assert.deepEqual(events(p3), [], "nothing is invented for a package with no event");
      // the tracking number and the carrier link are kept and are per package
      const row = (p) => json(`select jsonb_build_object('n', tracking_number, 'c', carrier, 's', status)::text from public.order_packages where id='${p}';`, AS.superuser);
      assert.deepEqual(row(p1), { n: "AB-1", c: "Aramex", s: "in_transit" });
      assert.deepEqual(row(p2), { n: "CD-2", c: "https://track.example.test/CD-2", s: "shipped" });
      assert.equal(row(p3).s, "not_ordered");
      // admin.order_packages returns the events with their kind
      const listed = json(`select admin.order_packages('${b.pc}')::text;`);
      assert.equal(listed.packages[0].events.length, 2);
      assert.ok(listed.packages[0].events.every((e) => e.kind === "update"));
    });

    it("a package that has arrived does not advance the order; the order cannot leave Live Tracking while another package is in transit", () => {
      const [p1, p2, p3] = packagesOf(b.pc);
      one(`select admin.update_order_package('${p1}', 'AB-1', 'Aramex', 'arrived_in_qatar', 'Arrived at the Doha hub', 'Doha');`);
      assert.equal(status(b.pc), "live_tracking", "one package arriving does not move the order");
      denied(`select admin.transition_order('${b.pc}', 'arrived_in_qatar');`, AS.olivia, /2 of this order's packages have not arrived yet/);
      assert.equal(status(b.pc), "live_tracking");
      one(`select admin.update_order_package('${p2}', 'CD-2', 'x', 'arrived_in_qatar', 'Arrived', 'Doha');`);
      denied(`select admin.transition_order('${b.pc}', 'arrived_in_qatar');`, AS.olivia, /1 of this order's packages have not arrived yet/);
      one(`select admin.update_order_package('${p3}', null, null, 'arrived_in_qatar', 'Arrived', 'Doha');`);
      move(b.pc, "arrived_in_qatar");
      assert.equal(status(b.pc), "arrived_in_qatar", "every package has arrived, so the normal move works");
    });

    it("an authorized owner can override with a reason: the move works, and the override is audited with how many packages were still in transit", () => {
      const id = create("bundle", "Override bundle", 2, 150000);
      toLive(id);
      const [p1] = packagesOf(id);
      one(`select admin.update_order_package('${p1}', 'OV-1', 'Aramex', 'in_transit', 'Moving', 'Miami');`);
      // not without the permission, and not without a reason
      denied(`select admin.transition_order_override('${id}', 'arrived_in_qatar', null, 'the carrier lost the second package');`, AS.sam, /permission|ERROR/);
      denied(`select admin.transition_order_override('${id}', 'arrived_in_qatar', null, '');`, AS.olivia, /say why/);
      assert.equal(status(id), "live_tracking");
      const before = Number(scalar("select count(*) from private.audit_log where action = 'order.package_guard_overridden';"));
      one(`select admin.transition_order_override('${id}', 'arrived_in_qatar', null, 'the carrier lost the second package');`);
      assert.equal(status(id), "arrived_in_qatar");
      assert.equal(Number(scalar("select count(*) from private.audit_log where action = 'order.package_guard_overridden';")), before + 1);
      const detail = json(`select details::text from private.audit_log where action = 'order.package_guard_overridden' and entity_id = '${id}' order by id desc limit 1;`, AS.superuser);
      assert.equal(detail.packages_not_arrived, 2);
      assert.equal(detail.reason, "the carrier lost the second package");
      // the override is for ONE move: the next order is guarded again
      const next = create("bundle", "Guarded again", 1, 150000);
      toLive(next);
      one(`select admin.update_order_package('${packagesOf(next)[0]}', 'G-1', 'Aramex', 'shipped', 'On its way', 'Miami');`);
      denied(`select admin.transition_order('${next}', 'arrived_in_qatar');`, AS.olivia, /have not arrived yet/);
    });

    it("after Live Tracking ends the history stays and stays readable, normal updates are refused, and only an audited owner correction can add to it", () => {
      const [p1] = packagesOf(b.pc);
      denied(`select admin.update_order_package('${p1}', 'AB-1', 'Aramex', 'delivered', 'late edit', 'Doha');`, AS.olivia, /read-only|has ended|Live Tracking/);
      const kept = Number(scalar(`select count(*) from public.order_package_events where package_id in (select id from public.order_packages where order_id='${b.pc}');`));
      assert.equal(kept, 6, "every event entered during Live Tracking is still there");
      // a correction needs the permission, the reason and an order whose Live Tracking has ended
      denied(`select admin.correct_package_update('${p1}', 'AB-1', 'Aramex', 'arrived_in_qatar', 'Arrival time corrected', 'Doha', 'the first scan was a day late');`, AS.sam, /permission|ERROR/);
      denied(`select admin.correct_package_update('${p1}', 'AB-1', 'Aramex', 'arrived_in_qatar', 'Arrival time corrected', 'Doha', '');`, AS.olivia, /reason is required/);
      const audits = Number(scalar("select count(*) from private.audit_log where action = 'order.package_correction';"));
      one(`select admin.correct_package_update('${p1}', 'AB-1', 'Aramex', 'arrived_in_qatar', 'Arrival time corrected', 'Doha', 'the first scan was a day late');`);
      assert.equal(Number(scalar("select count(*) from private.audit_log where action = 'order.package_correction';")), audits + 1, "the correction is audited");
      const correction = json(`select jsonb_build_object('kind', event_kind, 'message', message)::text from public.order_package_events where package_id='${p1}' order by created_at desc, id desc limit 1;`, AS.superuser);
      assert.deepEqual(correction, { kind: "correction", message: "Arrival time corrected" });
      assert.equal(Number(scalar(`select count(*) from public.order_package_events where package_id='${p1}';`)), 4, "the original events were not rewritten; the correction is added to them");
      assert.equal(status(b.pc), "arrived_in_qatar", "a correction does not move the order");
      assert.equal(scalar(`select count(*) from private.order_package_event_authors where reason = 'the first scan was a day late';`), "1", "the reason is kept for the audit trail");
    });

    it("a correction is refused while Live Tracking is open (add a normal update instead)", () => {
      const live = create("component", "Open tracking", 1, 90000);
      toLive(live);
      denied(`select admin.correct_package_update('${packagesOf(live)[0]}', null, null, 'shipped', 'x', 'y', 'a reason here');`, AS.olivia, /Live Tracking is open/);
    });

    it("a cancelled order takes no further shipment updates", () => {
      const id = create("component", "To cancel", 1, 90000);
      toLive(id);
      move(id, "cancelled");
      denied(`select admin.update_order_package('${packagesOf(id)[0]}', 'X-1', 'Aramex', 'shipped', 'x', 'y');`, AS.olivia, /cancelled/);
    });
  });

  // ---------------------------------------------------------------------------------------------------------------------------------------------------------
  describe("C. what customers can see, and nothing else", () => {
    it("a customer reads the packages and the events of their own order only, never the staff who entered them or the audit reason; and cannot write anything", () => {
      const id = create("whole_pc", "Customer view", 2, 200000, ID.custA);
      toLive(id);
      const [p1] = packagesOf(id);
      one(`select admin.update_order_package('${p1}', 'CV-1', 'Aramex', 'shipped', 'Left the warehouse', 'Miami');`);
      const rows = (sql, who) => json(`select coalesce(jsonb_agg(t), '[]'::jsonb)::text from (${sql}) t;`, who);
      const mine = rows(`select * from public.order_package_events where package_id = '${p1}'`, AS.alice);
      assert.equal(mine.length, 1);
      assert.deepEqual(Object.keys(mine[0]).sort(), ["created_at", "event_kind", "id", "location", "message", "package_id", "status"], "no author, no reason, no staff note");
      assert.equal(rows(`select * from public.order_package_events where package_id = '${p1}'`, AS.bob).length, 0);
      assert.equal(rows(`select id from public.order_packages where order_id = '${id}'`, AS.bob).length, 0);
      denied(`select * from private.order_package_event_authors;`, AS.alice, /permission denied|schema/);
      denied(`insert into public.order_package_events (package_id, status) values ('${p1}', 'delivered');`, AS.alice, /permission denied|row-level|ERROR/);
      denied(`select admin.update_order_package('${p1}', null, null, 'delivered', 'x', 'y');`, AS.alice, /permission denied|ERROR/);
      denied(`select admin.transition_order_override('${id}', 'arrived_in_qatar', null, 'a reason');`, AS.alice, /permission denied|ERROR/);
      denied(`select admin.correct_package_update('${p1}', null, null, 'delivered', 'x', 'y', 'a reason');`, AS.anon, /permission denied|ERROR/);
    });
  });

  // ---------------------------------------------------------------------------------------------------------------------------------------------------------
  describe("D. earlier orders are left exactly as they were", () => {
    const lines = (out) => out.split("\n").map((l) => l.trim()).filter(Boolean);
    const out = (database, sql) => lines(database.cluster.psql(`\\pset tuples_only on\n\\pset format unaligned\n${sql}`).out).join("|");

    it("an order of the earlier workflow keeps its status and its permissive package updates (they are accepted outside Live Tracking)", () => {
      const v1 = one(`select admin.create_order('${ID.custA}', '[{"description":"Legacy","quantity":1,"unit_price_minor":50000}]'::jsonb);`);
      assert.equal(scalar(`select workflow_version from public.orders where id='${v1}';`), "1");
      const pk = json(`select admin.add_order_package('${v1}')::text;`).package_id;
      assert.ok(pk);
      assert.doesNotThrow(() => one(`select admin.update_order_package('${pk}', 'LEG-1', 'Aramex', 'shipped', 'Earlier workflow', 'Miami');`));
      assert.equal(status(v1), "pending_confirmation", "and the order did not move");
    });

    it("the migration consumed no official number and rewrote no order: a database built before it and the same database after it agree on every counter and on every seeded order", () => {
      const older = startDatabase({ schedule: "confirmed", before: MIGRATION });
      try {
        const counters = "select coalesce(string_agg(kind || ':' || scope || ':' || last_value::text, ',' order by kind, scope), '') from private.reference_counters;";
        // the fixture orders only (this suite's own orders exist in the newer database alone)
        const seeded = "select coalesce(md5(string_agg(o::text, ',' order by o.id)), '') from public.orders o where o.id::text like '00000000-0000-4000-8000-%';";
        const fresh = startDatabase({ schedule: "confirmed" });
        try {
          assert.equal(out(fresh, counters), out(older, counters), "no reference counter moved");
          assert.equal(out(fresh, seeded), out(older, seeded), "the seeded orders are byte for byte the same");
          const statuses = "select string_agg(code || ':' || sort_order || ':' || is_terminal, ',' order by sort_order) from public.order_statuses;";
          assert.equal(out(fresh, statuses), out(older, statuses), "only the wording of five statuses changed: codes, order and terminal flags are the same");
          const wording = "select count(*) from public.order_statuses where customer_label is not null;";
          assert.equal(out(fresh, wording), out(older, wording));
        } finally {
          fresh.stop();
        }
      } finally {
        older.stop();
      }
    });
  });

  // ---------------------------------------------------------------------------------------------------------------------------------------------------------
  describe("E. the owner's deletion of test orders and customers (DEV only)", () => {
    const J = (sql, who = AS.olivia) => JSON.parse(one(sql, who));
    const arr = (list) => `array[${list.map((i) => `'${i}'`).join(", ")}]::uuid[]`;
    const preview = (customers, orders, who = AS.olivia) => J(`select admin.records_delete_preview(${arr(customers)}, ${arr(orders)})::text;`, who);
    const mark = (id, flag = true, who = AS.olivia) => J(`select admin.set_test_order('${id}', ${flag})::text;`, who);
    const markState = (id, who = AS.olivia) => J(`select admin.order_test_mark('${id}')::text;`, who);
    const remove = (customers, orders, who = AS.olivia) => {
      const pv = preview(customers, orders, who);
      return one(`select admin.records_delete(${arr(customers)}, ${arr(orders)}, '${pv.fingerprint}', '${pv.confirm_phrase}')::text;`, who);
    };
    /** a test order with what an order can carry: payments, costs, cashback, loyalty entries and tracking history */
    const busyOrder = (customer, total = 200000) => {
      const id = create("whole_pc", "Busy test order", 2, total, customer);
      toLive(id);
      const [p1] = packagesOf(id);
      one(`select admin.update_order_package('${p1}', 'BZ-1', 'Aramex', 'shipped', 'Left the warehouse', 'Miami');`);
      one(`select admin.add_order_cost_simple('${id}', gen_random_uuid(), 'Amazon US', 'a part', 90000);`);
      one(`select admin.add_order_cashback('${id}', gen_random_uuid(), 'Amazon US', 'cashback', 2500);`);
      arrive(id);
      for (const to of ["arrived_in_qatar", "carrier_delivering", "building", "quality_check", "ready_for_delivery"]) move(id, to);
      one(`select admin.record_payment('${id}', 'balance', ${total - Number(deposit(id))}, 'cash');`);
      move(id, "delivered");
      // a refund, with the recovery ledger it can carry
      const active = scalar(`select (private.refund_eligibility('${id}') ->> 'active_minor')::bigint;`);
      one(`select admin.create_refund('${id}', 'partial', null::jsonb, 10000::bigint, 'bank_transfer', null::date, 'Customer returned one component', 'internal note', 'REF-${id.slice(0, 6)}', true, 'leave', 'refund-${id}', ${active}::bigint, null::bigint);`);
      return id;
    };
    const rowsOf = (id) => ({
      payments: Number(scalar(`select count(*) from public.payments where order_id='${id}';`)),
      costs: Number(scalar(`select count(*) from private.order_costs where order_id='${id}';`)),
      cashback: Number(scalar(`select count(*) from private.order_cashback where order_id='${id}';`)),
      refunds: Number(scalar(`select count(*) from public.order_refunds where order_id='${id}';`)),
      loyalty: Number(scalar(`select count(*) from public.loyalty_ledger where order_id='${id}';`)),
      packages: Number(scalar(`select count(*) from public.order_packages where order_id='${id}';`)),
      events: Number(scalar(`select count(*) from public.order_package_events where package_id in (select id from public.order_packages where order_id='${id}');`)),
      order: Number(scalar(`select count(*) from public.orders where id='${id}';`)),
    });

    it("without the DEV marker (every other database) an order with payments cannot be deleted: exactly the protection it always had", () => {
      const id = busyOrder(ID.custA);
      const pv = preview([], [id]);
      assert.equal(pv.can_execute, false);
      assert.ok(pv.blockers.some((x) => x.code === "issued_financial_record"));
      assert.equal(pv.test_mode, false);
      denied(`select admin.records_delete(${arr([])}, ${arr([id])}, '${pv.fingerprint}', '${pv.confirm_phrase}');`, AS.olivia, /ERROR/);
      assert.equal(rowsOf(id).order, 1);
      // an order cannot be designated where the DEV marker is absent, and the order page is told it is not available
      denied(`select admin.set_test_order('${id}', true);`, AS.olivia, /only be designated in the DEV test database/);
      assert.deepEqual(markState(id), { available: false, marked: false });
      assert.equal(scalar("select count(*) from private.test_order_marks;"), "0");
      ids.busy = id;
    });

    it("the marker scripts refuse without the attestation and without the DEV synthetic marker; installed they are disabled; enable / disable switch exactly one row", () => {
      const refuses = (script, pattern) => {
        const r = db.cluster.psql(`begin;\n${script}\nrollback;`);
        assert.ok(!r.ok);
        assert.match(r.err, pattern);
      };
      refuses(DEV_ONLY("install"), /refusing to install: this script is for the synthetic DEV database only/);
      refuses(`select set_config('m1.install_test_record_deletion', 'this-is-the-synthetic-dev-database', true);\n${DEV_ONLY("install")}`, /DEV-only synthetic cleanup marker does not exist/);
      assert.equal(scalar("select to_regclass('private.test_data_environment') is null;"), "t", "nothing was created by the refusals");
      // a DEV database has the synthetic marker; this fixture creates the same table the DEV script creates
      scalar("create table private.synthetic_environment (singleton boolean primary key default true, enabled boolean not null default false);");
      const installed = db.cluster.psql(`begin;\nselect set_config('m1.install_test_record_deletion', 'this-is-the-synthetic-dev-database', true);\n${DEV_ONLY("install")}\ncommit;`);
      assert.ok(installed.ok, installed.err);
      assert.equal(scalar("select enabled from private.test_data_environment;"), "f", "installed disabled");
      assert.equal(scalar("select private.test_deletion_enabled();"), "f");
      assert.equal(preview([], [ids.busy]).can_execute, false, "still protected until it is enabled");
      scalar(DEV_ONLY("enable"));
      assert.equal(scalar("select private.test_deletion_enabled();"), "t");
      scalar(DEV_ONLY("disable"));
      assert.equal(scalar("select private.test_deletion_enabled();"), "f");
      assert.equal(preview([], [ids.busy]).can_execute, false, "protected again after disable");
      scalar(DEV_ONLY("enable"));
    });

    it("the DEV marker ALONE removes nothing: an unmarked order with payments stays protected, an order cannot be designated by anyone but the owner, and an imported historical order is never designated and is judged exactly as before", () => {
      const pv = preview([], [ids.busy]);
      assert.equal(pv.test_mode, true, "the marker is on");
      assert.equal(pv.can_execute, false, "but this order is not marked as a test order");
      const blocker = pv.blockers.find((x) => x.code === "issued_financial_record");
      assert.ok(blocker);
      assert.match(blocker.message, /mark it on its order page first/);
      assert.equal(pv.warnings.filter((w) => w.code === "financial_history_deleted").length, 0);
      denied(`select admin.records_delete(${arr([])}, ${arr([ids.busy])}, '${pv.fingerprint}', '${pv.confirm_phrase}');`, AS.olivia, /ERROR/);
      assert.equal(rowsOf(ids.busy).order, 1);
      // who can designate: the owner, with the second factor; not staff, not a customer, not an anonymous caller
      assert.deepEqual(markState(ids.busy), { available: true, marked: false });
      assert.equal(markState(ids.busy, AS.sam).available, false, "staff are not offered it");
      denied(`select admin.set_test_order('${ids.busy}', true);`, AS.sam, /permission denied/);
      denied(`select admin.set_test_order('${ids.busy}', true);`, AS.alice, /permission denied|ERROR/);
      denied(`select admin.set_test_order('${ids.busy}', true);`, AS.anon, /permission denied|ERROR/);
      denied(`select admin.set_test_order('${ids.busy}', true);`, AS.oliviaAal1, /permission denied|ERROR/);
      assert.equal(scalar("select count(*) from private.test_order_marks;"), "0", "none of those wrote anything");
      // an imported historical order: never designated, and with the marker on its protection is judged exactly as with the marker off
      const hist = busyOrder(ID.custB, 90000);
      // the fixture stands in for an imported order (the origin guard is switched off for this one fixture statement, in this disposable database)
      one(`alter table public.orders disable trigger orders_guard_origin; select private.set_write_ctx(true); update public.orders set origin = 'historical_import', placed_via = 'whatsapp', completed_at = coalesce(completed_at, now()) where id = '${hist}'; alter table public.orders enable trigger orders_guard_origin;`, AS.superuser);
      assert.equal(markState(hist).available, false);
      denied(`select admin.set_test_order('${hist}', true);`, AS.olivia, /imported historical order is never designated/);
      const judged = () => { const p = preview([], [hist]); return JSON.stringify([p.can_execute, p.blockers, p.needs_ack]); };
      const withMarkerOn = judged();
      scalar(DEV_ONLY("disable"));
      const withMarkerOff = judged();
      scalar(DEV_ONLY("enable"));
      assert.equal(withMarkerOn, withMarkerOff, "the marker changes nothing for a historical order");
      assert.equal(scalar("select count(*) from private.test_order_marks;"), "0");
      ids.hist = hist;
    });

    it("the owner designates one order: the preview then says exactly what is deleted (payments, costs, cashback, loyalty, tracking) as a warning; the designation is audited and can be removed", () => {
      const audits = Number(scalar("select count(*) from private.audit_log where action in ('order.test_marked', 'order.test_unmarked');"));
      assert.deepEqual(mark(ids.busy), { order_id: ids.busy, marked: true });
      assert.deepEqual(markState(ids.busy), { available: true, marked: true });
      const pv = preview([], [ids.busy]);
      assert.equal(pv.test_mode, true);
      assert.equal(pv.can_execute, true, JSON.stringify(pv.blockers));
      const warning = pv.warnings.find((w) => w.code === "financial_history_deleted");
      assert.ok(warning, "the financial history is named");
      assert.match(warning.message, /marked as a test order.*payment entr.*cost entr.*cashback.*refund.*loyalty entr.*tracking update.*never reused/);
      assert.equal(pv.needs_ack, false);
      // removing the mark brings the protection back; marking again is harmless
      mark(ids.busy, false);
      assert.equal(preview([], [ids.busy]).can_execute, false);
      mark(ids.busy, true);
      mark(ids.busy, true);
      assert.equal(scalar(`select count(*) from private.test_order_marks where order_id = '${ids.busy}' and removed_at is null;`), "1", "one live designation; the history is kept, nothing is deleted");
      assert.equal(Number(scalar("select count(*) from private.audit_log where action in ('order.test_marked', 'order.test_unmarked');")), audits + 4, "every designation and removal is audited");
    });

    it("a selection is judged order by order: one marked and one unmarked order together are blocked as a whole, and nothing changes", () => {
      const other = busyOrder(ID.custB, 110000);
      const pv = preview([], [ids.busy, other]);
      assert.equal(pv.can_execute, false);
      assert.equal(pv.blockers.filter((x) => x.code === "issued_financial_record").length, 1, "only the unmarked order blocks");
      assert.ok(pv.warnings.some((w) => w.code === "financial_history_deleted"));
      assert.equal(rowsOf(ids.busy).order + rowsOf(other).order, 2);
      ids.unmarked = other;
    });

    it("an order-only deletion removes the order with ALL its records in one transaction, keeps the customer, recalculates the loyalty balance, and never frees the official number", () => {
      const id = ids.busy;
      const ref = scalar(`select order_ref from public.orders where id='${id}';`);
      const had = rowsOf(id);
      assert.ok(had.payments >= 2 && had.costs >= 1 && had.cashback >= 1 && had.refunds === 1 && had.loyalty >= 1 && had.packages === 2 && had.events >= 3, JSON.stringify(had));
      const other = create("component", "Other order of the same customer", 1, 50000, ID.custA);
      const balance = () => Number(scalar(`select coalesce(sum(points), 0) from public.loyalty_ledger where customer_id='${ID.custA}';`));
      const balanceBefore = balance();
      const awarded = Number(scalar(`select coalesce(sum(points), 0) from public.loyalty_ledger where order_id='${id}';`));
      assert.ok(awarded > 0);
      const auditsBefore = Number(scalar("select count(*) from private.audit_log;"));
      remove([], [id]);
      assert.deepEqual(rowsOf(id), { payments: 0, costs: 0, cashback: 0, refunds: 0, loyalty: 0, packages: 0, events: 0, order: 0 });
      assert.equal(scalar(`select count(*) from public.customers where id='${ID.custA}';`), "1", "the customer profile stays");
      assert.equal(scalar(`select count(*) from public.orders where id='${other}';`), "1", "the customer's other order stays");
      assert.equal(balance(), balanceBefore - awarded, "the loyalty balance is what the remaining entries add up to");
      assert.ok(Number(scalar("select count(*) from private.audit_log;")) > auditsBefore, "the deletion is audited");
      // the official number is never reused
      const next = create("component", "A new order afterwards", 1, 50000, ID.custA);
      const nextRef = scalar(`select order_ref from public.orders where id='${next}';`);
      assert.notEqual(nextRef, ref);
      assert.ok(Number(nextRef) > Number(scalar(`select order_ref from public.orders where id='${other}';`)));
      assert.equal(scalar(`select count(*) from public.orders where order_ref='${ref}';`), "0", "the deleted number stays unused");
    });

    it("a selection of orders is deleted in bulk, in one transaction, and the totals are recalculated from what is left", () => {
      const a = busyOrder(ID.custB);
      const c = busyOrder(ID.custB, 300000);
      const keep = create("component", "Kept order", 1, 70000, ID.custB);
      const revenue = () => Number(scalar(`select coalesce(sum(total_minor), 0) from public.orders where customer_id='${ID.custB}' and status <> 'cancelled';`));
      const others = revenue() - (200000 + 300000 + 70000);
      assert.ok(others >= 0, "the fixtures' own orders of this customer are counted too");
      assert.equal(preview([], [a, c]).can_execute, false, "unmarked, they are protected");
      mark(a);
      mark(c);
      const pv = preview([], [a, c]);
      assert.equal(pv.can_execute, true, JSON.stringify(pv.blockers));
      assert.equal(pv.warnings.filter((w) => w.code === "financial_history_deleted").length, 2, "each order's financial history is named");
      remove([], [a, c]);
      assert.deepEqual([rowsOf(a).order, rowsOf(c).order], [0, 0]);
      assert.equal(revenue(), others + 70000, "the customer's total is what the remaining orders add up to");
      assert.equal(scalar(`select count(*) from public.orders where id='${keep}';`), "1");
      assert.equal(scalar(`select count(*) from private.order_cost_rollup() where order_id in ('${a}', '${c}');`), "0", "the cost totals no longer include them");
    });

    it("a stale or wrong confirmation changes nothing, and a staff member without the owner permission cannot preview or delete", () => {
      const id = busyOrder(ID.custB, 120000);
      mark(id);
      const pv = preview([], [id]);
      denied(`select admin.records_delete(${arr([])}, ${arr([id])}, '${"0".repeat(32)}', '${pv.confirm_phrase}');`, AS.olivia, /ERROR/);
      denied(`select admin.records_delete(${arr([])}, ${arr([id])}, '${pv.fingerprint}', 'wrong');`, AS.olivia, /ERROR/);
      denied(`select admin.records_delete_preview(${arr([])}, ${arr([id])});`, AS.sam, /permission|ERROR/);
      denied(`select admin.records_delete(${arr([])}, ${arr([id])}, '${pv.fingerprint}', '${pv.confirm_phrase}');`, AS.alice, /permission|ERROR/);
      assert.equal(rowsOf(id).order, 1);
      ids.last = id;
    });

    it("a test customer's deletion lists every order and record it takes with it; a customer who can sign in is still protected", () => {
      const customer = "00000000-0000-4000-8000-0000000000f1";
      one(`insert into public.customers (id, full_name, phone, email, source) values ('${customer}', 'Delete Me Test', '+97455550123', 'delete.me@example.test', 'website');`, AS.superuser);
      const o1 = busyOrder(customer, 150000);
      const o2 = create("component", "Second order", 1, 60000, customer);
      assert.equal(preview([customer], []).can_execute, false, "the customer's order with payments is not marked, so the customer cannot be deleted either");
      mark(o1);
      const pv = preview([customer], []);
      assert.equal(pv.can_execute, true, JSON.stringify(pv.blockers));
      const listed = JSON.stringify(pv);
      for (const ref of [scalar(`select order_ref from public.orders where id='${o1}';`), scalar(`select order_ref from public.orders where id='${o2}';`)]) assert.ok(listed.includes(ref), `the preview names order ${ref}`);
      assert.ok(pv.warnings.some((w) => w.code === "financial_history_deleted"));
      // a registered account blocks it
      one(`insert into auth.users (id, email) values ('00000000-0000-4000-8000-0000000000f2', 'delete.me@example.test');`, AS.superuser);
      one(`insert into public.customer_accounts (user_id, customer_id, linked_via) values ('00000000-0000-4000-8000-0000000000f2', '${customer}', 'admin');`, AS.superuser);
      const blocked = preview([customer], []);
      assert.equal(blocked.can_execute, false);
      assert.ok(blocked.blockers.some((x) => x.code === "registered_account"));
      one(`delete from public.customer_accounts where customer_id = '${customer}';`, AS.superuser);
      remove([customer], []);
      assert.equal(scalar(`select count(*) from public.customers where id='${customer}';`), "0");
      assert.deepEqual([rowsOf(o1).order, rowsOf(o2).order], [0, 0]);
    });

    it("a designation alone is not enough either: with the marker switched off a marked order is protected again, and uninstalled the database is exactly as every other database", () => {
      assert.equal(scalar(`select count(*) from private.test_order_marks where order_id = '${ids.last}' and removed_at is null;`), "1", "it is still designated");
      scalar(DEV_ONLY("disable"));
      const pv = preview([], [ids.last]);
      assert.equal(pv.can_execute, false);
      assert.ok(pv.blockers.some((x) => x.code === "issued_financial_record"));
      assert.equal(scalar(`select private.is_test_order('${ids.last}');`), "f");
      scalar(DEV_ONLY("uninstall"));
      assert.equal(scalar("select to_regclass('private.test_data_environment') is null;"), "t");
      assert.equal(preview([], [ids.last]).can_execute, false);
      denied(`select admin.set_test_order('${ids.last}', false);`, AS.olivia, /only be designated in the DEV test database/);
    });
  });
});
