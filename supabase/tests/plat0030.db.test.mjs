// PLAT-0030: the one-time resequencing (operator script, NOT applied anywhere), permanent numbers, and a claim that keeps the existing customer's number. A disposable database, synthetic records.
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
const SCRIPT = readFileSync(join(ROOT, "supabase/release/plat0030_resequence.sql"), "utf8");
const TRANSFER = readFileSync(join(ROOT, "supabase/release/plat0030_transfer_duplicate.sql"), "utf8");
const UNDO = readFileSync(join(ROOT, "supabase/release/plat0030_undo_numbering.sql"), "utf8");
const U = (n) => `00000000-0000-4000-8000-0000000030${String(n).padStart(2, "0")}`;

suite("permanent customer numbers (PLAT-0030)", () => {
  let db;
  const run = (sql) => db.cluster.psql(`\\pset tuples_only on\n\\pset format unaligned\n${sql}`);
  const q = (sql) => {
    const r = run(sql);
    assert.ok(r.ok, r.err);
    return r.out.trim().split("\n").filter((l) => l && !/^(BEGIN|COMMIT|ROLLBACK|SET|DO|INSERT \d+ \d+|UPDATE \d+|DELETE \d+)$/.test(l)).pop() ?? "";
  };
  const W = "select private.set_write_ctx(true);";
  const code = (id) => q(`select customer_code from public.customers where id = '${id}';`);
  const year = () => q("select to_char(now() at time zone 'Asia/Qatar', 'YY');");
  const counter = () => Number(q(`select coalesce((select last_value from private.reference_counters where kind = 'C' and scope = '${year()}'), 0);`));
  const newCustomer = (name) => q(`begin; ${W} insert into public.customers (full_name, source) values ('${name}', 'whatsapp') returning id; commit;`);
  const user = (n) => {
    q(`insert into auth.users (id, email) values ('${U(n)}', 'claimer${n}@example.test') on conflict do nothing;`);
    return U(n);
  };
  const asUser = (uid) => `select set_config('request.jwt.claims', '{"sub":"${uid}","role":"authenticated","aal":"aal1","session_id":"${uid}"}', true);\nset local role authenticated;\n`;
  const claim = (uid, secret) => q(`begin; ${asUser(uid)}select coalesce(public.claim_customer_profile('${secret}')::text, 'refused'); commit;`);
  const signUp = (uid, name) => q(`begin; ${asUser(uid)}select public.create_my_customer_profile('${name}'); commit;`);
  const issue = (customer) => q(`begin; ${AS.olivia}select admin.issue_claim_code('${customer}', 24); commit;`);
  const links = (uid) => q(`select coalesce(string_agg(customer_id::text || ':' || linked_via, ',' order by linked_at), '') from public.customer_accounts where user_id = '${uid}';`);
  let historical, later;

  before(() => {
    db = startDatabase({ schedule: "confirmed" });
    // two customers created in the "wrong" order: the later website sign-up got the lower number
    later = newCustomer("Synthetic later signup");
    historical = newCustomer("Synthetic earlier historical");
  });
  after(() => db?.stop());

  it("the resequencing gives the earlier customer the lower number, keeps ids and history, refuses stale input and is a no-op the second time", () => {
    const rows = q("select string_agg(id::text || '=' || customer_code, ',' order by customer_code) from public.customers where merged_into is null;").split(",").map((x) => x.split("="));
    const yy = year();
    const mine = rows.filter(([id]) => id === later || id === historical);
    const [lowSlot, highSlot] = mine.map(([, c]) => c).sort();
    const map = rows.map(([id, c]) => [id, c, id === historical ? lowSlot : id === later ? highSlot : c]);
    const counters = JSON.parse(q("select coalesce(jsonb_object_agg(scope, last_value), '{}')::text from private.reference_counters where kind = 'C';"));
    const input = (expected = counters) => [
      "create temporary table resequence_map (customer_id uuid primary key, current_code text not null, new_code text not null unique) on commit drop;",
      "create temporary table resequence_expected (scope text primary key, last_value bigint not null) on commit drop;",
      "create temporary table resequence_deleted (code text primary key) on commit drop;",
      `insert into resequence_map values ${map.map((m) => `('${m[0]}', '${m[1]}', '${m[2]}')`).join(", ")};`,
      ...Object.entries(expected).map(([s, v]) => `insert into resequence_expected values ('${s}', ${v});`),
    ].join("\n");
    const apply = (before_ = "", expected) => run(`begin;\n${before_}\n${input(expected)}\n${SCRIPT}\ncommit;`);
    const state = () => q("select string_agg(customer_code, ',' order by id) from public.customers;");
    const rest = () => q("select md5(string_agg(x, '|' order by x)) from (select (to_jsonb(c) - 'customer_code' - 'updated_at')::text x from public.customers c union all select to_jsonb(o)::text from public.orders o union all select to_jsonb(p)::text from public.payments p) t;");
    const before_ = state();
    const restBefore = rest();
    for (const stale of [apply(`${W} insert into public.customers (full_name, source) values ('Synthetic newcomer', 'whatsapp');`), apply("", { ...counters, [yy]: counters[yy] - 1 })]) {
      assert.equal(stale.ok, false);
      assert.match(stale.err, /rebuild the mapping/);
      assert.equal(state(), before_);
    }
    const done = apply();
    assert.ok(done.ok, done.err);
    assert.equal(code(historical), lowSlot);
    assert.equal(code(later), highSlot);
    assert.ok(historical && Number(code(historical).slice(3)) < Number(code(later).slice(3)));
    assert.equal(rest(), restBefore);
    assert.equal(counter(), counters[yy], "no counter moved");
    const notice = JSON.parse(q(`begin; ${AS.olivia}select admin.customer_code_notice('${lowSlot}'); commit;`));
    assert.equal(notice.holder.id, historical, "today's holder");
    assert.deepEqual(notice.former.map((f) => f.id), [later], "and who held it before: never silently the wrong profile");
    const again = run(`begin;\n${input()}\n${SCRIPT}\ncommit;`);
    assert.ok(again.ok, again.err);
    assert.equal(q("select count(*) from private.customer_code_history;"), "2");

    // rollback: a customer added afterwards keeps its number, everyone else gets the old one back, no counter is lowered
    const added = newCustomer("Synthetic added after");
    const addedCode = code(added);
    const undo = () => run(`begin;\n${UNDO}\ncommit;`);
    const undone = undo();
    assert.ok(undone.ok, undone.err);
    assert.equal(q(`select string_agg(customer_code, ',' order by id) from public.customers where id <> '${added}';`), before_);
    assert.equal(code(added), addedCode);
    assert.equal(counter(), counters[yy] + 1);
    const undoneState = state();
    assert.ok(undo().ok);
    assert.equal(state(), undoneState, "a second undo does nothing");
    q(`begin; ${W} delete from public.customers where id = '${added}'; commit;`);
  });

  it("deleting the newest customer leaves a gap; the next one gets a new number", () => {
    const n = counter();
    const gone = newCustomer("Synthetic to delete");
    q(`begin; ${W} delete from public.customers where id = '${gone}'; commit;`);
    assert.equal(Number(code(newCustomer("Synthetic next")).slice(3)), n + 2);
  });

  it("a claim keeps the existing customer's number, moves the sign-up profile's activity once, retires the temporary number, and can be reversed", () => {
    const existing = historical;
    const keep = code(existing);
    const uid = user(1);
    const temp = signUp(uid, "Synthetic website person");
    const tempCode = code(temp);
    q(`begin; ${W} insert into public.loyalty_ledger (customer_id, entry_type, points, description) values ('${temp}', 'adjustment', 40, 'Synthetic points'); commit;`);
    const secret = issue(existing);
    const total = () => q("select coalesce(sum(points), 0) from public.loyalty_ledger;");
    const points = total();

    assert.equal(claim(uid, "AAAAA-BBBBB-CCCCC-DDDDD"), "refused");
    assert.equal(links(uid), `${temp}:self_signup`, "a wrong code changes nothing");
    assert.equal(claim(uid, secret), existing);
    assert.equal(links(uid), `${existing}:claim_code`, "the same account now holds the existing record only");
    assert.equal(code(existing), keep);
    assert.equal(q(`select merged_into from public.customers where id = '${temp}';`), existing);
    assert.equal(q(`select coalesce(sum(points), 0) from public.loyalty_ledger where customer_id = '${existing}';`), "40");
    assert.equal(total(), points, "nothing lost or duplicated");
    assert.equal(claim(uid, secret), "refused", "a code works once");
    assert.equal(links(uid), `${existing}:claim_code`);
    assert.notEqual(code(newCustomer("Synthetic after claim")), tempCode);
    assert.ok(!q(`begin; ${AS.olivia}select admin.list_customers_page(null, 'newest', 100, 0); commit;`).includes(tempCode), "gone from the active list");
    const notice = JSON.parse(q(`begin; ${AS.olivia}select admin.customer_code_notice('${tempCode}'); commit;`));
    assert.equal(notice.holder, null);
    assert.equal(notice.former[0].id, existing, "the old temporary number points to the record it became");

    // a second earlier record joins the adopted one and the number does not change
    const second = newCustomer("Synthetic second record");
    assert.equal(claim(uid, issue(second)), existing);
    assert.equal(links(uid), `${existing}:claim_code`);
    assert.equal(code(existing), keep);

    const mergeId = q(`select merge_id from private.customer_merge_moves where table_name = 'adopted_link' and row_key = '${uid}';`);
    const reverse = (id) => run(`begin; ${AS.olivia}select admin.reverse_customer_merge('${id}'); commit;`);
    assert.match(reverse(mergeId).err, /later claim first/);
    assert.ok(reverse(q(`select id from private.customer_merges where source_customer_id = '${second}' and status = 'active';`)).ok);
    assert.ok(reverse(mergeId).ok);
    assert.equal(links(uid), `${temp}:self_signup`, "reversed: the account has its own record back");
    assert.equal(code(temp), tempCode);
  });

  it("a claim before any sign-up profile exists just links the existing record", () => {
    const uid = user(2);
    const existing = newCustomer("Synthetic direct claim");
    assert.equal(claim(uid, issue(existing)), existing);
    assert.equal(links(uid), `${existing}:claim_code`);
  });

  it("a duplicate profile's order moves to the original once, unchanged in every other way; the login sees it; the archived number can be moved out of the live sequence", () => {
    const original = newCustomer("Synthetic Original");
    const duplicate = newCustomer("Synthetic Duplicate");
    q(`begin; ${W} update public.customers set phone = '+97455551234' where id in ('${original}', '${duplicate}'); commit;`);
    const order = q(`begin; ${AS.olivia}select admin.create_simple_order('${duplicate}', 'component', 'Synthetic duplicate order', 2, 120000, 'dup-order-1', (admin.preview_deposit(120000) ->> 'amount_minor')::bigint); commit;`);
    q(`begin; ${AS.olivia}select admin.record_payment('${order}', 'deposit', 10000, 'cash'); commit;`);
    q(`begin; ${AS.olivia}select admin.add_order_receipt('${order}', gen_random_uuid(), 'synthetic.pdf', '\\x255044462d312e340a25e2e3cfd30a'::bytea, 'deposit_receipt', true); commit;`);
    const uid = user(3);
    assert.equal(claim(uid, issue(original)), original);
    const ref = q(`select order_ref from public.orders where id = '${order}';`);
    const kept = () => q(`select md5(concat((select (to_jsonb(o) - 'customer_id' - 'updated_at')::text from public.orders o where id = '${order}'),
      (select string_agg(to_jsonb(p)::text, '|' order by p.id) from public.payments p where order_id = '${order}'), (select string_agg(to_jsonb(r)::text, '|' order by r.id) from private.order_receipts r where order_id = '${order}'),
      (select string_agg(to_jsonb(k)::text, '|' order by k.id) from public.order_packages k where order_id = '${order}'), (select string_agg(to_jsonb(e)::text, '|' order by e.id) from public.order_package_events e)));`);
    const before_ = kept();
    const transfer = (refs) => run(`begin;\ncreate temporary table transfer_input (original_id uuid not null, duplicate_id uuid not null, order_refs text[] not null) on commit drop;\ninsert into transfer_input values ('${original}', '${duplicate}', '{${refs}}');\n${TRANSFER}\ncommit;`);
    assert.match(transfer("999999").err, /other orders than listed/);
    assert.ok(transfer(ref).ok);
    assert.ok(transfer(ref).ok, "a second run does nothing");
    assert.equal(kept(), before_);
    assert.equal(q(`select count(*) || ':' || max(customer_id::text) from public.orders where order_ref = '${ref}';`), `1:${original}`);
    assert.equal(q(`select merged_into from public.customers where id = '${duplicate}';`), original);
    assert.equal(q(`begin; ${asUser(uid)}select count(*) from public.orders where id = '${order}'; commit;`), "1", "the login on the original sees the order");
    assert.equal(q("select count(*) from private.customer_merges where source_customer_id = '" + duplicate + "' and status = 'active';"), "1");
  });
});
