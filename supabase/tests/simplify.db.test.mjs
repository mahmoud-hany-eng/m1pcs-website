// PLAT-0013: the simplified order, per-package tracking, vendor costs and PayLater, on a real PostgreSQL with the real migrations and synthetic fixtures (nothing hosted).
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { findPgBin } from "./harness.mjs";
import { AS, ID, startDatabase } from "./fixtures.mjs";

const haveServer = Boolean(findPgBin());
if (!haveServer && process.env.M1_REQUIRE_PG === "1") throw new Error("M1_REQUIRE_PG=1 but no PostgreSQL server programs were found (set PG_BIN)");
const suite = haveServer ? describe : describe.skip;

suite("simplified orders, packages, vendor costs and PayLater (PLAT-0013)", () => {
  let db;
  before(() => {
    db = startDatabase({ schedule: "confirmed" });
  });
  after(() => db?.stop());
  // one value: runs a script as `who` (committed) and returns the last line of its output
  const one = (script, who = AS.olivia) => {
    const r = db.cluster.psql(`begin;\n${who}\\pset tuples_only on\n\\pset format unaligned\n${script}\ncommit;`);
    assert.ok(r.ok, r.err);
    return r.out.trim().split("\n").filter((l) => l && l !== "BEGIN" && l !== "COMMIT").pop();
  };
  const create = (type, desc, packages, total, key, who = AS.olivia, customer = ID.custA) =>
    one(`select admin.create_simple_order('${customer}', ${type === null ? "null" : `'${type}'`}, '${desc}', ${packages}, ${total}, '${key}', (admin.preview_deposit(${total}) ->> 'amount_minor')::bigint);`, who);
  const denied = (script, who, pattern = /ERROR/) => {
    const r = db.cluster.psql(`begin;\n${who}${script}\nrollback;`);
    assert.ok(!r.ok, `expected an error, got: ${r.out}`);
    assert.match(r.err, pattern);
  };
  const scalar = (sql) => one(sql, AS.superuser);
  /** A new simplified order follows the current workflow: it takes shipment updates once it is in Live Tracking (after a real deposit and the real moves). */
  const toLive = (id) => {
    one(`select admin.transition_order('${id}', 'awaiting_deposit');`);
    one(`select admin.record_payment('${id}', 'deposit', ${scalar(`select deposit_required_minor from public.orders where id='${id}';`)}, 'cash');`);
    for (const to of ["deposit_received", "order_confirmed", "live_tracking"]) one(`select admin.transition_order('${id}', '${to}');`);
  };

  const ids = {};

  it("creates all three order types with an official number, one line, N packages, and no cost or payment", () => {
    ids.pc = create("whole_pc", "Ryzen 7 9800X3D + RTX 5070 Ti Gaming PC", 3, 339000, "simple-pc-1");
    ids.part = create("component", "Gigabyte RTX 5070 12GB", 1, 250000, "simple-part-1");
    ids.bundle = create("bundle", "Ryzen 5 9600X + Motherboard + 32GB RAM Bundle", 2, 180000, "simple-bundle-1");
    for (const [id, type, pk, total] of [[ids.pc, "whole_pc", 3, 339000], [ids.part, "component", 1, 250000], [ids.bundle, "bundle", 2, 180000]]) {
      assert.equal(scalar(`select order_type from public.orders where id='${id}';`), type);
      assert.equal(scalar(`select total_minor from public.orders where id='${id}';`), String(total));
      assert.equal(scalar(`select count(*) from public.order_packages where order_id='${id}';`), String(pk));
      assert.match(scalar(`select order_ref from public.orders where id='${id}';`), /^\d{2}1\d{3,}$/);
      assert.equal(scalar(`select count(*) from public.payments where order_id='${id}';`), "0");
      assert.equal(scalar(`select count(*) from private.order_costs where order_id='${id}';`), "0", "an unknown cost is never recorded as zero");
      assert.equal(scalar(`select count(*) from public.order_items where order_id='${id}';`), "1");
    }
  });

  it("is idempotent, validates the form and needs the permission", () => {
    assert.equal(create("whole_pc", "Ryzen 7 9800X3D + RTX 5070 Ti Gaming PC", 3, 339000, "simple-pc-1"), ids.pc);
    assert.equal(scalar(`select count(*) from public.order_packages where order_id='${ids.pc}';`), "3");
    const bad = (type, desc, n, total) =>
      denied(`select admin.create_simple_order('${ID.custA}', ${type === null ? "null" : `'${type}'`}, '${desc}', ${n}, ${total}, 'bad-${Math.random()}', 0);`, AS.olivia, /22023|choose|describe|packages|price/);
    bad(null, "A PC", 1, 1000);
    bad("laptop", "A PC", 1, 1000);
    bad("whole_pc", "x", 1, 1000);
    bad("whole_pc", "two\nlines", 1, 1000);
    bad("whole_pc", "A PC", 0, 1000);
    bad("whole_pc", "A PC", 21, 1000);
    bad("whole_pc", "A PC", 1, 0);
    denied(`select admin.create_simple_order('${ID.custA}', 'component', 'A part', 1, 1000, 'anon-1', 0);`, AS.anon, /permission denied|ERROR/);
    denied(`select admin.create_simple_order('${ID.custA}', 'component', 'A part', 1, 1000, 'alice-1', 0);`, AS.alice, /permission denied|not allowed|ERROR/);
  });

  it("each package has its own tracking record and history; another package can be added; nothing else is touched", () => {
    toLive(ids.pc);
    const pk = (n) => scalar(`select id from public.order_packages where order_id='${ids.pc}' and position=${n};`);
    const [p1, p2, p3] = [pk(1), pk(2), pk(3)];
    one(`select admin.update_order_package('${p2}', 'AB123456', 'Aramex', 'shipped', 'Left the warehouse');`);
    one(`select admin.update_order_package('${p2}', 'AB123456', 'Aramex', 'in_transit', null);`);
    assert.equal(scalar(`select count(*) from public.order_package_events where package_id='${p2}';`), "2");
    assert.equal(scalar(`select count(*) from public.order_package_events where package_id in ('${p1}','${p3}');`), "0");
    assert.equal(scalar(`select status from public.order_packages where id='${p2}';`), "in_transit");
    assert.equal(scalar(`select status from public.order_packages where id='${p1}';`), "not_ordered");
    // nothing changed: no new history line
    assert.equal(JSON.parse(one(`select admin.update_order_package('${p2}', 'AB123456', 'Aramex', 'in_transit', null)::text;`)).changed, false);
    const view = JSON.parse(one(`select admin.order_packages('${ids.pc}')::text;`));
    assert.equal(view.packages.length, 3);
    assert.equal(view.packages[1].events[0].status, "in_transit");
    assert.equal(JSON.parse(one(`select admin.add_order_package('${ids.pc}')::text;`)).position, 4);
    denied(`select admin.update_order_package('${p1}', null, null, 'flying', null);`, AS.olivia, /22023|choose/);
    // the order's own tracking, status and money are untouched by package work
    assert.equal(scalar(`select count(*) from public.order_tracking_events where order_id='${ids.pc}';`), "0");
  });

  it("customers see only the packages of their own orders and can write nothing", () => {
    const own = ids.pc; // custA belongs to alice
    assert.equal(scalar(`select count(*) from public.order_packages where order_id='${own}';`), "4");
    assert.equal(one(`select count(*) from public.order_packages;`, AS.alice), String(Number(scalar(`select count(*) from public.order_packages p join public.orders o on o.id=p.order_id where o.customer_id='${ID.custA}';`))));
    assert.equal(one(`select count(*) from public.order_packages where order_id='${own}';`, AS.bob), "0");
    assert.equal(one(`select count(*) from public.order_package_events;`, AS.bob), "0");
    denied(`select count(*) from public.order_packages;`, AS.anon, /permission denied/);
    denied(`update public.order_packages set status='delivered' where order_id='${own}';`, AS.alice, /permission denied/);
    denied(`insert into public.order_packages (order_id, position) values ('${own}', 9);`, AS.alice, /permission denied/);
    denied(`select admin.update_order_package(id, null, null, 'delivered', null) from public.order_packages limit 1;`, AS.alice, /permission denied|ERROR/);
    denied(`select * from private.order_paylater;`, AS.alice, /permission denied/);
  });

  it("a legacy order has no package rows and the existing tracking and order data are untouched", () => {
    const legacy = scalar(`select id from public.orders where order_type is null order by created_at limit 1;`);
    assert.ok(legacy);
    assert.equal(scalar(`select count(*) from public.order_packages where order_id='${legacy}';`), "0");
    assert.equal(JSON.parse(one(`select admin.order_packages('${legacy}')::text;`)).packages.length, 0);
  });

  it("a direct cost records its vendor, is an actual cost dated by the server, and never overwrites an earlier category", () => {
    const entry = scalar("select gen_random_uuid();");
    one(`select admin.add_order_cost_simple('${ids.pc}', '${entry}', 'Amazon US', 'RTX 5070 Ti', 150000);`);
    assert.equal(scalar(`select category||'/'||cost_kind||'/'||amount_minor||'/'||vendor from private.order_costs where id='${entry}';`), "other/actual/150000/Amazon US");
    assert.equal(scalar(`select incurred_on = (now() at time zone 'Asia/Qatar')::date from private.order_costs where id='${entry}';`), "t");
    assert.equal(JSON.parse(one(`select admin.order_cost_vendors('${ids.pc}')::text;`))[entry], "Amazon US");
    // replay with the same entry id records nothing twice
    one(`select admin.add_order_cost_simple('${ids.pc}', '${entry}', 'Amazon US', 'RTX 5070 Ti', 150000);`);
    assert.equal(scalar(`select count(*) from private.order_costs where order_id='${ids.pc}';`), "1");
    denied(`select admin.add_order_cost_simple('${ids.pc}', gen_random_uuid(), 'Walmart', 'RTX', 100);`, AS.olivia, /22023|choose the vendor/);
    denied(`select admin.add_order_cost_simple('${ids.pc}', gen_random_uuid(), 'Aramex', 'Shipping charges', 100);`, AS.alice, /permission denied|ERROR/);
    denied(`select admin.order_cost_vendors('${ids.pc}');`, AS.alice, /permission denied|ERROR/);
    // an earlier-style entry (a category, no vendor) stays vendor-less
    one(`select admin.add_order_cost('${ids.pc}', gen_random_uuid(), 'components', 'Old style', 500, 'actual', null, null, null);`);
    assert.equal(scalar(`select count(*) from private.order_costs where order_id='${ids.pc}' and vendor is null and category='components';`), "1");
  });

  it("PayLater is recorded but never counted as received: the paid amount, balance and deposit are unchanged", () => {
    const before = scalar(`select amount_paid_minor||'/'||balance_due_minor from public.orders where id='${ids.part}';`);
    one(`select admin.record_paylater('${ids.part}', 'card', 100000);`);
    assert.equal(scalar(`select amount_paid_minor||'/'||balance_due_minor from public.orders where id='${ids.part}';`), before);
    assert.equal(scalar(`select count(*) from public.payments where order_id='${ids.part}';`), "0");
    assert.equal(JSON.parse(one(`select admin.order_paylater('${ids.part}')::text;`)).length, 1);
    denied(`select admin.record_paylater('${ids.part}', 'card', 100000);`, AS.olivia, /just recorded/);
    denied(`select admin.record_paylater('${ids.part}', 'card', 999999999);`, AS.olivia, /exceed/);
    denied(`select admin.record_paylater('${ids.part}', 'bank_transfer', 100);`, AS.olivia, /22023|payment method/);
    denied(`select admin.record_paylater('${ids.part}', 'card', 100);`, AS.alice, /permission denied|ERROR/);
  });

  it("payment types and methods map to the existing ledger and the balance stays exact", () => {
    one(`select admin.record_payment('${ids.bundle}', 'deposit', 50000, 'fawran', null, null, null, null, 'pay-dep-1', 0);`);
    one(`select admin.record_payment('${ids.bundle}', 'balance', 130000, 'cash', null, null, null, null, 'pay-bal-1', 50000);`);
    assert.equal(scalar(`select amount_paid_minor||'/'||balance_due_minor from public.orders where id='${ids.bundle}';`), "180000/0");
    denied(`select admin.record_payment('${ids.bundle}', 'balance', 100, 'card', null, null, null, null, 'pay-over-1', 180000);`, AS.olivia, /exceed/);
  });

  it("the deletion registry counts and removes the new tables with their order", () => {
    const pv = one(`select admin.records_delete_preview(array[]::uuid[], array['${ids.pc}']::uuid[])::text;`);
    assert.match(pv, /Packages/);
    const reg = scalar("select count(*) from private.record_registry() where tbl in ('public.order_packages','public.order_package_events','private.order_package_event_authors','private.order_paylater');");
    assert.equal(reg, "4");
  });
});
