// PLAT-0025 in a real PostgreSQL with the real migrations (every name, number and amount is synthetic):
//   1. the deposit on the subtotal after the discount, through the authoritative save path (create + confirm), and the unchanged behaviour of a no-discount order and of a confirmed order;
//   2. packages: the admin-only contents label (no tracking update, never visible to a customer), adding to a three-package order, deleting one (history archived, the others untouched,
//      numbering closed, the last package kept, permissions);
//   3. the owner's private "Amount paid now": only its own total moves; costs, cashback, net direct costs, profit, payments, balance, loyalty and the reports are byte for byte unchanged.
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { findPgBin } from "./harness.mjs";
import { AS, ID, startDatabase } from "./fixtures.mjs";

const haveServer = Boolean(findPgBin());
if (!haveServer && process.env.M1_REQUIRE_PG === "1") throw new Error("M1_REQUIRE_PG=1 but no PostgreSQL server programs were found (set PG_BIN)");
const suite = haveServer ? describe : describe.skip;

const E = (n) => `00000000-0000-4000-8000-${String(250000000000 + n)}`;
const DISCOUNT = (minor) => JSON.stringify({ mode: "fixed", amount_minor: minor, reason: "owner discount for the PLAT-0025 test" });

suite("PLAT-0025: deposit after discount, package labels and deletion, the private Amount paid now", () => {
  let db;
  let seq = 0;
  const last = (out) => (out.split("\n").filter((l) => l && l !== "BEGIN" && l !== "COMMIT" && l !== "SET" && l !== "RESET").pop() ?? "").trim();
  const q = (sql, who = AS.olivia) => {
    const r = db.cluster.psql(`begin;\n${who}\\pset tuples_only on\n\\pset format unaligned\n${sql.replace(/;\s*$/, "")};\ncommit;`);
    assert.ok(r.ok, r.err);
    return last(r.out);
  };
  const J = (sql, who) => JSON.parse(q(`${sql}::text`, who));
  const refused = (sql, who) => {
    const r = db.cluster.psql(`\\set VERBOSITY verbose\nbegin;\n${who}\n${sql}\nrollback;`);
    assert.equal(r.ok, false, `${sql} should have been refused`);
    return r.err;
  };
  const n = (sql, who) => Number(q(sql, who));
  const key = (label) => `plat25-${label}-${(seq += 1)}`;
  /** A simple order through the website's own statement (owner), with packages, optional discount; returns its id. */
  const order = ({ gross, packages = 3, discount = null, expectedNet = null, expectedDeposit = null, customer = ID.custA }) => {
    const net = expectedNet ?? gross - (discount ?? 0);
    const dep = expectedDeposit ?? J(`select admin.preview_deposit_after_discount(${gross}, ${discount ?? 0})`, AS.olivia).amount_minor;
    return q(
      `select admin.create_simple_order('${customer}', 'component', 'PLAT-0025 test', ${packages}, ${gross}, '${key("order")}', ${discount ? `'${DISCOUNT(discount)}'::jsonb` : "null"}, 0, ${net}, ${dep})`,
      AS.olivia,
    );
  };
  const packages = (orderId) => J(`select admin.order_packages('${orderId}')`, AS.olivia).packages;
  const labels = (orderId) => J(`select admin.order_package_labels('${orderId}')`, AS.olivia);
  const orderRow = (orderId) => J(`select (select to_jsonb(o) from public.orders o where id = '${orderId}')`, AS.superuser);
  /** Puts a history on a package (as the database's own write context does) so deletion has something to keep. */
  const addHistory = (packageId, count) =>
    db.commit(`do $$ declare i int; e uuid; begin perform private.set_write_ctx(true);
      for i in 1..${count} loop insert into public.order_package_events (package_id, status, message) values ('${packageId}', 'in_transit', 'scan ' || i) returning id into e;
        insert into private.order_package_event_authors (event_id, user_id) values (e, '${ID.olivia}'); end loop;
      update public.order_packages set tracking_number = 'TRK-' || left('${packageId}', 6), carrier = 'Example Carrier', status = 'in_transit' where id = '${packageId}';
      perform private.set_write_ctx(false); end $$;`);

  before(() => {
    db = startDatabase({ schedule: "confirmed" });
  });
  after(() => db?.stop());

  // ---- 1. the deposit ----------------------------------------------------------------------------------------------------------------------
  it("the exact example: 16,073.00 gross and 1,093.00 off: the original total picks 60 %, the deposit is 60 % of 14,980.00 = 8,988.00, the balance is 5,992.00", () => {
    const quote = J("select admin.preview_deposit_after_discount(1607300, 109300)", AS.olivia);
    assert.equal(quote.amount_minor, 898800);
    assert.equal(quote.rate_bps, 6000);
    assert.equal(quote.after_discount_minor, 1498000);
    assert.match(quote.rule, /60\.00% of the order total after the discount/);
    const id = order({ gross: 1607300, discount: 109300, expectedNet: 1498000, expectedDeposit: 898800 });
    const saved = orderRow(id);
    assert.equal(saved.total_minor, 1607300, "the gross total is untouched");
    assert.equal(saved.discount_minor, 109300);
    assert.equal(saved.net_payable_minor, 1498000);
    assert.equal(saved.deposit_required_minor, 898800, "the provisional deposit saved with the order");
    assert.equal(saved.net_payable_minor - saved.deposit_required_minor, 599200, "the remaining balance with no credit and no payment: 5,992.00");
    // the figure the order will carry at confirmation is the same one
    q(`select admin.transition_order('${id}', 'awaiting_deposit')`, AS.olivia);
    const confirmed = orderRow(id);
    assert.equal(confirmed.deposit_required_minor, 898800);
    assert.equal(confirmed.deposit_rate_bps, 6000);
    assert.ok(confirmed.deposit_fixed_at);
    assert.match(confirmed.deposit_rule, /after the discount/);
    assert.equal(confirmed.amount_paid_minor, 0, "no payment was invented");
    assert.equal(n(`select count(*) from public.payments where order_id = '${id}'`, AS.superuser), 0);
  });

  it("a stale figure from the screen is refused: the deposit the screen showed must be the one the database works out", () => {
    // the OLD figure (60 % of the gross, 9,643.80) is no longer the deposit
    const err = refused(`select admin.create_simple_order('${ID.custA}', 'component', 'stale', 2, 1607300, '${key("stale")}', '${DISCOUNT(109300)}'::jsonb, 0, 1498000, 964380);`, AS.olivia);
    assert.match(err, /the deposit is now QAR 8,988\.00 but the screen showed QAR 9,643\.80/);
  });

  it("an order without a discount keeps exactly the deposit it always had (60 % of 16,073.00 = 9,643.80)", () => {
    const id = order({ gross: 1607300, expectedDeposit: 964380 });
    assert.equal(orderRow(id).deposit_required_minor, 964380);
    q(`select admin.transition_order('${id}', 'awaiting_deposit')`, AS.olivia);
    assert.equal(orderRow(id).deposit_required_minor, 964380);
  });

  it("a discount that takes the subtotal below its original tier keeps the ORIGINAL tier's rate: 16,000.00 less 2,000.00 is 14,000.00 at 60 % = 8,400.00", () => {
    const quote = J("select admin.preview_deposit_after_discount(1600000, 200000)", AS.olivia);
    assert.equal(quote.rate_bps, 6000, "14,000.00 alone would be in the 50 % tier; the 16,000.00 original sets the rate");
    assert.equal(quote.amount_minor, 840000);
    const id = order({ gross: 1600000, discount: 200000 });
    q(`select admin.transition_order('${id}', 'awaiting_deposit')`, AS.olivia);
    assert.equal(orderRow(id).deposit_required_minor, 840000);
  });

  it("a confirmed order is never rewritten: its recorded deposit stays, and a payment is its own record", () => {
    const id = order({ gross: 1607300, discount: 109300 });
    q(`select admin.transition_order('${id}', 'awaiting_deposit')`, AS.olivia);
    // nothing about the new rule recalculates a confirmed order, and the database itself refuses to change a fixed deposit
    assert.equal(orderRow(id).deposit_required_minor, 898800);
    refused(`select private.set_write_ctx(true); update public.orders set deposit_required_minor = 1 where id = '${id}';`, AS.superuser);
    assert.equal(orderRow(id).deposit_required_minor, 898800);
  });

  it("the earlier one-argument preview is unchanged (the website deployed today calls it): the gross total, as before", () => {
    assert.equal(J("select admin.preview_deposit(1607300)", AS.olivia).amount_minor, 964380);
  });

  it("loyalty credit is unchanged: it may not leave less to pay than the deposit, and the deposit it is compared with is the new one", () => {
    // 2,000.00 gross, 100.00 off: deposit 15 % of 1,900.00 = 285.00. Credit of 1,615.00 leaves exactly the deposit; 1,615.01 would leave less.
    const quote = J("select admin.preview_deposit_after_discount(200000, 10000)", AS.olivia);
    assert.equal(quote.amount_minor, 28500);
    const ok = J(`select private.order_pricing_quote('${ID.custA}', 200000, '${DISCOUNT(10000)}'::jsonb, 0)`, AS.superuser);
    assert.equal(ok.net_payable_minor, 190000);
    assert.equal(ok.deposit_minor, 28500);
    assert.equal(ok.cash_balance_after_deposit_minor, 161500);
  });

  // ---- 2. packages -------------------------------------------------------------------------------------------------------------------------
  it("a three-package order: add one, save different labels per package, and the labels are admin-only and create no tracking update", () => {
    const id = order({ gross: 500000, packages: 3, expectedDeposit: 125000 });
    const before = packages(id);
    assert.equal(before.length, 3);
    assert.ok(before.every((p) => !("contents" in p)), "admin.order_packages is unchanged: no new key in the answer the deployed website reads");
    const added = J(`select admin.add_order_package('${id}')`, AS.olivia);
    assert.equal(added.position, 4);
    const all = packages(id);
    assert.equal(all.length, 4);
    const [p1, p2, p3, p4] = all;
    assert.equal(J(`select admin.set_package_contents('${p1.id}', 'CPU')`, AS.olivia).changed, true);
    assert.equal(J(`select admin.set_package_contents('${p2.id}', 'CPU, RAM and SSD')`, AS.olivia).changed, true);
    assert.equal(J(`select admin.set_package_contents('${p2.id}', '  CPU, RAM and SSD ')`, AS.olivia).changed, false, "saving the same label again changes nothing");
    assert.deepEqual(labels(id), { [p1.id]: "CPU", [p2.id]: "CPU, RAM and SSD" });
    assert.equal(n(`select count(*) from public.order_package_events where package_id in ('${p1.id}', '${p2.id}')`, AS.superuser), 0, "a label is not a tracking update");
    // clearing
    assert.equal(J(`select admin.set_package_contents('${p2.id}', '')`, AS.olivia).changed, true);
    assert.deepEqual(labels(id), { [p1.id]: "CPU" });
    assert.match(refused(`select admin.set_package_contents('${p3.id}', '${"x".repeat(201)}');`, AS.olivia), /too long/);
    assert.equal(p4.position, 4);
  });

  it("a customer can never read a label: not through the table, not through a function, and the package rows they may read carry no such column", () => {
    const id = order({ gross: 300000, packages: 2, customer: ID.custA, expectedDeposit: 45000 });
    const [p1] = packages(id);
    q(`select admin.set_package_contents('${p1.id}', 'secret contents note')`, AS.olivia);
    refused("select * from private.order_package_labels;", AS.alice);
    refused(`select admin.order_package_labels('${id}');`, AS.alice);
    refused(`select admin.set_package_contents('${p1.id}', 'mine');`, AS.alice);
    const columns = q("select string_agg(column_name, ',') from information_schema.columns where table_schema = 'public' and table_name = 'order_packages'", AS.superuser);
    assert.doesNotMatch(columns, /contents|label/);
    assert.equal(q(`select count(*) from public.order_packages where order_id = '${id}'`, AS.alice), "2", "the customer sees their packages, without the label");
  });

  it("deleting a package: its history is archived in full, the others keep their ids, tracking, labels and history, positions close the gap, and a remaining package is offered", () => {
    const id = order({ gross: 500000, packages: 3, expectedDeposit: 125000 });
    const [p1, p2, p3] = packages(id);
    q(`select admin.set_package_contents('${p1.id}', 'CPU')`, AS.olivia);
    q(`select admin.set_package_contents('${p2.id}', 'RAM')`, AS.olivia);
    q(`select admin.set_package_contents('${p3.id}', 'SSD')`, AS.olivia);
    addHistory(p1.id, 2);
    addHistory(p2.id, 3);
    addHistory(p3.id, 1);
    const result = J(`select admin.delete_order_package('${p2.id}')`, AS.olivia);
    assert.equal(result.deleted_package_id, p2.id);
    assert.equal(result.remaining, 2);
    assert.equal(result.selected_package_id, p3.id, "the package that took its place is the one to open");
    const now = packages(id);
    assert.deepEqual(now.map((p) => [p.id, p.position]), [[p1.id, 1], [p3.id, 2]], "the others keep their ids; the numbering has no gap");
    assert.equal(now[0].events.length, 2);
    assert.equal(now[1].events.length, 1);
    assert.equal(now[0].tracking_number.startsWith("TRK-"), true);
    assert.deepEqual(labels(id), { [p1.id]: "CPU", [p3.id]: "SSD" }, "the remaining packages keep their own labels; the deleted label is gone with its package");
    // nothing refers to the deleted package any more
    assert.equal(n(`select count(*) from public.order_packages where id = '${p2.id}'`, AS.superuser), 0);
    assert.equal(n(`select count(*) from public.order_package_events where package_id = '${p2.id}'`, AS.superuser), 0);
    assert.equal(n(`select count(*) from private.order_package_labels where package_id = '${p2.id}'`, AS.superuser), 0);
    // the history is kept, whole
    const archived = J(`select (select to_jsonb(a) from private.order_package_archive a where package_id = '${p2.id}')`, AS.superuser);
    assert.equal(archived.order_id, id);
    assert.equal(archived.position, 2);
    assert.equal(archived.contents, "RAM");
    assert.equal(archived.status, "in_transit");
    assert.equal(archived.events.length, 3);
    assert.equal(archived.deleted_by, ID.olivia);
    assert.equal(n(`select count(*) from private.audit_log where action = 'order.package_deleted' and entity_id = '${id}'`, AS.superuser), 1);
    // adding afterwards continues the numbering
    assert.equal(J(`select admin.add_order_package('${id}')`, AS.olivia).position, 3);
  });

  it("an order always keeps at least one package, a stranger cannot delete or label, and a cancelled order is not changed", () => {
    const one = order({ gross: 200000, packages: 1, expectedDeposit: 30000 });
    const [only] = packages(one);
    assert.match(refused(`select admin.delete_order_package('${only.id}');`, AS.olivia), /keeps at least one package/);
    const two = order({ gross: 200000, packages: 2, expectedDeposit: 30000 });
    const [a, b] = packages(two);
    refused(`select admin.delete_order_package('${b.id}');`, AS.alice);
    refused(`select admin.delete_order_package('${b.id}');`, AS.anon);
    assert.equal(packages(two).length, 2, "nothing was deleted");
    refused(`select admin.delete_order_package('${E(99)}');`, AS.olivia);
    q(`select admin.transition_order('${two}', 'cancelled')`, AS.olivia);
    assert.match(refused(`select admin.delete_order_package('${a.id}');`, AS.olivia), /cancelled/);
    assert.equal(packages(two).length, 2);
  });

  // ---- 3. the private Amount paid now ------------------------------------------------------------------------------------------------------
  /** Every figure the money of an order and the reports are made of, as one comparable value. Nothing here may move when a private entry is added or removed. */
  const money = (orderId) => ({
    ...J(
      `select jsonb_build_object('costs', admin.order_costs('${orderId}'), 'cashback', admin.order_cashback('${orderId}'), 'completion', admin.order_completion('${orderId}'))`,
      AS.olivia,
    ),
    ...J(
      `select jsonb_build_object(
         'order', (select to_jsonb(o) - 'updated_at' from public.orders o where o.id = '${orderId}'),
         'payments', (select count(*) from public.payments where order_id = '${orderId}'),
         'ledger', (select md5(coalesce(string_agg(p::text, ',' order by p.id), '')) from public.payments p),
         'loyalty', (select md5(coalesce(string_agg(l::text, ',' order by l.id), '')) from public.loyalty_ledger l),
         'costRows', (select md5(coalesce(string_agg(c::text, ',' order by c.id), '')) from private.order_costs c),
         'costState', (select md5(coalesce(string_agg(c::text, ',' order by c.order_id), '')) from private.order_cost_state c),
         'cashbackRows', (select md5(coalesce(string_agg(k::text, ',' order by k.id), '')) from private.order_cashback k))`,
      AS.superuser,
    ),
  });
  const paidNow = (orderId, who = AS.olivia) => J(`select admin.order_paid_now('${orderId}')`, who);
  const cost = (orderId, vendor, description, minor) => q(`select admin.add_order_cost_simple('${orderId}', '${E(100 + (seq += 1))}', '${vendor}', '${description}', ${minor})`, AS.olivia);
  const cashback = (orderId, minor) => q(`select admin.add_order_cashback('${orderId}', '${E(100 + (seq += 1))}', 'Amazon US', 'RAM, SSD, CPU', ${minor})`, AS.olivia);

  it("the screenshot's numbers: 13,362.40 of purchases less 1,350.00 cashback is 12,012.40, and adding a private entry changes none of the three", () => {
    const id = order({ gross: 1498000, packages: 3 });
    cost(id, "Amazon US", "Cost of items", 394000);
    cost(id, "Amazon Qatar", "Cost of Items", 137000);
    cost(id, "ABBASMA Store", "GPU and Case", 800900);
    cost(id, "Aramex", "Amazon US Shipping", 4340);
    cashback(id, 135000);
    const view = J(`select admin.order_cashback('${id}')`, AS.olivia);
    assert.equal(view.purchase_minor, 1336240);
    assert.equal(view.cashback_minor, 135000);
    assert.equal(view.net_minor, 1201240);
    assert.equal(paidNow(id).total_minor, 0, "QAR 0.00 when empty");
    const before = money(id);

    const e1 = E(900 + (seq += 1));
    q(`select admin.add_order_paid_now('${id}', '${e1}', 'Deposit sent to the supplier', 500000)`, AS.olivia);
    const afterAdd = paidNow(id);
    assert.equal(afterAdd.total_minor, 500000);
    assert.equal(afterAdd.entries.length, 1);
    assert.equal(afterAdd.entries[0].description, "Deposit sent to the supplier");
    assert.ok(afterAdd.entries[0].created_at, "the date is recorded automatically");
    assert.deepEqual(money(id), before, "purchase costs, cashback, net direct costs, profit, completion, payments, loyalty and the order itself are unchanged");
    assert.equal(J(`select admin.order_cashback('${id}')`, AS.olivia).net_minor, 1201240);

    // a repeat of the same form saves nothing twice
    q(`select admin.add_order_paid_now('${id}', '${e1}', 'Deposit sent to the supplier', 500000)`, AS.olivia);
    assert.equal(paidNow(id).total_minor, 500000);
    assert.match(refused(`select admin.add_order_paid_now('${id}', '${e1}', 'A different thing', 1);`, AS.olivia), /already used for a different entry/);

    // adding or removing CASHBACK or a purchase cost never moves the private total
    cashback(id, 10000);
    assert.equal(paidNow(id).total_minor, 500000);
    const k = J(`select admin.order_cashback('${id}')`, AS.olivia).entries.at(-1);
    q(`select admin.void_order_cashback('${k.id}', ${k.version}, 'removed in the test')`, AS.olivia);
    cost(id, "Best Buy", "A cable", 2500);
    assert.equal(paidNow(id).total_minor, 500000);
    assert.equal(J(`select admin.order_cashback('${id}')`, AS.olivia).purchase_minor, 1338740);

    // removing the private entry lowers only the private total (and keeps the entry in its history)
    const costsBefore = J(`select admin.order_cashback('${id}')`, AS.olivia);
    const state = money(id);
    q(`select admin.void_order_paid_now('${e1}', 1, 'corrected in the test')`, AS.olivia);
    assert.equal(paidNow(id).total_minor, 0);
    assert.equal(paidNow(id).entries[0].status, "voided");
    assert.deepEqual(J(`select admin.order_cashback('${id}')`, AS.olivia), costsBefore);
    assert.deepEqual(money(id), state);
  });

  it("two entries add up; a voided one leaves the total; a stale or repeated removal is safe", () => {
    const id = order({ gross: 300000, packages: 1, expectedDeposit: 45000 });
    const a = E(900 + (seq += 1));
    const b = E(900 + (seq += 1));
    q(`select admin.add_order_paid_now('${id}', '${a}', 'first', 12345)`, AS.olivia);
    q(`select admin.add_order_paid_now('${id}', '${b}', 'second', 5)`, AS.olivia);
    assert.equal(paidNow(id).total_minor, 12350);
    assert.match(refused(`select admin.void_order_paid_now('${a}', 7, 'stale version');`, AS.olivia), /changed by someone else/);
    q(`select admin.void_order_paid_now('${a}', 1, 'wrong amount')`, AS.olivia);
    q(`select admin.void_order_paid_now('${a}', 1, 'wrong amount')`, AS.olivia);
    assert.equal(paidNow(id).total_minor, 5);
  });

  it("the money rules: an amount of zero, a negative or absurd amount, an empty or oversized description, and an unknown order are refused", () => {
    const id = order({ gross: 300000, packages: 1, expectedDeposit: 45000 });
    for (const [description, amount] of [["ok", 0], ["ok", -5], ["ok", 100000000001], ["", 100], ["x".repeat(201), 100]]) {
      refused(`select admin.add_order_paid_now('${id}', '${E(900 + (seq += 1))}', '${description}', ${amount});`, AS.olivia);
    }
    refused(`select admin.add_order_paid_now('${E(98)}', '${E(900 + (seq += 1))}', 'nothing to attach to', 100);`, AS.olivia);
    assert.equal(paidNow(id).total_minor, 0);
  });

  it("it is private to the owner, in the database: staff, customers and anonymous callers can neither read, add nor remove, and the tables are closed to every API role", () => {
    const id = order({ gross: 300000, packages: 1, expectedDeposit: 45000 });
    const entry = E(900 + (seq += 1));
    q(`select admin.add_order_paid_now('${id}', '${entry}', 'private note', 777)`, AS.olivia);
    for (const who of [AS.sam, AS.alice, AS.bob, AS.anon, AS.eve]) {
      refused(`select admin.order_paid_now('${id}');`, who);
      refused(`select admin.add_order_paid_now('${id}', '${E(900 + (seq += 1))}', 'x', 1);`, who);
      refused(`select admin.void_order_paid_now('${entry}', 1, 'nope');`, who);
      refused("select * from private.order_amount_paid_now;", who);
    }
    // the order page's own answer for the owner and for staff: staff's get_order carries nothing of it
    const staffOrder = q(`select admin.get_order('${id}')::text`, AS.sam);
    assert.doesNotMatch(staffOrder, /private note|paid_now|777/);
    const ownerOrder = q(`select admin.get_order('${id}')::text`, AS.olivia);
    assert.doesNotMatch(ownerOrder, /private note|paid_now/, "not even the owner's order read carries it: only its own function does");
    const grants = q("select count(*) from information_schema.role_table_grants where table_schema = 'private' and table_name in ('order_amount_paid_now', 'order_package_labels', 'order_package_archive') and grantee in ('anon', 'authenticated', 'service_role', 'public')", AS.superuser);
    assert.equal(grants, "0");
  });

  it("nothing else reads the tracker: no function but its own three mentions it, and none of the money functions does", () => {
    const readers = q(
      `select coalesce(string_agg(n.nspname || '.' || p.proname, ',' order by p.proname), '') from pg_proc p join pg_namespace n on n.oid = p.pronamespace
       where n.nspname in ('admin', 'private', 'public') and p.prokind = 'f' and pg_get_functiondef(p.oid) ilike '%order_amount_paid_now%'`,
      AS.superuser,
    );
    assert.deepEqual(readers.split(",").sort(), ["admin.add_order_paid_now", "admin.order_paid_now", "admin.void_order_paid_now", "private.record_registry"].sort());
  });
});
