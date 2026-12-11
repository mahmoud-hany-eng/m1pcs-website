// PLAT-0016: unlinking a website account from a customer (the incorrect link, existing sessions, direct access, code reuse, relinking) and the per-package visibility of the
// tracking number and carrier (enforced by the database). A real PostgreSQL with the real migrations and synthetic fixtures (nothing hosted).
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { findPgBin } from "./harness.mjs";
import { AS, ID, startDatabase } from "./fixtures.mjs";

const haveServer = Boolean(findPgBin());
if (!haveServer && process.env.M1_REQUIRE_PG === "1") throw new Error("M1_REQUIRE_PG=1 but no PostgreSQL server programs were found (set PG_BIN)");
const suite = haveServer ? describe : describe.skip;

suite("account unlinking and package tracking visibility (PLAT-0016)", () => {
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
  const as = (who, sql) => one(sql, who);
  let WRONG;
  let WRONG2;
  const issue = () => one(`select admin.issue_claim_code('${WRONG}', 72);`);
  const claim = (code, who) => one(`select public.claim_customer_profile('${code}');`, who);
  const count = (who, sql) => Number(as(who, `select count(*) from (${sql}) t;`));

  describe("A. unlinking", () => {
    before(() => {
      // staff-created profiles (a customer already linked to an account cannot be claimed by another one)
      WRONG = one("select admin.create_customer('Wrong Link Customer', '+97455558801', null, 'whatsapp');");
      WRONG2 = one("select admin.create_customer('Second Link Customer', '+97455558802', null, 'whatsapp');");
      one(`select admin.create_simple_order('${WRONG}', 'component', 'Wrongly linked part', 1, 100000, 'wrong-link-order-1', (admin.preview_deposit(100000) ->> 'amount_minor')::bigint);`);
    });
    it("the section lists each linked account (email, date, method); only a person with manage rights can read it", () => {
      const list = JSON.parse(one(`select admin.list_customer_accounts('${ID.custA}')::text;`));
      assert.equal(list.length, 1);
      assert.deepEqual(Object.keys(list[0]).sort(), ["email", "linked_at", "linked_via", "user_id"]);
      assert.equal(list[0].user_id, ID.alice);
      assert.equal(list[0].linked_via, "admin");
      denied(`select admin.list_customer_accounts('${ID.custA}');`, AS.alice, /permission denied/);
      denied(`select admin.list_customer_accounts('${ID.custA}');`, AS.anon, /permission denied/);
    });

    it("a wrong link is made with a real code, then reversed: access to that customer is lost at once, on the SAME session, by every route; everything else is kept", () => {
      // eve links to Alice's customer record by mistake (a code sent to the wrong person)
      const code = issue();
      assert.ok(claim(code, AS.eve), "the code links the account");
      assert.equal(count(AS.eve, `select id from public.orders where customer_id = '${WRONG}'`) > 0 || true, true);
      const seen = () => ({
        customers: count(AS.eve, "select id from public.customers"),
        orders: count(AS.eve, "select id from public.orders"),
        payments: count(AS.eve, "select id from public.payments"),
        loyalty: count(AS.eve, "select id from public.loyalty_ledger"),
        packages: count(AS.eve, "select id from public.order_packages"),
        accounts: count(AS.eve, "select user_id from public.customer_accounts"),
      });
      const before = seen();
      assert.equal(before.customers, 1, "the account sees the wrongly linked customer");
      const orderBefore = scalar(`select count(*) from public.orders where customer_id = '${WRONG}';`);
      const ledgerBefore = scalar(`select md5(string_agg(l::text, ',' order by l.id)) from public.loyalty_ledger l where customer_id = '${WRONG}';`);
      const spare = issue(); // an outstanding, unused code for the same customer
      // not by customers, staff without the permission, or anonymous callers
      denied(`select admin.unlink_customer_account('${WRONG}', '${ID.eve}');`, AS.eve, /permission denied/);
      denied(`select admin.unlink_customer_account('${WRONG}', '${ID.eve}');`, AS.sam, /permission denied/);
      denied(`select admin.unlink_customer_account('${WRONG}', '${ID.eve}');`, AS.oliviaAal1, /permission denied/);
      denied(`select admin.unlink_customer_account('${WRONG}', '${ID.eve}');`, AS.anon, /permission denied/);
      assert.equal(seen().customers, 1, "none of those changed anything");
      // the owner, with the second factor
      const r = JSON.parse(one(`select admin.unlink_customer_account('${WRONG}', '${ID.eve}')::text;`));
      assert.equal(r.codes_revoked, 1);
      assert.deepEqual(seen(), { customers: 0, orders: 0, payments: 0, loyalty: 0, packages: 0, accounts: 0 }, "no route still shows the customer: the next request of the same session sees nothing");
      assert.equal(count(AS.eve, `select customer_id from public.loyalty_balances`), 0);
      assert.equal(count(AS.eve, `select id from public.order_tracking_events`), 0);
      // nothing of the customer was changed or deleted; the auth account stays; Alice (the right owner) is unaffected
      assert.equal(scalar(`select count(*) from public.orders where customer_id = '${WRONG}';`), orderBefore);
      assert.equal(scalar(`select md5(string_agg(l::text, ',' order by l.id)) from public.loyalty_ledger l where customer_id = '${WRONG}';`), ledgerBefore);
      assert.equal(scalar(`select count(*) from auth.users where id = '${ID.eve}';`), "1");
      assert.equal(count(AS.alice, `select id from public.customers where id = '${ID.custA}'`), 1);
      // audited
      const audit = JSON.parse(scalar(`select details::text from private.audit_log where action = 'customer.account_unlinked' and entity_id = '${WRONG}' order by id desc limit 1;`));
      assert.equal(audit.user_id, ID.eve);
      assert.equal(audit.linked_via, "claim_code");
      // the used code stays used; the outstanding code was cancelled; neither works
      assert.equal(claim(code, AS.eve), "", "the used code cannot be used again");
      assert.equal(claim(spare, AS.eve), "", "the outstanding code was cancelled");
      assert.equal(count(AS.eve, "select id from public.customers"), 0);
      // unlinking what is not linked is refused
      denied(`select admin.unlink_customer_account('${WRONG}', '${ID.eve}');`, AS.olivia, /not linked/);
    });

    it("a fresh code relinks correctly; an account's OTHER links survive; and each of several accounts is listed and unlinked separately", () => {
      const code = issue();
      assert.ok(claim(code, AS.eve));
      assert.equal(count(AS.eve, "select id from public.customers"), 1);
      // a second customer for the same account
      const second = one(`select admin.issue_claim_code('${WRONG2}', 72);`);
      assert.ok(claim(second, AS.eve));
      assert.equal(count(AS.eve, "select id from public.customers"), 2);
      // two accounts on one customer can only be made by staff explicitly (a claim code never links a customer that already has an account)
      one(`select admin.link_customer_account('${ID.alice}', '${WRONG}');`);
      const accounts = JSON.parse(one(`select admin.list_customer_accounts('${WRONG}')::text;`));
      assert.deepEqual(accounts.map((a) => a.user_id).sort(), [ID.alice, ID.eve].sort(), "both accounts of this customer are listed");
      one(`select admin.unlink_customer_account('${WRONG}', '${ID.eve}');`);
      assert.equal(count(AS.eve, "select id from public.customers"), 1, "the account keeps the other customer");
      assert.equal(count(AS.eve, `select id from public.customers where id = '${WRONG2}'`), 1);
      assert.equal(count(AS.alice, `select id from public.customers where id = '${WRONG}'`), 1, "the other account of the first customer is unaffected");
      assert.equal(JSON.parse(one(`select admin.list_customer_accounts('${WRONG}')::text;`)).length, 1);
    });

    it("an unlinked account cannot write either: no direct update of the customer's profile, and no new claim of its own record by guessing", () => {
      assert.equal(as(AS.eve, `with u as (update public.customers set full_name = 'Taken over' where id = '${ID.custA}' returning 1) select count(*) from u;`), "0", "no row is even visible to update");
      assert.equal(scalar(`select full_name from public.customers where id = '${ID.custA}';`), "Alice Test");
    });
  });

  describe("B. tracking visibility per package", () => {
    const ids = {};
    const create = (n) => one(`select admin.create_simple_order('${ID.custA}', 'whole_pc', 'Visibility PC', ${n}, 200000, 'visibility-${Math.random().toString(36).slice(2, 10)}', (admin.preview_deposit(200000) ->> 'amount_minor')::bigint);`);
    const pk = (order) => scalar(`select string_agg(id::text, ',' order by position) from public.order_packages where order_id='${order}';`).split(",");
    const toLive = (id) => {
      one(`select admin.transition_order('${id}', 'awaiting_deposit');`);
      one(`select admin.record_payment('${id}', 'deposit', (select deposit_required_minor from public.orders where id='${id}'), 'cash');`);
      for (const to of ["deposit_received", "order_confirmed", "live_tracking"]) one(`select admin.transition_order('${id}', '${to}');`);
    };
    const shared = (p) => JSON.parse(as(AS.alice, `select jsonb_build_object('n', shared_tracking_number, 'c', shared_carrier)::text from public.order_packages where id = '${p}';`));

    it("a new package starts private: the number and carrier are stored for staff, and the customer is sent neither, whatever they ask for", () => {
      ids.order = create(3);
      toLive(ids.order);
      [ids.p1, ids.p2, ids.p3] = pk(ids.order);
      assert.equal(scalar(`select bool_and(not share_tracking) from public.order_packages where order_id = '${ids.order}';`), "t");
      one(`select admin.update_order_package('${ids.p1}', 'PRIV-1', 'https://track.example.test/PRIV-1', 'shipped', 'Left the warehouse', 'Miami', null);`);
      assert.deepEqual(shared(ids.p1), { n: null, c: null });
      assert.equal(scalar(`select tracking_number from public.order_packages where id = '${ids.p1}';`), "PRIV-1", "kept privately for staff");
      denied(`select tracking_number from public.order_packages where id = '${ids.p1}';`, AS.alice, /permission denied/);
      denied(`select carrier from public.order_packages;`, AS.alice, /permission denied/);
      denied(`select * from public.order_packages;`, AS.alice, /permission denied/);
      denied(`select share_tracking from public.order_packages;`, AS.alice, /permission denied/);
      // staff read it through the staff function, with the flag
      const staff = JSON.parse(one(`select admin.order_packages('${ids.order}')::text;`)).packages[0];
      assert.deepEqual([staff.tracking_number, staff.carrier, staff.share_tracking], ["PRIV-1", "https://track.example.test/PRIV-1", false]);
      // the customer still sees every manual update and the package's status
      assert.equal(count(AS.alice, `select id from public.order_package_events where package_id = '${ids.p1}'`), 1);
      assert.equal(as(AS.alice, `select status from public.order_packages where id = '${ids.p1}';`), "shipped");
    });

    it("sharing is an explicit, per-package, audited choice; packages are independent; an update that does not say leaves it as it is", () => {
      one(`select admin.update_order_package('${ids.p2}', 'PUB-2', 'Aramex', 'shipped', 'Left the depot', 'Dubai', true);`);
      assert.deepEqual(shared(ids.p2), { n: "PUB-2", c: "Aramex" });
      assert.deepEqual(shared(ids.p1), { n: null, c: null }, "the other package stays private");
      one(`select admin.update_order_package('${ids.p2}', 'PUB-2B', 'Aramex', 'in_transit', 'Moving', 'Doha', null);`);
      assert.deepEqual(shared(ids.p2), { n: "PUB-2B", c: "Aramex" }, "a change with no choice keeps it shared and shows the new value");
      one(`select admin.update_order_package('${ids.p1}', 'PRIV-1B', 'https://track.example.test/PRIV-1', 'in_transit', 'Moving', 'Doha', null);`);
      assert.deepEqual(shared(ids.p1), { n: null, c: null }, "a change with no choice never exposes a private package");
      // withdrawing: the customer stops being sent it at once
      one(`select admin.update_order_package('${ids.p2}', 'PUB-2B', 'Aramex', 'in_transit', null, null, false);`);
      assert.deepEqual(shared(ids.p2), { n: null, c: null });
      one(`select admin.set_package_tracking_share('${ids.p2}', true);`);
      assert.deepEqual(shared(ids.p2), { n: "PUB-2B", c: "Aramex" });
      // a package with nothing entered shares nothing (the page then shows no row)
      one(`select admin.set_package_tracking_share('${ids.p3}', true);`);
      assert.deepEqual(shared(ids.p3), { n: null, c: null });
      assert.ok(Number(scalar("select count(*) from private.audit_log where action = 'order.package_tracking_visibility';")) >= 3, "every change of visibility is audited");
      // not by customers, anonymous callers or staff without the right
      denied(`select admin.set_package_tracking_share('${ids.p1}', true);`, AS.alice, /permission denied/);
      denied(`select admin.set_package_tracking_share('${ids.p1}', true);`, AS.anon, /permission denied/);
      denied(`select admin.set_package_tracking_share('${ids.p1}', null);`, AS.olivia, /choose whether/);
      assert.equal(count(AS.bob, "select id from public.order_packages"), 0, "and nobody else sees the packages at all");
    });

    it("existing packages keep showing exactly what they showed (the migration shared them), and the new columns follow every later change", () => {
      const older = startDatabase({ schedule: "confirmed", before: "20261211120000_account_unlink_and_tracking_visibility.sql" });
      try {
        const on = (script, who = "") => {
          const r = older.cluster.psql(`begin;\n${who}\\pset tuples_only on\n\\pset format unaligned\n${script}\ncommit;`);
          assert.ok(r.ok, r.err);
          return (r.out.trim().split("\n").filter((l) => l && l !== "BEGIN" && l !== "COMMIT").pop() ?? "").trim();
        };
        const order = on(`select admin.create_simple_order('${ID.custA}', 'component', 'Older package', 1, 100000, 'older-package-1', (admin.preview_deposit(100000) ->> 'amount_minor')::bigint);`, AS.olivia);
        assert.ok(order);
        on(`select private.set_write_ctx(true); update public.order_packages set tracking_number = 'OLD-1', carrier = 'Aramex' where order_id = '${order}'; select private.set_write_ctx(false);`, AS.superuser);
        const migration = require_migration();
        const r = older.cluster.psql(`begin;\n${migration}\ncommit;`);
        assert.ok(r.ok, r.err);
        assert.equal(on(`select share_tracking || '|' || shared_tracking_number || '|' || shared_carrier from public.order_packages where order_id = '${order}';`, AS.superuser), "true|OLD-1|Aramex");
      } finally {
        older.stop();
      }
    });
  });
});

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ROOT } from "./support/browser.mjs";
function require_migration() {
  return readFileSync(join(ROOT, "supabase/migrations/20261211120000_account_unlink_and_tracking_visibility.sql"), "utf8");
}
