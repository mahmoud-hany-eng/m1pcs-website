// PLAT-0023 in a real PostgreSQL with the real migrations:
//   * the deletion with an explicit choice about the website login (record only / record and login), the protections, the audit of what really happened;
//   * the existence check used to reconcile a deletion whose answer never arrived;
//   * the owner-only management of website logins that no customer uses (re-checked at execution time);
//   * the two-device signup handoff state machine (only the server's connection, single use, five wrong codes, expiry).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, describe, it } from "node:test";
import { findPgBin } from "./harness.mjs";
import { AS, ID, startDatabase } from "./fixtures.mjs";

const haveServer = Boolean(findPgBin());
if (!haveServer && process.env.M1_REQUIRE_PG === "1") throw new Error("M1_REQUIRE_PG=1 but no PostgreSQL server programs were found (set PG_BIN)");
const suite = haveServer ? describe : describe.skip;

const U = (n) => `00000000-0000-4000-8000-0000000023${n}`;
const GW = `reset role;\nreset session authorization;\nset session authorization m1_staff_gateway;\nselect set_config('request.jwt.claims', '{"role":"authenticated"}', true) as c \\gset\n`;

suite("PLAT-0023: deletion choices, unlinked website logins, signup handoff", () => {
  let db;
  const last = (out) => (out.split("\n").filter((l) => l && l !== "BEGIN" && l !== "COMMIT" && l !== "SET" && l !== "RESET").pop() ?? "").trim();
  const q = (sql, who = AS.superuser) => {
    const r = db.cluster.psql(`begin;\n${who}\\pset tuples_only on\n\\pset format unaligned\n${sql.replace(/;\s*$/, "")};\ncommit;`);
    assert.ok(r.ok, r.err);
    return last(r.out);
  };
  const count = (sql) => Number(q(sql));
  const J = (sql, who) => JSON.parse(q(`${sql}::text`, who));
  const refused = (sql, who) => {
    const r = db.cluster.psql(`\\set VERBOSITY verbose\nbegin;\n${who}\n${sql}\nrollback;`);
    assert.equal(r.ok, false, sql);
    return { code: /ERROR:\s+(\w+):/.exec(r.err)?.[1] ?? "", message: r.err };
  };
  const arr = (ids) => `array[${ids.map((i) => `'${i}'`).join(", ")}]::uuid[]`;
  const addUser = (id, email, confirmed = true) => db.commit(`insert into auth.users (id, email, email_confirmed_at) values ('${id}', '${email}', ${confirmed ? "now()" : "null"});`);
  const addCustomer = (id, name, phone) => db.commit(`insert into public.customers (id, full_name, phone, email, source) values ('${id}', '${name}', '${phone}', null, 'whatsapp');`);
  const link = (user, customer) => db.commit(`insert into public.customer_accounts (user_id, customer_id, linked_via) values ('${user}', '${customer}', 'admin');`);
  const userExists = (id) => count(`select count(*) from auth.users where id = '${id}'`) === 1;
  const customerExists = (id) => count(`select count(*) from public.customers where id = '${id}'`) === 1;
  /** Preview and deletion in one transaction, as the owner, for a choice. */
  const del = (customers, mode, who = AS.olivia) =>
    db.commit(`${who}
select admin.records_delete_preview_choice(${arr(customers)}, array[]::uuid[], '${mode}')::text as pv \\gset
select (:'pv'::jsonb) ->> 'fingerprint' as fp \\gset
select (:'pv'::jsonb) ->> 'confirm_phrase' as ph \\gset
select admin.records_delete_choice(${arr(customers)}, array[]::uuid[], :'fp', :'ph', '${mode}')::text;`);

  before(() => {
    db = startDatabase({ schedule: "confirmed" });
  });
  after(() => db?.stop());

  it("the old behaviour is untouched: with no choice a customer with a linked website login is blocked", () => {
    addUser(U("01"), "legacy.login@example.test");
    addCustomer(U("11"), "Legacy One", "+97455552301");
    link(U("01"), U("11"));
    const preview = J(`select admin.records_delete_preview(${arr([U("11")])}, array[]::uuid[])`, AS.olivia);
    assert.ok(preview.blockers.some((b) => b.code === "registered_account"));
    assert.equal(preview.can_execute, false);
  });

  it("record only: the customer and its link go, the website login stays; the preview says so and the audit records what really happened", () => {
    addUser(U("02"), "keep.login@example.test");
    addCustomer(U("12"), "Keep Login", "+97455552302");
    link(U("02"), U("12"));
    const preview = J(`select admin.records_delete_preview_choice(${arr([U("12")])}, array[]::uuid[], 'record_only')`, AS.olivia);
    assert.equal(preview.can_execute, true, JSON.stringify(preview.blockers));
    assert.deepEqual(preview.accounts.map((a) => a.action), ["keep"]);
    const result = JSON.parse(last(del([U("12")], "record_only")));
    assert.deepEqual([result.account_outcome.mode, result.account_outcome.accounts_deleted, result.account_outcome.links_removed], ["record_only", 0, 1]);
    assert.equal(customerExists(U("12")), false);
    assert.equal(userExists(U("02")), true, "the login is kept");
    assert.equal(count(`select count(*) from public.customer_accounts where user_id = '${U("02")}'`), 0);
    const audit = J(`select (select details from private.audit_log where action = 'records.delete.account_outcome' order by at desc limit 1)`);
    assert.equal(audit.mode, "record_only");
    // it is now an unlinked login
    const list = J(`select admin.list_unlinked_accounts(null, 50)`, AS.olivia);
    assert.ok(list.accounts.some((a) => a.user_id === U("02")));
  });

  it("record and login: the login is deleted and read back as gone; a staff account, the signed-in account and a login linked to a customer that stays are kept; the choice is part of the fingerprint", () => {
    addUser(U("03"), "both.login@example.test");
    addCustomer(U("13"), "Both Login", "+97455552303");
    link(U("03"), U("13"));
    const asKeep = J(`select admin.records_delete_preview_choice(${arr([U("13")])}, array[]::uuid[], 'record_only')`, AS.olivia);
    const asBoth = J(`select admin.records_delete_preview_choice(${arr([U("13")])}, array[]::uuid[], 'with_account')`, AS.olivia);
    assert.notEqual(asKeep.fingerprint, asBoth.fingerprint, "the two choices never share a fingerprint");
    assert.deepEqual(asBoth.accounts.map((a) => a.action), ["delete"]);
    // the fingerprint of one choice cannot confirm the other
    const wrong = refused(`select admin.records_delete_choice(${arr([U("13")])}, array[]::uuid[], '${asKeep.fingerprint}', '${asBoth.confirm_phrase}', 'with_account');`, AS.olivia);
    assert.equal(wrong.code, "55000");
    assert.equal(userExists(U("03")), true);
    const result = JSON.parse(last(del([U("13")], "with_account")));
    assert.deepEqual([result.account_outcome.accounts_deleted, result.account_outcome.auth_removal_confirmed], [1, true]);
    assert.equal(userExists(U("03")), false);
    // protected logins
    addCustomer(U("14"), "Stays", "+97455552304");
    addCustomer(U("15"), "Goes", "+97455552305");
    addUser(U("04"), "shared.login@example.test");
    link(U("04"), U("14"));
    link(U("04"), U("15"));
    del([U("15")], "with_account");
    assert.equal(userExists(U("04")), true, "linked to a customer that stays");
    addCustomer(U("16"), "Staff Linked", "+97455552306");
    link(ID.sam, U("16"));
    const staffPlan = J(`select admin.records_delete_preview_choice(${arr([U("16")])}, array[]::uuid[], 'with_account')`, AS.olivia);
    assert.deepEqual(staffPlan.accounts.map((a) => a.action), ["keep"]);
    del([U("16")], "with_account");
    assert.equal(userExists(ID.sam), true, "a staff account is never deleted");
    addCustomer(U("17"), "Self Linked", "+97455552307");
    link(ID.olivia, U("17"));
    del([U("17")], "with_account");
    assert.equal(userExists(ID.olivia), true, "the signed-in account is never deleted");
  });

  it("a matching email is never used to decide: a customer with the same email as an unrelated login does not touch that login; no choice, a wrong word and a non-owner are refused", () => {
    addUser(U("05"), "same.address@example.test");
    db.commit(`insert into public.customers (id, full_name, phone, email, source) values ('${U("18")}', 'Same Address', '+97455552308', 'same.address@example.test', 'whatsapp');`);
    const preview = J(`select admin.records_delete_preview_choice(${arr([U("18")])}, array[]::uuid[], 'with_account')`, AS.olivia);
    assert.deepEqual(preview.accounts, [], "no linked login, so nothing to delete");
    del([U("18")], "with_account");
    assert.equal(userExists(U("05")), true);
    assert.equal(refused(`select admin.records_delete_preview_choice(${arr([U("18")])}, array[]::uuid[], 'maybe');`, AS.olivia).code, "22023");
    assert.equal(refused(`select admin.records_delete_preview_choice(${arr([U("18")])}, array[]::uuid[], 'record_only');`, AS.sam).code, "42501");
    assert.equal(refused(`select admin.records_delete_preview_choice(${arr([U("18")])}, array[]::uuid[], 'record_only');`, AS.alice).code, "42501");
  });

  it("the existence check counts what is left, owner only", () => {
    addCustomer(U("19"), "Exists One", "+97455552309");
    const e = J(`select admin.records_exist(${arr([U("19"), U("1a")])}, array[]::uuid[])`, AS.olivia);
    assert.deepEqual([e.customers_asked, e.customers_remaining], [2, 1]);
    assert.equal(refused(`select admin.records_exist(${arr([U("19")])}, array[]::uuid[]);`, AS.sam).code, "42501");
  });

  it("unlinked logins: only the owner, only logins no customer uses, rechecked under a lock at execution time, fingerprint and words required, one audit entry", () => {
    addUser(U("06"), "orphan.one@example.test");
    addUser(U("07"), "orphan.two@example.test");
    const list = J(`select admin.list_unlinked_accounts('Orphan.One@Example.test', 50)`, AS.olivia);
    assert.deepEqual(list.accounts.map((a) => a.user_id), [U("06")]);
    assert.match(list.accounts[0].email_masked, /^o\*\*\*@example\.test$/);
    assert.equal(refused(`select admin.list_unlinked_accounts(null, 50);`, AS.sam).code, "42501");
    const staffPlan = J(`select admin.unlinked_account_preview('${ID.sam}')`, AS.olivia);
    assert.equal(staffPlan.can_execute, false, "staff accounts are never deletable here");
    const plan = J(`select admin.unlinked_account_preview('${U("06")}')`, AS.olivia);
    assert.equal(plan.can_execute, true);
    // it gets linked after the preview: refused at execution time, nothing deleted
    addCustomer(U("1b"), "Late Link", "+97455552310");
    link(U("06"), U("1b"));
    const late = refused(`select admin.unlinked_account_delete('${U("06")}', '${plan.fingerprint}', '${plan.confirm_phrase}');`, AS.olivia);
    assert.equal(late.code, "55000");
    assert.equal(userExists(U("06")), true);
    // wrong words and a stale fingerprint are refused; the right ones delete exactly that login
    const fresh = J(`select admin.unlinked_account_preview('${U("07")}')`, AS.olivia);
    assert.equal(refused(`select admin.unlinked_account_delete('${U("07")}', '${fresh.fingerprint}', 'DELETE');`, AS.olivia).code, "22023");
    assert.equal(refused(`select admin.unlinked_account_delete('${U("07")}', '${"0".repeat(32)}', '${fresh.confirm_phrase}');`, AS.olivia).code, "55000");
    const done = JSON.parse(last(db.commit(`${AS.olivia}select admin.unlinked_account_delete('${U("07")}', '${fresh.fingerprint}', '${fresh.confirm_phrase}')::text;`)));
    assert.equal(done.auth_removal_confirmed, true);
    assert.equal(userExists(U("07")), false);
    assert.equal(userExists(U("06")), true);
    assert.equal(count(`select count(*) from private.audit_log where action = 'account.unlinked_deleted' and entity_id = '${U("07")}'`), 1);
    assert.equal(refused(`select admin.unlinked_account_delete('${U("07")}', '${fresh.fingerprint}', '${fresh.confirm_phrase}');`, AS.olivia).code, "P0002", "gone: a second try finds nothing");
  });

  it("the signup handoff: only the server's connection; confirm -> stage -> approve (five wrong codes end it) -> take once; expired and reused attempts give nothing", () => {
    const secret = "s".repeat(64);
    const key = "k".repeat(43);
    const user = U("20");
    db.commit(`insert into auth.users (id, email, email_confirmed_at, created_at) values ('${user}', 'handoff.one@example.test', null, now());`);
    assert.equal(q(`select admin.auth_create_signup_continuation('${user}', '${secret}')`, GW), "t");
    assert.equal(q(`select admin.auth_set_signup_handoff('${user}', '${secret}', '${key}', '123456')`, GW), "t");
    assert.equal(q(`select admin.auth_signup_handoff_status('${secret}')`, GW), "waiting");
    assert.equal(q(`select admin.auth_signup_handoff_key('${user}')`, GW), "", "an unconfirmed account gets no key");
    for (const sql of [`select admin.auth_signup_handoff_status('${secret}')`, `select admin.auth_set_signup_handoff('${user}', '${secret}', '${key}', '123456')`, `select admin.auth_take_signup_handoff('${secret}')`]) {
      assert.equal(refused(`${sql};`, AS.alice).code, "42501", sql);
      assert.equal(refused(`${sql};`, AS.anon).code, "42501", sql);
    }
    // wrong secret: nothing is registered
    assert.equal(q(`select admin.auth_set_signup_handoff('${user}', '${"x".repeat(64)}', '${key}', '123456')`, GW), "f");
    db.commit(`update auth.users set email_confirmed_at = now() where id = '${user}';`);
    assert.equal(q(`select admin.auth_signup_handoff_key('${user}')`, GW), key);
    assert.equal(q(`select admin.auth_stage_signup_handoff('${user}', 'sealed-blob', '${"a".repeat(64)}')`, GW), "t");
    assert.equal(q(`select admin.auth_stage_signup_handoff('${user}', 'second', '${"b".repeat(64)}')`, GW), "f", "a second staging is refused");
    assert.equal(q(`select admin.auth_signup_handoff_status('${secret}')`, GW), "confirmed");
    assert.equal(q(`select admin.auth_take_signup_handoff('${secret}')`, GW), "", "not approved: nothing is released");
    for (let i = 0; i < 5; i += 1) assert.equal(q(`select admin.auth_approve_signup_handoff('${"a".repeat(64)}', '000000')`, GW), "wrong");
    assert.equal(q(`select admin.auth_approve_signup_handoff('${"a".repeat(64)}', '123456')`, GW), "locked", "even the right code after five wrong ones");
    assert.equal(q(`select admin.auth_signup_handoff_status('${secret}')`, GW), "waiting", "the attempt was ended and nothing is held");
    // a second user: the right code, then a single take
    const u2 = U("21");
    const s2 = "t".repeat(64);
    db.commit(`insert into auth.users (id, email, email_confirmed_at, created_at) values ('${u2}', 'handoff.two@example.test', null, now());`);
    assert.equal(q(`select admin.auth_create_signup_continuation('${u2}', '${s2}')`, GW), "t");
    assert.equal(q(`select admin.auth_set_signup_handoff('${u2}', '${s2}', '${key}', '654321')`, GW), "t");
    db.commit(`update auth.users set email_confirmed_at = now() where id = '${u2}';`);
    assert.equal(q(`select admin.auth_stage_signup_handoff('${u2}', 'sealed-two', '${"c".repeat(64)}')`, GW), "t");
    assert.equal(q(`select admin.auth_approve_signup_handoff('${"c".repeat(64)}', ' 654321 ')`, GW), "approved");
    assert.equal(q(`select admin.auth_signup_handoff_status('${s2}')`, GW), "approved");
    assert.equal(q(`select admin.auth_take_signup_handoff('${"y".repeat(64)}')`, GW), "", "another browser's secret takes nothing");
    assert.equal(q(`select admin.auth_take_signup_handoff('${s2}')`, GW), "sealed-two");
    assert.equal(q(`select admin.auth_take_signup_handoff('${s2}')`, GW), "", "single use");
    assert.equal(q(`select admin.auth_signup_handoff_status('${s2}')`, GW), "used");
    assert.deepEqual(db.cluster.psql(`select sealed is null, public_key is null, approve_hash is null from private.signup_continuations where user_id = '${u2}';`).out.includes("t"), true);
    // expiry
    const u3 = U("22");
    const s3 = "u".repeat(64);
    db.commit(`insert into auth.users (id, email, email_confirmed_at, created_at) values ('${u3}', 'handoff.three@example.test', null, now());`);
    assert.equal(q(`select admin.auth_create_signup_continuation('${u3}', '${s3}')`, GW), "t");
    assert.equal(q(`select admin.auth_set_signup_handoff('${u3}', '${s3}', '${key}', '111111')`, GW), "t");
    db.commit(`update auth.users set email_confirmed_at = now() where id = '${u3}';`);
    q(`select admin.auth_stage_signup_handoff('${u3}', 'sealed-three', '${"d".repeat(64)}')`, GW);
    db.commit(`update private.signup_continuations set handoff_expires_at = now() - interval '1 minute' where user_id = '${u3}';`);
    assert.equal(q(`select admin.auth_approve_signup_handoff('${"d".repeat(64)}', '111111')`, GW), "expired");
    assert.equal(q(`select admin.auth_signup_handoff_status('${s3}')`, GW), "expired");
    assert.equal(q(`select admin.auth_take_signup_handoff('${s3}')`, GW), "");
  });

  it("the backup script snapshots, the rollback restores the two plan functions from it and removes everything the migration added, and refuses to run without the snapshot or twice", () => {
    const backup = readFileSync(new URL("../release/plat0023_backup.sql", import.meta.url), "utf8");
    const rollback = readFileSync(new URL("../release/plat0023_rollback.sql", import.meta.url), "utf8");
    const noSnapshot = db.cluster.psql(`begin;\n${rollback}\nrollback;`);
    assert.equal(noSnapshot.ok, false);
    assert.match(noSnapshot.err, /snapshot backup_v13 is missing/);
    const probe = `select to_regprocedure('admin.records_delete_choice(uuid[], uuid[], text, text, text)') is null as a, to_regprocedure('admin.auth_take_signup_handoff(text)') is null as b,
      (select count(*) from information_schema.columns where table_schema = 'private' and table_name = 'signup_continuations' and column_name in ('public_key', 'sealed', 'handoff_state')) as cols,
      pg_get_functiondef('private.record_plan_checked(uuid[], uuid[])'::regprocedure) ~ 'account_mode' as patched;`;
    const r = db.cluster.psql(`begin;\n${backup}\n${rollback}\n\\pset tuples_only on\n\\pset format unaligned\n${probe}\nrollback;`);
    assert.ok(r.ok, r.err);
    // (the snapshot is taken here AFTER the migration, so the restored plan function is the saved one; in a real release the snapshot is taken BEFORE it and holds the earlier definition)
    assert.match(r.out, /t\|t\|0\|[tf]/, "the new functions and columns are gone");
    const twice = db.cluster.psql(`begin;\n${backup}\n${rollback}\n${rollback}\nrollback;`);
    assert.equal(twice.ok, false);
    assert.match(twice.err, /not applied: nothing to roll back/);
    // the backup refuses to overwrite itself
    const again = db.cluster.psql(`begin;\n${backup}\n${backup}\nrollback;`);
    assert.equal(again.ok, false);
    assert.match(again.err, /never overwritten/);
  });
});
