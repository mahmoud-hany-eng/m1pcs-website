// PLAT-0017: one customer after a claim (the staff-created profile is merged into the customer's own profile), the owner's reconciliation and reversal, and customer access to
// shared receipts. A real PostgreSQL with the real migrations and synthetic fixtures (nothing hosted).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { findPgBin } from "./harness.mjs";
import { AS, ID, startDatabase } from "./fixtures.mjs";
import { asRole } from "./harness.mjs";
import { ROOT } from "./support/browser.mjs";

const FRANK = "00000000-0000-4000-8000-0000000000f7";
const AS_FRANK = asRole({ sub: FRANK });

const haveServer = Boolean(findPgBin());
if (!haveServer && process.env.M1_REQUIRE_PG === "1") throw new Error("M1_REQUIRE_PG=1 but no PostgreSQL server programs were found (set PG_BIN)");
const suite = haveServer ? describe : describe.skip;
const PDF = "'\\x255044462d312e340a25e2e3cfd30a312030206f626a3c3c3e3e0a656e646f626a0a'::bytea";

suite("customer unification, merge reversal and customer receipts (PLAT-0017)", () => {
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
  const staffCustomer = (name) => one(`select admin.create_customer('${name}', '+9745555${String(1000 + ++seq)}', null, 'whatsapp');`);
  const order = (customer, total = 100000) => one(`select admin.create_simple_order('${customer}', 'component', 'Part for ${customer.slice(0, 4)}', 1, ${total}, 'unify-${++seq}-key', (admin.preview_deposit(${total}) ->> 'amount_minor')::bigint);`);
  const pay = (id, amount, purpose = "deposit") => one(`select admin.record_payment('${id}', '${purpose}', ${amount}, 'cash');`);
  const code = (customer) => one(`select admin.issue_claim_code('${customer}', 72);`);
  const claim = (c, who) => one(`select public.claim_customer_profile('${c}');`, who);
  const points = (customer) => Number(scalar(`select coalesce(sum(points), 0) from public.loyalty_ledger where customer_id = '${customer}';`));
  const visibleCustomers = () => Number(scalar("select count(*) from public.customers where merged_into is null;"));
  const snapshot = (orders) => scalar(`select md5(string_agg(o.id::text || o.order_ref || o.total_minor || o.amount_paid_minor || o.status || o.created_at::text, ',' order by o.id)) from public.orders o where o.id in (${orders.map((o) => `'${o}'`).join(",")});`);
  const ids = {};

  describe("A. a successful claim leaves ONE customer", () => {
    it("the claimed record stays the customer (PLAT-0030); the sign-up profile is archived; orders, payments and points move without a copy; numbers and amounts are unchanged", () => {
      ids.eveProfile = one(`select public.create_my_customer_profile('Eve Website', '+97455559001', 'eve.site@example.test');`, AS.eve);
      ids.s1 = staffCustomer("Eve WhatsApp");
      ids.o1 = order(ids.s1, 100000);
      ids.o2 = order(ids.s1, 60000);
      pay(ids.o1, scalar(`select deposit_required_minor from public.orders where id='${ids.o1}';`));
      one(`select admin.adjust_loyalty('${ids.s1}', 500, 'goodwill', 'unify-points-1');`);
      const orderNumbers = scalar(`select string_agg(order_ref, ',' order by order_ref) from public.orders where customer_id = '${ids.s1}';`);
      const before = snapshot([ids.o1, ids.o2]);
      const pointsBefore = points(ids.eveProfile) + points(ids.s1);
      const customersBefore = visibleCustomers();
      const paymentsBefore = scalar("select count(*) || ':' || sum(amount_minor) from public.payments;");
      const ledgerRealBefore = scalar("select sum(points) from public.loyalty_ledger;");
      const result = claim(code(ids.s1), AS.eve);
      assert.equal(result, ids.s1, "the answer is the existing customer record");
      // one active profile
      assert.equal(visibleCustomers(), customersBefore - 1);
      assert.equal(scalar(`select merged_into from public.customers where id = '${ids.eveProfile}';`), ids.s1);
      const p = JSON.parse(scalar(`select jsonb_build_object('name', full_name, 'email', email, 'code', customer_code)::text from public.customers where id = '${ids.s1}';`));
      assert.equal(p.name, "Eve WhatsApp", "the existing record keeps its own name (and number)");
      // ownership moved, numbers and money did not change
      assert.equal(scalar(`select count(*) from public.orders where customer_id = '${ids.s1}' and id in ('${ids.o1}','${ids.o2}');`), "2");
      assert.equal(scalar(`select string_agg(order_ref, ',' order by order_ref) from public.orders where customer_id = '${ids.s1}' and id in ('${ids.o1}','${ids.o2}');`), orderNumbers);
      assert.equal(snapshot([ids.o1, ids.o2]), before, "order numbers, totals, paid amounts, statuses and dates are exactly what they were");
      assert.equal(scalar("select count(*) || ':' || sum(amount_minor) from public.payments;"), paymentsBefore, "no payment was copied or changed");
      // points: moved by two entries, never duplicated
      assert.equal(points(ids.eveProfile) + points(ids.s1), pointsBefore);
      assert.equal(points(ids.eveProfile), 0);
      assert.equal(points(ids.s1), 500);
      assert.equal(scalar("select sum(points) from public.loyalty_ledger;"), ledgerRealBefore, "the ledger total is unchanged");
      // the account sees the orders through the primary; staff lists show one customer
      assert.equal(Number(scalar(`select count(*) from public.customer_accounts where user_id = '${ID.eve}';`)), 1, "the account is linked to ONE profile");
      assert.equal(Number(as(AS.eve, "select count(*) from public.orders;")), 2);
      assert.equal(Number(one(`select count(*) from admin.search_customers('Eve');`)), 1, "search finds one");
      const page = json(`select admin.list_customers_page('Eve', 'newest', 1, 50)::text;`);
      assert.equal(page.rows.filter((r) => r.full_name.startsWith("Eve")).length, 1, "the list shows one");
      // the archived profile takes no new order
      denied(`select admin.create_simple_order('${ids.eveProfile}', 'component', 'Later order', 1, 50000, 'unify-late-key', 0);`, AS.olivia, /merged into/);
      ids.moved = [ids.o1, ids.o2];
      ids.snapshot = before;
    });

    it("a replayed, expired or revoked code fails safely and changes nothing", () => {
      const first = code(ids.s1);
      assert.equal(scalar(`select count(*) from private.customer_claim_codes where customer_id = '${ids.s1}' and used_at is null and revoked_at is null;`), "1");
      // a code issued for an archived profile cannot be redeemed
      assert.equal(claim(first, AS.eve), "");
      const used = code(ids.s1);
      assert.equal(claim(used, AS.alice), "", "nobody else can claim the archived profile");
      // an expired code
      const exp = one(`select admin.issue_claim_code('${staffCustomer("Expiry Test")}', 24);`);
      scalar("update private.customer_claim_codes set expires_at = now() - interval '1 minute' where used_at is null and revoked_at is null and code_hash = sha256(convert_to('" + exp.replaceAll("-", "") + "', 'UTF8'));");
      assert.equal(claim(exp, AS.eve), "");
      assert.equal(visibleCustomers() > 0, true);
    });

    it("a customer who already belongs to ANOTHER website account is never claimed; the account keeps what it has", () => {
      const before = snapshot(ids.moved);
      const c = code(ID.custA); // Alice's profile (linked to Alice's account)
      assert.equal(claim(c, AS.eve), "");
      assert.equal(scalar(`select count(*) from public.customer_accounts where customer_id = '${ID.custA}';`), "1");
      assert.equal(snapshot(ids.moved), before);
    });

    it("an account with no profile of its own is simply linked (as before), and claiming twice does not duplicate anything", () => {
      const lone = staffCustomer("Lone WhatsApp");
      const o = order(lone, 80000);
      const lonePoints = points(lone);
      const c = code(lone);
      // Bob's own profile was linked by staff (not made by him at sign-up), so there is no primary to merge into: the claim is a plain link, exactly as before
      assert.equal(claim(c, AS.bob), lone);
      assert.equal(scalar(`select count(*) from public.customer_accounts where user_id = '${ID.bob}';`), "2");
      assert.equal(points(lone), lonePoints);
      assert.equal(claim(c, AS.bob), "", "the used code cannot be replayed");
      assert.equal(scalar(`select merged_into is null from public.customers where id = '${lone}';`), "t");
      assert.ok(o);
    });
  });

  describe("B. reversing a merge", () => {
    it("the owner sees the impact; staff and customers cannot reverse; the original profile, orders and points come back; the code stays used; access is revoked at once", () => {
      const overview = json(`select admin.customer_merge_overview('${ids.s1}')::text;`);
      assert.equal(overview.merges.length, 1);
      const m = overview.merges[0];
      assert.deepEqual([m.orders, m.points, m.status, m.blockers.length], [0, 0, "active", 0]);
      assert.equal(m.source.full_name, "Eve Website");
      denied(`select admin.reverse_customer_merge('${m.merge_id}');`, AS.sam, /permission denied/);
      denied(`select admin.reverse_customer_merge('${m.merge_id}');`, AS.eve, /permission denied/);
      denied(`select admin.reverse_customer_merge('${m.merge_id}');`, AS.oliviaAal1, /permission denied/);
      const accountOrdersBefore = Number(as(AS.eve, "select count(*) from public.orders;"));
      assert.equal(accountOrdersBefore, 2);
      one(`select admin.reverse_customer_merge('${m.merge_id}');`);
      assert.equal(scalar(`select merged_into is null from public.customers where id = '${ids.eveProfile}';`), "t", "the sign-up profile is active again");
      assert.equal(scalar(`select count(*) from public.orders where customer_id = '${ids.s1}';`), "2");
      assert.equal(snapshot(ids.moved), ids.snapshot, "orders are exactly what they were, numbers and amounts included");
      assert.equal(points(ids.s1), 500);
      assert.equal(points(ids.eveProfile), 0);
      // the account keeps its own profile and its login; it cannot see the restored orders (existing session, same request path)
      assert.equal(Number(as(AS.eve, "select count(*) from public.orders;")), 0);
      assert.equal(Number(as(AS.eve, "select coalesce(sum(points), 0) from public.loyalty_ledger;")), 0, "the account's own balance is back to what it was (the move and its return are both in the history)");
      assert.equal(scalar(`select count(*) from auth.users where id = '${ID.eve}';`), "1");
    });

    it("an ambiguous reversal is refused (points used after the merge; points recorded on a moved order), and nothing is guessed or adjusted", () => {
      // only what the SIGN-UP profile held moves, so that is what can become ambiguous
      const s2 = staffCustomer("Ambiguous WhatsApp");
      const o = order(ids.eveProfile, 90000);
      one(`select admin.adjust_loyalty('${ids.eveProfile}', 300, 'goodwill', 'unify-points-2');`);
      const eveAgain = s2;
      const c = code(s2);
      assert.equal(claim(c, AS.eve), eveAgain);
      const mid = json(`select admin.customer_merge_overview('${eveAgain}')::text;`).merges.find((x) => x.status === "active").merge_id;
      // the customer spends some of the points on a new order of their own
      const own = order(eveAgain, 100000);
      one(`select private.set_write_ctx(true); insert into public.loyalty_ledger (customer_id, order_id, entry_type, points, description) values ('${eveAgain}', '${own}', 'redemption', -200, 'spent'); select private.set_write_ctx(false);`, AS.superuser);
      const blockers = json(`select admin.customer_merge_overview('${eveAgain}')::text;`).merges.find((x) => x.merge_id === mid).blockers;
      assert.match(JSON.stringify(blockers), /partly used/);
      denied(`select admin.reverse_customer_merge('${mid}');`, AS.olivia, /cannot be reversed safely/);
      assert.equal(scalar(`select merged_into from public.customers where id = '${ids.eveProfile}';`), eveAgain, "nothing changed");
      assert.equal(scalar(`select customer_id from public.orders where id = '${o}';`), eveAgain);
      // a points entry on a moved order after the merge is also ambiguous
      one(`select private.set_write_ctx(true); insert into public.loyalty_ledger (customer_id, order_id, entry_type, points, description) values ('${eveAgain}', '${o}', 'award', 50, 'late award'); select private.set_write_ctx(false);`, AS.superuser);
      assert.match(JSON.stringify(json(`select admin.customer_merge_overview('${eveAgain}')::text;`).merges.find((x) => x.merge_id === mid).blockers), /after the merge/);
      ids.keep = { s2, mid };
    });

    it("an unrelated, legitimate merge is untouched by reversing another one", () => {
      assert.equal(scalar(`select count(*) from private.customer_merges where status = 'active';`), "1");
      assert.equal(scalar(`select merged_into from public.customers where id = '${ids.eveProfile}';`), ids.keep.s2);
    });
  });

  describe("C. reconciling an existing linked duplicate (explicit, owner only)", () => {
    it("two profiles linked to the same account stay separate until the owner merges them; then one remains, and it can be reversed", () => {
      scalar(`insert into auth.users (id, email) values ('${FRANK}', 'frank.login@example.test');`);
      const own = one(`select public.create_my_customer_profile('Frank Website', '+97455559002', 'frank.site@example.test');`, AS_FRANK);
      const dupe = staffCustomer("Frank Duplicate");
      const o = order(dupe, 70000);
      one(`select admin.link_customer_account('${FRANK}', '${dupe}');`);
      // nothing merged automatically; the owner sees the duplicate with its impact
      assert.equal(scalar(`select merged_into is null from public.customers where id = '${dupe}';`), "t");
      const ov = json(`select admin.customer_merge_overview('${own}')::text;`);
      assert.equal(ov.duplicates.length >= 1, true);
      assert.ok(ov.duplicates.some((d) => d.customer_id === dupe && d.orders === 1));
      denied(`select admin.merge_customer_profiles('${own}', '${dupe}');`, AS.sam, /permission denied/);
      denied(`select admin.merge_customer_profiles('${dupe}', '${own}');`, AS.olivia, /not both linked|primary/);
      const r = json(`select admin.merge_customer_profiles('${own}', '${dupe}')::text;`);
      assert.ok(r.merge_id);
      assert.equal(scalar(`select customer_id from public.orders where id = '${o}';`), own);
      assert.equal(scalar(`select count(*) from public.customer_accounts where user_id = '${FRANK}' and customer_id = '${dupe}';`), "0", "the archived profile's link is removed");
      one(`select admin.reverse_customer_merge('${r.merge_id}');`);
      assert.equal(scalar(`select customer_id from public.orders where id = '${o}';`), dupe);
      assert.equal(scalar(`select count(*) from public.customer_accounts where user_id = '${FRANK}' and customer_id = '${dupe}';`), "0", "the claim-based link is NOT restored (PLAT-0017 fix): the account no longer sees the returned orders");
      assert.equal(scalar(`select count(*) from public.customer_accounts where user_id = '${FRANK}' and customer_id = '${own}' and linked_via = 'self_signup';`), "1", "the customer's own self-signup link is untouched");
    });
  });


  describe("E. reversal returns only what was moved, and never touches the customer's own profile or sign-in link (PLAT-0017 fix)", () => {
    const GRACE = "00000000-0000-4000-8000-0000000000e1";
    const HEIDI = "00000000-0000-4000-8000-0000000000e2";
    const AS_GRACE = asRole({ sub: GRACE });
    const AS_HEIDI = asRole({ sub: HEIDI });
    const identity = (id) => scalar(`select md5(jsonb_build_object('n', full_name, 'p', phone, 'e', email, 'c', customer_code, 'l', preferred_language, 'a', delivery_address, 's', source, 'm', marketing_consent)::text) from public.customers where id = '${id}';`);
    const link = (user, customer) => scalar(`select coalesce(linked_via || '@' || linked_at::text, 'none') from (select 1) x left join public.customer_accounts on user_id = '${user}' and customer_id = '${customer}';`);
    const files = (who, orderId) => JSON.parse(one(`select public.my_attachments('${orderId}')::text;`, who));
    const upload = (orderId, name) => one(`select admin.add_order_receipt('${orderId}', gen_random_uuid(), '${name}', ${PDF.replace("0a'::bytea", `0a${Buffer.from(name).toString("hex")}'::bytea`)}, 'deposit_receipt', true);`);
    const ctx = {};

    it("reconciling an existing duplicate and reversing it keeps both identities, the self-signup link and a profile edit made in between; the claim link is not restored and access ends at once", () => {
      scalar(`insert into auth.users (id, email) values ('${GRACE}', 'grace.login@example.test');`);
      ctx.own = one(`select public.create_my_customer_profile('Grace Website', '+97455558001', 'grace.site@example.test');`, AS_GRACE);
      ctx.staff = staffCustomer("Grace WhatsApp");
      ctx.o = order(ctx.staff, 80000);
      pay(ctx.o, scalar(`select deposit_required_minor from public.orders where id='${ctx.o}';`));
      one(`select admin.adjust_loyalty('${ctx.staff}', 340, 'goodwill', 'grace-points');`);
      ctx.file = upload(ctx.o, "grace-deposit.pdf");
      ctx.ownOrder = order(ctx.own, 50000); // an unrelated order of the customer's own profile
      one(`select admin.link_customer_account('${GRACE}', '${ctx.staff}');`); // the existing claim-style link to the staff profile
      const staffIdentity = identity(ctx.staff);
      const ownLink = link(GRACE, ctx.own);
      assert.match(ownLink, /^self_signup@/);
      assert.equal(files(AS_GRACE, ctx.o).length, 1, "the account already sees the staff profile's shared file through its link");

      // the owner merges (explicit); the customer then changes their own profile
      const merge = json(`select admin.merge_customer_profiles('${ctx.own}', '${ctx.staff}')::text;`);
      one(`update public.customers set full_name = 'Grace Edited', phone = '+97455558009', delivery_address = 'New address 5' where id = '${ctx.own}' returning id;`, AS_GRACE);
      const editedIdentity = identity(ctx.own);
      assert.equal(files(AS_GRACE, ctx.o).length, 1, "the merged account sees the moved order's shared file");
      assert.equal(points(ctx.own) >= 340, true);

      // reversal
      const rev = json(`select admin.reverse_customer_merge('${merge.merge_id}')::text;`);
      assert.equal(rev.claim_links_removed, 0);
      assert.equal(identity(ctx.own), editedIdentity, "the customer's own profile, including the edit made after the merge, is exactly as it was: no snapshot was written back");
      assert.equal(link(GRACE, ctx.own), ownLink, "the original self-signup link is untouched, with its original date");
      assert.equal(identity(ctx.staff), staffIdentity, "the staff-created profile has its own original information");
      assert.equal(scalar(`select merged_into is null and merged_at is null from public.customers where id = '${ctx.staff}';`), "t", "the staff profile is active again");
      assert.equal(Number(one(`select count(*) from admin.search_customers('Grace WhatsApp');`)), 1, "and is back in staff search");
      const page = json(`select admin.list_customers_page('Grace', 'newest', 1, 50)::text;`);
      assert.deepEqual(page.rows.map((r) => r.full_name).sort(), ["Grace Edited", "Grace WhatsApp"]);
      assert.equal(link(GRACE, ctx.staff), "none", "no claim-based link is restored");
      // ownership and money
      assert.equal(scalar(`select customer_id from public.orders where id = '${ctx.o}';`), ctx.staff);
      assert.equal(scalar(`select customer_id from public.orders where id = '${ctx.ownOrder}';`), ctx.own, "the customer's unrelated order never moved");
      assert.equal(scalar(`select count(*) || ':' || sum(amount_minor) from public.payments where order_id = '${ctx.o}';`), "1:" + scalar(`select deposit_required_minor from public.orders where id='${ctx.o}';`));
      assert.equal(points(ctx.staff), 340);
      assert.equal(points(ctx.own), 0);
      // access ends immediately: orders, payments, receipts
      assert.equal(Number(one(`select count(*) from public.orders where id = '${ctx.o}';`, AS_GRACE)), 0, "the account no longer reads the returned order");
      assert.equal(Number(one(`select count(*) from public.payments where order_id = '${ctx.o}';`, AS_GRACE)), 0);
      assert.deepEqual(files(AS_GRACE, ctx.o), []);
      assert.equal(one(`select coalesce(public.my_attachment_download('${ctx.file}')::text, 'null');`, AS_GRACE), "null");
      assert.equal(Number(one(`select count(*) from public.orders where id = '${ctx.ownOrder}';`, AS_GRACE)), 1, "the customer still sees their own order");
      // a second reversal is refused
      denied(`select admin.reverse_customer_merge('${merge.merge_id}');`, AS.olivia, /already reversed/);
    });

    it("a newly redeemed claim, reversed: no link to the staff profile, the code stays used, the customer's profile and sign-in link are unchanged, access to the moved orders and files ends", () => {
      scalar(`insert into auth.users (id, email) values ('${HEIDI}', 'heidi.login@example.test');`);
      const own = one(`select public.create_my_customer_profile('Heidi Website', '+97455558002', 'heidi.site@example.test');`, AS_HEIDI);
      const staff = staffCustomer("Heidi WhatsApp");
      const o = order(staff, 90000);
      one(`select admin.adjust_loyalty('${staff}', 120, 'goodwill', 'heidi-points');`);
      const f = upload(o, "heidi-final.pdf");
      const staffIdentity = identity(staff);
      const ownLink = link(HEIDI, own);
      const c = code(staff);
      assert.equal(claim(c, AS_HEIDI), staff);
      assert.equal(files(AS_HEIDI, o).length, 1);
      const mid = scalar(`select id from private.customer_merges where source_customer_id = '${own}' and status = 'active';`);
      const ownBefore = identity(own);
      const rev = json(`select admin.reverse_customer_merge('${mid}')::text;`);
      assert.equal(rev.orders_restored, 0, "the claimed record's orders never moved");
      assert.equal(identity(own), ownBefore);
      assert.equal(identity(staff), staffIdentity);
      assert.equal(link(HEIDI, own), ownLink);
      assert.equal(link(HEIDI, staff), "none");
      assert.equal(scalar(`select customer_id from public.orders where id = '${o}';`), staff);
      assert.equal(points(staff), 120);
      assert.equal(points(own), 0);
      assert.equal(Number(one(`select count(*) from public.orders where id = '${o}';`, AS_HEIDI)), 0);
      assert.deepEqual(files(AS_HEIDI, o), []);
      assert.equal(one(`select coalesce(public.my_attachment_download('${f}')::text, 'null');`, AS_HEIDI), "null");
      // the redeemed code is never reactivated: the same code cannot be used again, by anyone
      assert.equal(claim(c, AS_HEIDI), "");
      assert.equal(claim(c, AS.eve), "");
      assert.equal(scalar(`select count(*) from private.customer_claim_codes where customer_id = '${staff}' and used_at is not null;`), "1");
      assert.equal(link(HEIDI, staff), "none");
    });

    it("the claim-based link is removed on reversal even when it was made after the merge; the customer's other links stay; normal unlinking works as before", () => {
      const staff = staffCustomer("Ivan WhatsApp");
      const IVAN = "00000000-0000-4000-8000-0000000000e3";
      scalar(`insert into auth.users (id, email) values ('${IVAN}', 'ivan.login@example.test');`);
      const own = one(`select public.create_my_customer_profile('Ivan Website', '+97455558003', 'ivan.site@example.test');`, asRole({ sub: IVAN }));
      one(`select admin.link_customer_account('${IVAN}', '${staff}');`);
      const merge = json(`select admin.merge_customer_profiles('${own}', '${staff}')::text;`);
      // a claim-based link to the archived profile appears afterwards (a stale one)
      scalar(`insert into public.customer_accounts (user_id, customer_id, linked_via) values ('${IVAN}', '${staff}', 'claim_code');`);
      const rev = json(`select admin.reverse_customer_merge('${merge.merge_id}')::text;`);
      assert.equal(rev.claim_links_removed, 1);
      assert.equal(link(IVAN, staff), "none");
      assert.match(link(IVAN, own), /^self_signup@/);
      // the normal unlink still works on the customer's own profile, and only on what the owner names
      one(`select admin.link_customer_account('${IVAN}', '${staff}');`);
      one(`select admin.unlink_customer_account('${staff}', '${IVAN}');`);
      assert.equal(link(IVAN, staff), "none");
      assert.match(link(IVAN, own), /^self_signup@/, "unlinking one profile leaves the other link alone");
    });

    it("the optional DEV repair script removes a restored claim link and, only when confirmed, re-creates the unlinked self-signup link with its original date; it changes no profile", () => {
      const REPAIR = readFileSync(join(ROOT, "supabase/release/merge_reversal_repair_dev.sql"), "utf8");
      const U = "00000000-0000-4000-8000-0000000000e4";
      scalar(`insert into auth.users (id, email) values ('${U}', 'kate.login@example.test');`);
      const own = one(`select public.create_my_customer_profile('Kate Website', '+97455558004', 'kate.site@example.test');`, asRole({ sub: U }));
      const staff = staffCustomer("Kate WhatsApp");
      one(`select admin.link_customer_account('${U}', '${staff}');`);
      scalar(`insert into public.customer_accounts (user_id, customer_id, linked_via) values ('${U}', '${staff}', 'claim_code') on conflict do nothing;`);
      scalar(`delete from public.customer_accounts where user_id = '${U}' and customer_id = '${staff}' and linked_via <> 'claim_code';`);
      const originalAt = scalar(`select linked_at::text from public.customer_accounts where user_id = '${U}' and customer_id = '${own}';`);
      one(`select admin.unlink_customer_account('${own}', '${U}');`);
      scalar("alter table public.customers disable trigger customers_keep_identity; update public.customers set customer_code = 'C9900001' where id = '" + own + "'; update public.customers set customer_code = 'C9900002' where id = '" + staff + "'; alter table public.customers enable trigger customers_keep_identity;");
      const profiles = scalar(`select md5(string_agg(c::text, ',' order by id)) from public.customers c where id in ('${own}', '${staff}');`);
      const run = (confirm) => db.cluster.psql(`begin;\nset m1.repair_website_code = 'C9900001';\nset m1.repair_staff_code = 'C9900002';\n${confirm ? "set m1.repair_restore_selfsignup = 'yes';\n" : ""}${REPAIR}\ncommit;`);
      let r = run(false);
      assert.ok(r.ok, r.err);
      assert.equal(link(U, staff), "none", "Part A: the claim link is gone");
      assert.equal(link(U, own), "none", "without the confirmation the self-signup link is NOT re-created");
      r = run(true);
      assert.ok(r.ok, r.err);
      assert.equal(scalar(`select linked_via || '@' || linked_at::text from public.customer_accounts where user_id = '${U}' and customer_id = '${own}';`), "self_signup@" + originalAt, "Part B: restored with its original date");
      assert.equal(scalar(`select md5(string_agg(c::text, ',' order by id)) from public.customers c where id in ('${own}', '${staff}');`), profiles, "no profile row was written");
      r = run(true);
      assert.ok(!r.ok);
      assert.match(r.err, /already has a self-signup link/);
    });

    it("the overview offers a merge only on the profile the customer created", () => {
      const fromOwn = json(`select admin.customer_merge_overview('${ctx.own}')::text;`);
      assert.equal(fromOwn.merges.some((m) => m.status === "reversed"), true);
      const IVAN = "00000000-0000-4000-8000-0000000000e3";
      const own = scalar(`select customer_id from public.customer_accounts where user_id = '${IVAN}' and linked_via = 'self_signup';`);
      const staff = staffCustomer("Judy WhatsApp");
      one(`select admin.link_customer_account('${IVAN}', '${staff}');`);
      const a = json(`select admin.customer_merge_overview('${own}')::text;`);
      assert.deepEqual(a.duplicates.filter((d) => d.customer_id === staff).map((d) => d.merge_here), [true]);
      const b = json(`select admin.customer_merge_overview('${staff}')::text;`);
      assert.deepEqual(b.duplicates.filter((d) => d.customer_id === own).map((d) => d.merge_here), [false]);
    });
  });

  describe("D. receipts and attachments for the customer", () => {
    const ids2 = {};
    const upload = (orderId, name, cat, visible) =>
      one(`select admin.add_order_receipt('${orderId}', gen_random_uuid(), '${name}', ${PDF.replace("0a'::bytea", `0a${Buffer.from(name).toString("hex")}'::bytea`)}, ${cat === null ? "null" : `'${cat}'`}, ${visible === null ? "null" : visible});`);
    it("customer-facing kinds default to visible; supplier invoices, internal and unspecified files and every existing file stay private", () => {
      ids2.cust = ID.custA;
      ids2.order = order(ID.custA, 100000);
      ids2.dep = upload(ids2.order, "deposit.pdf", "deposit_receipt", null);
      ids2.inv = upload(ids2.order, "supplier-invoice.pdf", "supplier_invoice", null);
      ids2.int = upload(ids2.order, "internal-note.pdf", "internal", null);
      ids2.unk = upload(ids2.order, "unspecified.pdf", null, null);
      ids2.old = one(`select admin.add_order_receipt('${ids2.order}', gen_random_uuid(), 'legacy.pdf', ${PDF.replace("0a'::bytea", "0a6c'::bytea")});`);
      const vis = (id) => scalar(`select visible_to_customer::text from private.order_receipts where id = '${id}';`);
      assert.deepEqual([ids2.dep, ids2.inv, ids2.int, ids2.unk, ids2.old].map(vis), ["true", "false", "false", "false", "false"]);
      assert.equal(scalar(`select category from private.order_receipts where id = '${ids2.old}';`), "other");
      const mine = JSON.parse(as(AS.alice, `select public.my_attachments('${ids2.order}')::text;`));
      assert.deepEqual(mine.map((a) => a.file_name), ["deposit.pdf"], "the customer is offered only the shared file");
      assert.deepEqual(Object.keys(mine[0]).sort(), ["category", "file_name", "id", "order_id", "size_bytes", "uploaded_at"], "no staff identity, no hash, no content in the list");
    });

    it("download: the owner of the order gets the shared file; everyone else, private files, removed files and anonymous callers get nothing, on every request", () => {
      const get = (id, who) => as(who, `select coalesce(public.my_attachment_download('${id}')::text, 'null');`);
      const ok = JSON.parse(get(ids2.dep, AS.alice));
      assert.equal(ok.file_name, "deposit.pdf");
      assert.ok(ok.content_base64.length > 10);
      assert.equal(get(ids2.dep, AS.bob), "null", "another customer");
      assert.equal(get(ids2.dep, AS.eve), "null", "an account with no link to the order");
      denied(`select public.my_attachment_download('${ids2.dep}');`, AS.anon, /permission denied/);
      for (const id of [ids2.inv, ids2.int, ids2.unk, ids2.old]) assert.equal(get(id, AS.alice), "null", "a private file is not served, even to the owner of the order");
      denied(`select * from private.order_receipts;`, AS.alice, /permission denied|schema/);
      // a list of another customer's order is empty
      assert.deepEqual(JSON.parse(as(AS.bob, `select public.my_attachments('${ids2.order}')::text;`)), []);
    });

    it("visibility changes are audited and take effect on the very next request; removing a file revokes it; a merge reversal revokes access", () => {
      const get = (id, who) => as(who, `select coalesce(public.my_attachment_download('${id}')::text, 'null');`);
      const audits = Number(scalar("select count(*) from private.audit_log where action = 'order.receipt_visibility';"));
      one(`select admin.set_receipt_visibility('${ids2.inv}', true);`);
      assert.notEqual(get(ids2.inv, AS.alice), "null");
      one(`select admin.set_receipt_visibility('${ids2.inv}', false);`);
      assert.equal(get(ids2.inv, AS.alice), "null", "withdrawn: the next request is refused");
      assert.equal(Number(scalar("select count(*) from private.audit_log where action = 'order.receipt_visibility';")), audits + 2);
      denied(`select admin.set_receipt_visibility('${ids2.inv}', true);`, AS.sam, /permission denied/);
      denied(`select admin.set_receipt_visibility('${ids2.inv}', true);`, AS.alice, /permission denied/);
      one(`select admin.remove_order_receipt('${ids2.dep}', 'wrong file');`);
      assert.equal(get(ids2.dep, AS.alice), "null", "a removed file is not served");
      // a merge: a file on a moved order follows the order, and a reversal revokes the account's access immediately
      const s3 = staffCustomer("Attach WhatsApp");
      const o3 = order(s3, 50000);
      const f = upload(o3, "warranty.pdf", "warranty", null);
      const c = code(s3);
      assert.equal(claim(c, AS.eve), ids.keep.s2, "a later claim joins the record the account already holds");
      assert.notEqual(get(f, AS.eve), "null", "after the merge the customer's account can download it");
      const mid = json(`select admin.customer_merge_overview('${ids.keep.s2}')::text;`).merges.find((x) => x.source.customer_id === s3).merge_id;
      one(`select admin.reverse_customer_merge('${mid}');`);
      assert.equal(get(f, AS.eve), "null", "reversed: the account can no longer download it");
      assert.equal(Number(scalar(`select count(*) from private.order_receipts where order_id = '${o3}';`)), 1, "the attachment itself was neither copied nor deleted");
    });
  });

  const as = (who, sql) => one(sql, who);
});
