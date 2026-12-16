// PLAT-0022-B in a real PostgreSQL with the real migrations: the sign-up status check. It answers one word about one address, only on the server's connection, counts and limits the attempt before
// answering, reads only the authentication user record, and treats every kind of account alike.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, describe, it } from "node:test";
import { findPgBin, asRole } from "./harness.mjs";
import { ID, startDatabase } from "./fixtures.mjs";

const haveServer = Boolean(findPgBin());
if (!haveServer && process.env.M1_REQUIRE_PG === "1") throw new Error("M1_REQUIRE_PG=1 but no PostgreSQL server programs were found (set PG_BIN)");
const suite = haveServer ? describe : describe.skip;

const gw = `reset role;\nreset session authorization;\nset session authorization m1_staff_gateway;\nselect set_config('request.jwt.claims', '{"role":"authenticated"}', true);\n`;

suite("PLAT-0022-B: the sign-up status check", () => {
  let db;
  const val = (q, who = gw) => {
    const r = db.cluster.psql(`begin;\n${who}\\pset tuples_only on\n\\pset format unaligned\n${q.replace(/;\s*$/, "")};\ncommit;`);
    assert.ok(r.ok, r.err);
    return (r.out.split("\n").filter((l) => l && l !== "BEGIN" && l !== "COMMIT").pop() ?? "").trim();
  };
  const fail = (q, who = gw) => {
    const r = db.cluster.psql(`\\set VERBOSITY verbose\nbegin;\n${who}\n${q}\nrollback;`);
    assert.equal(r.ok, false, q);
    return /ERROR:\s+(\w+):/.exec(r.err)?.[1] ?? "";
  };
  const status = (email, ip = "null") => val(`select admin.auth_signup_status('${email}', ${ip})`);

  before(() => {
    db = startDatabase({ schedule: "confirmed" });
    db.commit(`insert into auth.users (id, email, email_confirmed_at) values ('00000000-0000-4000-8000-0000000000d2', 'registered.one@example.test', now());
      insert into auth.users (id, email, email_confirmed_at) values ('00000000-0000-4000-8000-0000000000d1', 'pending@example.test', null);`);
  });
  after(() => db?.stop());

  it("new, unconfirmed and confirmed; case and spaces do not matter; the staff members' accounts answer exactly like customers' (only the word 'confirmed')", () => {
    assert.equal(status("fresh.person@example.test"), "new");
    assert.equal(status("registered.one@example.test"), "confirmed");
    assert.equal(status("  REGISTERED.One@Example.TEST "), "confirmed");
    assert.equal(status("pending@example.test"), "unconfirmed");
    assert.equal(status("Pending@EXAMPLE.test"), "unconfirmed");
    // the owner's and a staff member's accounts (fixtures) are plain accounts to this check
    assert.ok(["confirmed", "unconfirmed"].includes(status("olivia@example.test")));
  });

  it("a customer business record made by hand (no authentication account) is NOT an account", () => {
    db.commit(`insert into public.customers (full_name, email, source) values ('Walk-in Customer', 'walkin@example.test', 'walk_in') on conflict do nothing;`);
    assert.equal(val("select count(*) from public.customers where email = 'walkin@example.test'", "reset role;\n"), "1", "the business record exists");
    assert.equal(status("walkin@example.test"), "new");
  });

  it("only the server's connection can ask; a customer's own token, anon and a stranger cannot; the table is unreachable; a malformed address is refused", () => {
    assert.equal(fail("select admin.auth_signup_status('registered.one@example.test', null)", asRole({ sub: ID.alice, aal: "aal1" })), "42501");
    assert.equal(fail("select admin.auth_signup_status('registered.one@example.test', null)", asRole({ role: "anon" })), "42501");
    assert.equal(fail("select count(*) from private.signup_attempts", asRole({ sub: ID.alice, aal: "aal1" })), "42501");
    assert.equal(fail("select admin.auth_signup_status('not an address', null)"), "22023");
    assert.equal(fail(`select admin.auth_signup_status('${"a".repeat(260)}@example.test', null)`), "22023");
  });

  it("attempts are counted and limited BEFORE the answer: 6 per address and 15 per network address in 10 minutes; the limit does not reveal anything", () => {
    db.commit("delete from private.signup_attempts;");
    for (let i = 0; i < 6; i += 1) assert.equal(status("limited.one@example.test"), "new");
    assert.equal(fail("select admin.auth_signup_status('limited.one@example.test', null)"), "54000");
    assert.equal(fail("select admin.auth_signup_status('LIMITED.ONE@example.test', null)"), "54000", "the same address in other capitals is the same address");
    assert.equal(status("registered.one@example.test"), "confirmed", "another address is not limited by it");
    for (let i = 0; i < 15; i += 1) assert.ok(["new", "confirmed"].includes(status(`ip${i}@example.test`, "'iphash'")));
    assert.equal(fail("select admin.auth_signup_status('another@example.test', 'iphash')"), "54000", "the network address limit");
    assert.equal(status("another@example.test", "'otherhash'"), "new");
    // old attempts stop counting
    db.commit("update private.signup_attempts set at = now() - interval '11 minutes';");
    assert.equal(status("limited.one@example.test"), "new");
    // only a hash of the address is kept
    assert.equal(val("select count(*) from private.signup_attempts where email_hash = convert_to('limited.one@example.test', 'UTF8')", "reset role;\n"), "0");
  });

  it("the rollback script removes the function and the table and refuses a second run", () => {
    const rollback = readFileSync(new URL("../release/signup_status_rollback.sql", import.meta.url), "utf8");
    const r = db.cluster.psql(`begin;\n${rollback}\nselect to_regprocedure('admin.auth_signup_status(text, text)') is null as gone, to_regclass('private.signup_attempts') is null as gone2;\nrollback;`);
    assert.ok(r.ok, r.err);
    assert.match(r.out, /t\s*\|\s*t/);
    const twice = db.cluster.psql(`begin;\n${rollback}\n${rollback}\nrollback;`);
    assert.equal(twice.ok, false);
    assert.match(twice.err, /not applied: nothing to roll back/);
  });
});
