// PLAT-0031: service orders, test accounts and the numbering safeguards. A disposable database, synthetic records only.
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
const RESET = readFileSync(join(ROOT, "supabase/release/plat0031_reset_numbering.sql"), "utf8");
const UNDO = readFileSync(join(ROOT, "supabase/release/plat0031_undo_reset.sql"), "utf8");
const U = (n) => `00000000-0000-4000-8000-0000000031${String(n).padStart(2, "0")}`;

suite("services, test accounts and numbering safeguards (PLAT-0031)", () => {
  let db;
  const run = (sql) => db.cluster.psql(`\\pset tuples_only on\n\\pset format unaligned\n${sql}`);
  const q = (sql) => {
    const r = run(sql);
    assert.ok(r.ok, r.err);
    return r.out.trim().split("\n").filter((l) => l && !/^(BEGIN|COMMIT|ROLLBACK|SET|DO|INSERT \d+ \d+|UPDATE \d+|DELETE \d+)$/.test(l)).pop() ?? "";
  };
  const staff = (sql) => q(`begin; ${AS.olivia}${sql} commit;`);
  const fails = (sql, pattern) => {
    const r = run(`begin; ${sql} commit;`);
    assert.equal(r.ok, false, `expected a refusal: ${sql.slice(-160)} -> ${r.out}`);
    assert.match(r.err, pattern);
  };
  const asUser = (uid) => `select set_config('request.jwt.claims', '{"sub":"${uid}","role":"authenticated","aal":"aal1","session_id":"${uid}"}', true);\nset local role authenticated;\n`;
  const counters = () => q("select coalesce(jsonb_object_agg(scope, last_value), '{}')::text from private.reference_counters where kind = 'C';");

  before(() => {
    db = startDatabase({ schedule: "confirmed" });
  });
  after(() => db?.stop());

  const counts = (order) => JSON.parse(q(`select jsonb_build_object('status', status, 'type', order_type, 'paid', amount_paid_minor, 'completed', completed_at is not null,
    'payments', (select count(*) from public.payments where order_id = o.id), 'packages', (select count(*) from public.order_packages where order_id = o.id),
    'tracking', (select count(*) from public.order_tracking_events where order_id = o.id)) from public.orders o where id = '${order}';`));

  it("a paid service is created, paid and completed in one step, and a repeat adds nothing", () => {
    const call = `select admin.create_service_order('${ID.custA}', 'Synthetic assembly service', 30000, 'svc-key-0001', true, 'cash');`;
    const order = staff(call);
    assert.deepEqual(counts(order), { status: "delivered", type: "service", paid: 30000, completed: true, payments: 1, packages: 0, tracking: 0 });
    assert.equal(staff(call), order);
    assert.equal(counts(order).payments, 1);
    assert.equal(q("select count(*) from public.orders where order_type = 'service';"), "1");
  });

  it("an unpaid service waits; completing it needs a confirmed payment of exactly what is owed", () => {
    const order = staff(`select admin.create_service_order('${ID.custA}', 'Synthetic activation', 15000, 'svc-key-0002');`);
    assert.equal(counts(order).status, "pending_confirmation");
    const complete = (args) => `${AS.olivia}select admin.complete_service_order('${order}', ${args});`;
    fails(complete("'cash', 15000, false"), /confirm that the payment/);
    fails(complete("'cash', 100, true"), /changed while you were working/);
    fails(complete("null, 15000, true"), /how the payment was received/);
    assert.equal(counts(order).payments, 0);
    staff(`select admin.complete_service_order('${order}', 'fawran', 15000, true);`);
    staff(`select admin.complete_service_order('${order}', 'fawran', 15000, true);`);
    assert.deepEqual(counts(order), { status: "delivered", type: "service", paid: 15000, completed: true, payments: 1, packages: 0, tracking: 0 });
  });

  it("no existing function can give a service a shipping record or step", () => {
    const order = staff(`select admin.create_service_order('${ID.custA}', 'Synthetic no shipping', 9000, 'svc-key-0003');`);
    fails(`${AS.olivia}select admin.add_order_package('${order}');`, /no packages or tracking/);
    fails(`${AS.olivia}select admin.publish_tracking_event('${order}', 'Synthetic', 'Synthetic', null);`, /tracking|service/i);
    fails(`${AS.olivia}select admin.publish_tracking_update('${order}', 'Synthetic', 'Synthetic', null, now());`, /tracking|service/i);
    fails(`${AS.olivia}select admin.transition_order('${order}', 'awaiting_deposit', null);`, /service|cannot move/);
    fails(`${AS.olivia}select admin.set_order_fulfillment_type('${order}', 'parts_only', 'synthetic reason');`, /service|fulfil/i);
    fails(`select private.set_write_ctx(true); update public.orders set delivery_method = 'delivery' where id = '${order}';`, /no shipping/);
    fails(`select private.set_write_ctx(true); update public.orders set status = 'delivered' where id = '${order}';`, /full payment/);
    assert.equal(staff(`select jsonb_path_query_array(admin.get_order('${order}') -> 'next_statuses', '$[*].code')::text;`), '["cancelled"]');
    staff(`select admin.transition_order('${order}', 'cancelled', 'synthetic');`);
    assert.equal(counts(order).status, "cancelled");
  });

  it("a test account uses no customer number, can never become a customer or staff, and is removed cleanly", () => {
    let before_ = counters();
    fails(`${AS.sam}select admin.test_account_precheck('new-test@example.test');`, /permission|not allowed|denied/i);
    fails(`${AS.olivia}select admin.test_account_precheck((select email from public.customers where id = '${ID.custA}'));`, /already has|customer record/);
    assert.equal(staff("select admin.test_account_precheck('new-test@example.test');"), "t");
    q(`insert into auth.users (id, email) values ('${U(1)}', 'new-test@example.test');`);
    assert.equal(staff(`select admin.test_account_register('${U(1)}', 'new-test@example.test', true);`), "TEST-0001");
    assert.equal(q(`select email_confirmed_at is not null from auth.users where id = '${U(1)}';`), "t");
    fails(`${asUser(U(1))}select public.create_my_customer_profile('Synthetic test');`, /does not get a customer profile/);
    const free = q("begin; select private.set_write_ctx(true); insert into public.customers (full_name, source) values ('Synthetic unlinked', 'whatsapp') returning id; commit;");
    const secret = staff(`select admin.issue_claim_code('${free}', 24);`);
    before_ = counters();
    const customers = q("select count(*) from public.customers;");
    fails(`${asUser(U(1))}select public.claim_customer_profile('${secret}');`, /test account/);
    assert.equal(q(`select count(*) from public.customer_accounts where user_id = '${U(1)}';`), "0");
    fails(`insert into private.staff_members (user_id, role_code) values ('${U(1)}', 'staff');`, /test account/);
    const key = U(90);
    const make = `select admin.test_service_order_create('${U(1)}', 'Synthetic test service', 5000, '${key}', true, 'cash');`;
    assert.equal(staff(make), "TEST-S-0001");
    assert.equal(staff(make), "TEST-S-0001");
    const mine = JSON.parse(q(`begin; ${asUser(U(1))}select public.my_test_account()::text; commit;`));
    assert.equal(mine.code, "TEST-0001");
    assert.equal(mine.orders.length, 1);
    assert.equal(q(`begin; ${asUser(U(1))}select count(*) from public.orders; commit;`), "0", "sees no real order");
    assert.equal(q(`begin; ${asUser(U(1))}select count(*) from public.customers; commit;`), "0");
    assert.ok(!staff("select admin.list_unlinked_accounts(null, 200)::text;").includes(U(1)));
    // PLAT-0032: the sample switch is staff-only, and the test login can change only its own profile text
    fails(`${asUser(U(1))}select admin.test_account_load_sample('${U(1)}');`, /permission|denied/i);
    assert.equal(staff(`select admin.test_account_load_sample('${U(1)}');`), "TEST-0001");
    assert.equal(q(`begin; ${asUser(U(1))}select (public.my_test_account() ->> 'sample_loaded_at') is not null; commit;`), "t");
    const stored = () => q("select md5(coalesce(string_agg(x, '|' order by x), '')) from (select to_jsonb(c)::text x from public.customers c union all select to_jsonb(o)::text from public.orders o union all select to_jsonb(p)::text from public.payments p union all select to_jsonb(l)::text from public.loyalty_ledger l) t;");
    const storedBefore = stored();
    const save = (uid) => run(`begin; ${asUser(uid)}select public.save_my_test_profile('{"full_name":"Changed Name","marketing_consent":true,"customer_code":"C2600001"}'::jsonb); commit;`);
    const mineSaved = save(U(1));
    if (mineSaved.ok) assert.equal(q(`select profile::text from private.test_accounts where user_id = '${U(1)}';`), '{"full_name": "Changed Name", "marketing_consent": true}');
    else assert.match(mineSaved.err, /second sign-in step/);
    assert.equal(stored(), storedBefore, "no real record is written");
    assert.equal(staff(`select admin.test_account_delete('${U(1)}');`), "TEST-0001");
    assert.equal(q(`select count(*) from auth.users where id = '${U(1)}';`), "0");
    assert.equal(counters(), before_);
    assert.equal(q("select count(*) from public.customers;"), customers);
  });

  it("an active staff login never gets a customer profile, and a deleted number is not reused", () => {
    const before_ = counters();
    fails(`${asUser(ID.olivia)}select public.create_my_customer_profile('Synthetic owner');`, /does not get a customer profile|second step|sign in/i);
    assert.equal(counters(), before_);
    const make = () => q("begin; select private.set_write_ctx(true); insert into public.customers (full_name, source) values ('Synthetic gone', 'other') returning id; commit;");
    const gone = make();
    const code = q(`select customer_code from public.customers where id = '${gone}';`);
    q(`begin; select private.set_write_ctx(true); delete from public.customers where id = '${gone}'; commit;`);
    assert.notEqual(q(`select customer_code from public.customers where id = '${make()}';`), code);
  });

  it("the one-time reset removes the test profile (keeping its login), retires the higher numbers, continues from the chosen number, and can be undone while unused", () => {
    const yy = q("select to_char(now() at time zone 'Asia/Qatar', 'YY');");
    const add = (name) => q(`begin; select private.set_write_ctx(true); insert into public.customers (full_name, source) values ('${name}', 'other') returning id; commit;`);
    const code = (id) => q(`select customer_code from public.customers where id = '${id}';`);
    const last = () => Number(q(`select last_value from private.reference_counters where kind = 'C' and scope = '${yy}';`));
    const keep = add("Synthetic keep");
    const base = last();
    q(`insert into auth.users (id, email, email_confirmed_at) values ('${U(5)}', 'owner-test@example.test', now());`);
    const test = q(`begin; ${asUser(U(5))}select public.create_my_customer_profile('Synthetic test profile'); commit;`);
    const archived = add("Synthetic archived");
    q(`begin; select private.set_write_ctx(true); update public.customers set merged_into = '${keep}', merged_at = now() where id = '${archived}'; commit;`);
    const archivedCode = code(archived);
    const testCode = code(test);
    q("create schema backup_t; create table backup_t.customers as select * from public.customers; create table backup_t.customer_accounts as select * from public.customer_accounts;");
    const apply = (expected) => run(`begin;
      create temporary table reset_input (scope text, expected_last bigint, new_last bigint, test_customer uuid, test_user uuid, archived uuid[]) on commit drop;
      insert into reset_input values ('${yy}', ${expected}, ${base}, '${test}', '${U(5)}', '{${archived}}');
      ${RESET}
      commit;`);
    assert.match(apply(base + 9).err, /counter has changed/);
    const done = apply(base + 2);
    assert.ok(done.ok, done.err);
    assert.equal(last(), base);
    assert.equal(q(`select count(*) from public.customers where id = '${test}';`), "0");
    assert.equal(q(`select count(*) from auth.users where id = '${U(5)}';`), "1", "the login stays");
    assert.equal(code(archived), `RETIRED-${archivedCode}`);
    assert.deepEqual(q(`select string_agg(reason, ',' order by code) from private.customer_code_history where code in ('${testCode}', '${archivedCode}');`), "deleted,resequenced");
    assert.ok(apply(base + 2).ok, "a second run does nothing");
    const undo = () => run(`begin;
      create temporary table undo_input (scope text, reset_to bigint, restore_last bigint, test_customer uuid, backup_schema text) on commit drop;
      insert into undo_input values ('${yy}', ${base}, ${base + 2}, '${test}', 'backup_t');
      ${UNDO}
      commit;`);
    const undone = undo();
    assert.ok(undone.ok, undone.err);
    assert.equal(code(test), testCode);
    assert.equal(code(archived), archivedCode);
    assert.equal(last(), base + 2);
    assert.ok(apply(base + 2).ok);
    const next = add("Synthetic next");
    assert.equal(code(next), testCode, "the next customer gets the first freed number");
    assert.match(undo().err, /numbers were issued since the reset/);
    q(`begin; select private.set_write_ctx(true); delete from public.customers where id = '${next}'; commit;`);
    assert.equal(Number(code(add("Synthetic after delete")).slice(3)), base + 2, "a deleted number is not issued again");
    assert.equal(q("select private.next_customer_code(2027);"), "C2700001", "a new year starts its own sequence");
  });

  it("concurrent creations get different numbers", async () => {
    const insert = () => new Promise((resolve) => setImmediate(() => resolve(run("select pg_sleep(0.05); begin; select private.set_write_ctx(true); insert into public.customers (full_name, source) values ('Synthetic parallel', 'other'); select pg_sleep(0.1); commit;"))));
    await Promise.all([insert(), insert(), insert()]);
    assert.equal(q("select count(*) - count(distinct customer_code) from public.customers;"), "0");
  });
});
