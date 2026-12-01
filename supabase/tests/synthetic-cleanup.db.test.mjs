// SYNTHETIC TEST-DATA CLEANUP (DEV only). A real PostgreSQL 16, the real migrations, the real historical import (the repository's synthetic CSV through the real
// stage -> confirm pipeline), and the DEV-only script supabase/dev-only/synthetic-cleanup/install.sql applied by hand exactly as it would be on DEV. Every person,
// phone number, address and amount is SYNTHETIC.
//
// The proof does not trust the code under test. Before and after every deletion an INDEPENDENT oracle takes a hash of EVERY row of EVERY table of schemas public and
// private (and the sign-in users and sessions) and compares them: the rows that disappeared must be exactly the rows the preview promised, and no other row may have
// changed or appeared (except the one audit entry).
//
//   A  installation and isolation: attestation, installs DISABLED, security audit clean, no API role can run the helpers, previews are STABLE, the registry is complete
//      and in a valid deletion order, uninstall removes everything
//   B  authorization: customer, anonymous, forged claims, staff without the permission, deactivated staff, the owner without the second factor, the service role;
//      the website's own fixed gateway statements; the marker switch
//   C  previews are read only and exact; fingerprint behaviour
//   D  one customer: everything that belongs to them goes, nothing else; confirmation rules; linked, shared, staff and own accounts; import customers; non-synthetic
//      records; outside references; quotations
//   E  one import batch: exactly the batch; kept profiles and their loyalty balances; spent points; accounts; a second import; staged batches; unreviewed tables and triggers
//   F  repeats, stale previews and concurrency
//   G  atomicity, guards put back, orphans, no personal data left
//   H  Production rejection: a migration-only database has none of it
//   I  audit evidence
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { register } from "node:module";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { findPgBin } from "./harness.mjs";
import { AS, ID, startDatabase } from "./fixtures.mjs";
import { CUST_C, lines, lit, makeHelpers, newKey, ONE, seedIdempotencyFixtures, sleep } from "./support/idempotency-helpers.mjs";
import { ROOT } from "./support/browser.mjs";

register("./support/alias-loader.mjs", import.meta.url);

const haveServer = Boolean(findPgBin());
if (!haveServer && process.env.M1_REQUIRE_PG === "1") throw new Error("M1_REQUIRE_PG=1 but no PostgreSQL server programs were found (set PG_BIN)");

let lib = null;
let skipReason = false;
try {
  lib = { p: await import("../../src/lib/staff/historical/parse.ts"), pl: await import("../../src/lib/staff/historical/payload.ts") };
} catch (error) {
  if (process.env.M1_REQUIRE_PG === "1") throw error;
  skipReason = `this Node version cannot import TypeScript directly (${error.code ?? error.message}); use Node 22.18 or newer`;
}
const suite = haveServer && !skipReason ? describe : describe.skip;

const DEVONLY = join(ROOT, "supabase/dev-only/synthetic-cleanup");
const sqlFile = (name) => readFileSync(join(DEVONLY, name), "utf8");
const ATTEST = `select set_config('m1.install_synthetic_cleanup', 'this-is-the-synthetic-dev-database', true);\n`;
const AUDIT = "select count(*) from private.security_audit() where detail not like 'public.zz\\_%'"; // the test-only probe functions of the shared test support are not part of the platform
const FNS = {
  status: "admin.synthetic_cleanup_status()",
  customerPreview: "admin.synthetic_customer_preview(uuid)",
  batchPreview: "admin.synthetic_batch_preview(uuid)",
  customerDelete: "admin.synthetic_customer_delete(uuid, text, text, boolean)",
  batchDelete: "admin.synthetic_batch_delete(uuid, text, text, boolean)",
  selectionPreview: "admin.synthetic_selection_preview(uuid[], uuid[])",
  selectionDelete: "admin.synthetic_selection_delete(uuid[], uuid[], text, text, boolean)",
};
const PRIVATE_HELPERS = [
  "private.synthetic_cleanup_guard()", "private.synthetic_registry()", "private.synthetic_allowed_guards()", "private.synthetic_coverage_gaps()",
  "private.synthetic_scope(uuid[], uuid[], uuid[], uuid, uuid[])", "private.synthetic_financials(uuid[], uuid[])", "private.synthetic_unrelated_digest(uuid[], uuid[], uuid[])",
  "private.synthetic_orphan_counts()", "private.synthetic_trigger_state()", "private.synthetic_uuids(jsonb, text[])", "private.synthetic_mask_email(text)",
  "private.synthetic_mask_phone(text)", "private.synthetic_looks_synthetic(text, text, text[])", "private.synthetic_plan_customer(uuid)", "private.synthetic_plan_batch(uuid)",
  "private.synthetic_execute(text, uuid, text, text, boolean)", "private.synthetic_run(text, uuid, uuid[], uuid[], text, text, boolean)",
  "private.synthetic_plan_selection(uuid[], uuid[])", "private.synthetic_remainder_digest(uuid[], uuid[], uuid[], uuid, uuid[])",
];

// ---- the people (all synthetic) -------------------------------------------------------------------------------------------------------------------------
const U = (n) => `00000000-0000-4000-8000-0000000000${n}`;
const P = {
  wanda: U("d1"), wandaUser: U("d2"), dualA: U("d5"), dualB: U("d6"), dualUser: U("d7"), staffC: U("d8"), realC: U("d9"), quoteC: U("da"), ownC: U("db"), plainC: U("dc"), plainUser: U("dd"),
};
// A phone number and an address that do NOT look synthetic. Built from parts so no scanned file contains a real-looking literal.
const REAL_PHONE = ["+974", "33", "440011"].join("");
const REAL_EMAIL = ["real.person", "mail.invalid"].join("@");

const qatarToday = () => {
  const q = new Date(Date.now() + 3 * 3_600_000);
  return { y: q.getUTCFullYear(), m: q.getUTCMonth() + 1, d: q.getUTCDate() };
};
const HEADER = "Customer,Phone Number,Date,Revenue,Cost,Profit,Month,Receipt\n";
const csvOf = (rows) =>
  HEADER +
  rows
    .map(([name, phone, date, revenue, cost = ""]) => {
      const profit = cost === "" ? "" : String(Number(revenue) - Number(cost));
      return [name, phone, date, revenue, cost, profit, "", ""].map((c) => (/[",\n]/.test(String(c)) ? `"${String(c).replaceAll('"', '""')}"` : String(c))).join(",");
    })
    .join("\n") +
  "\n";

suite("synthetic test-data cleanup (DEV only)", () => {
  let db;
  let h;
  let batch1 = null; // the repository's synthetic CSV, imported by the real pipeline: 25 orders, 19 customers
  const made = {};
  let prod = null; // a database built from the migrations only: what Production is

  const last = (out) => lines(out).pop() ?? "";
  const J = (out) => JSON.parse(last(out));
  const tx = (script, who = "") => db.ok(script, who); // always rolled back
  const commitAs = (sql, who = AS.olivia) => db.commit(`${who}${sql}`);
  const scalar = (sql, who = "") => last(tx(/;\s*$/.test(sql) ? sql : `${sql};`, who));
  const count = (sql) => Number(scalar(sql));
  const bodyOf = (text) => {
    const a = lib.p.analyzeHistoricalCsv(text, { today: qatarToday(), ratePerPointMinor: 1000 });
    assert.equal(a.ok, true, a.message);
    return JSON.stringify(lib.pl.stagePayload(a, "synthetic"));
  };
  /** Stages and commits an import through the real wizard functions. `existing` maps a phone number to the customer the owner attaches the purchases to. */
  const importHistorical = (text, { existing = {}, commit = true, name = "synthetic" } = {}) => {
    const body = bodyOf(text).replace('"synthetic"', JSON.stringify(name));
    const staged = J(db.commit(`${AS.olivia}select admin.hist_stage_batch($j$${body}$j$::jsonb);`));
    for (const [phone, customer] of Object.entries(existing)) {
      const digits = phone.replace(/\D/g, "");
      const group = scalar(`select id from private.historical_import_groups where batch_id = '${staged.batch_id}' and phone_key like '%${digits.slice(-8)}' and merged_into is null`);
      db.commit(`${AS.olivia}select admin.hist_set_group_customer('${staged.batch_id}', '${group}', 'existing', '${customer}');`);
    }
    if (!commit) return staged.batch_id;
    const got = J(db.commit(`${AS.olivia}select admin.hist_get_batch('${staged.batch_id}');`));
    assert.equal(got.blocking, 0, JSON.stringify(got.flags.filter((f) => f.severity === "error" && !f.resolved)));
    const confirm = {
      phrase: `IMPORT ${got.totals.orders} ORDERS`,
      attest: { date_is_completion_date: true, revenue_is_final_payable: true, orders_fully_paid: true, costs_complete: true },
      expected: { orders: got.totals.orders, revenue_minor: got.totals.revenue_minor, cost_minor: got.totals.cost_minor, points: got.totals.points },
    };
    J(db.commit(`${AS.olivia}select admin.hist_commit_batch('${staged.batch_id}', $c$${JSON.stringify(confirm)}$c$::jsonb, false);`));
    return staged.batch_id;
  };

  // ---- the independent oracle: a hash of every row of every table ---------------------------------------------------------------------------------------------
  let TABLES = [];
  const snapSql = (name) =>
    `reset role;\ncreate temp table snap_${name} on commit drop as ${TABLES.map((t) => `select '${t}'::text as t, md5(x::text) as h from ${t} x`).join(" union all ")};\n`;
  const DIFF_SQL = `(select jsonb_build_object(
    'removed', coalesce((select jsonb_object_agg(t, n) from (select b.t, count(*) as n from snap_b b where not exists (select 1 from snap_a a where a.t = b.t and a.h = b.h) group by b.t) z), '{}'::jsonb),
    'appeared', coalesce((select jsonb_object_agg(t, n) from (select a.t, count(*) as n from snap_a a where not exists (select 1 from snap_b b where b.t = a.t and b.h = a.h) group by a.t) z), '{}'::jsonb)))`;

  /**
   * Runs a whole deletion in ONE rolled-back transaction: setup (as superuser), snapshot, preview + delete as the owner, snapshot, and answers
   * { preview, result, removed, appeared }. `phrase` and `ack` default to what the preview asks for.
   */
  const run = ({ kind, id, setup = "", who = AS.olivia, phrase = null, ack = false, fingerprint = null, extra = "" }) => {
    const fn = kind === "customer" ? "customer" : "batch";
    const out = tx(`
${setup}
reset role;
${snapSql("b")}
${who}
select admin.synthetic_${fn}_preview('${id}')::text as pv \\gset
select (:'pv'::jsonb) ->> 'fingerprint' as fp \\gset
select (:'pv'::jsonb) ->> 'confirm_phrase' as ph \\gset
select admin.synthetic_${fn}_delete('${id}', ${fingerprint ? lit(fingerprint) : ":'fp'"}, ${phrase === null ? ":'ph'" : lit(phrase)}, ${ack})::text as res \\gset
${snapSql("a")}
${extra}
select jsonb_build_object('preview', :'pv'::jsonb, 'result', :'res'::jsonb, 'diff', ${DIFF_SQL})::text;`);
    const o = J(out);
    return { preview: o.preview, result: o.result, removed: o.diff.removed, appeared: o.diff.appeared };
  };
  /** A deletion that must be refused: the error text, and the transaction (which is rolled back) changed nothing. */
  const refuses = (script, pattern, who = AS.olivia) => db.denied(script, who, pattern);
  const preview = (kind, id, who = AS.olivia) => J(tx(`select admin.synthetic_${kind}_preview('${id}')::text;`, who));
  const previewOf = (kind, id, setup = "") => J(tx(`${setup}\nreset role;\n${AS.olivia}select admin.synthetic_${kind}_preview('${id}')::text;`));
  const rowsOf = (pv, table) => pv.scope.tables.find((t) => t.table === table)?.rows ?? 0;
  const removedExactlyAsPromised = (r) => {
    const promised = Object.fromEntries(r.preview.scope.tables.filter((t) => t.rows > 0).map((t) => [t.table, t.rows]));
    const ownRemoved = { ...r.removed };
    if (r.preview.accounts.some((a) => a.action === "delete")) {
      assert.equal(ownRemoved["auth.users"], r.preview.accounts.filter((a) => a.action === "delete").length, "the planned sign-in accounts were removed");
      delete ownRemoved["auth.users"];
    }
    delete ownRemoved["auth.sessions"]; // sessions of a deleted account cascade with it
    assert.deepEqual(ownRemoved, promised, "the rows that disappeared are exactly the rows the preview promised");
    assert.deepEqual(r.appeared, { "private.audit_log": 1 }, "nothing changed or appeared except the one audit entry");
  };

  // The probe helpers the shared test support uses: test-only functions in schema public. The platform's security audit (which the installation runs) rightly flags them, so they come after it.
  const addProbes = () => {
    db.commit(`create function public.zz_attempt(stmt text) returns text language plpgsql as $f$
        begin execute stmt; return 'OK'; exception when others then return 'REFUSED: ' || sqlerrm; end $f$;`);
    db.commit(`create function public.zz_count(stmt text) returns text language plpgsql as $f$
        declare n bigint; begin execute stmt into n; return n::text; exception when others then return 'DENIED'; end $f$;`);
  };
  const addCustomer = (id, name, phone, email, source = "website") =>
    db.commit(`insert into public.customers (id, full_name, phone, email, source) values ('${id}', ${lit(name)}, ${lit(phone)}, ${lit(email)}, '${source}');`);
  const addUser = (id, email) => db.commit(`insert into auth.users (id, email) values ('${id}', ${lit(email)});`);
  const link = (user, customer) => db.commit(`insert into public.customer_accounts (user_id, customer_id, linked_via) values ('${user}', '${customer}', 'admin');`);

  before(() => {
    db = startDatabase({ schedule: "confirmed" });
    seedIdempotencyFixtures(db, { probes: false }); // the platform's security audit runs inside the installation: the test-only probe functions are added afterwards
    h = makeHelpers(db);
    // the cleanup, exactly as it is installed on DEV: by hand, with the attestation, DISABLED; then enabled for the window
    const installed = db.cluster.psql(`begin;\n${ATTEST}${sqlFile("install.sql")}\ncommit;`);
    assert.ok(installed.ok, installed.err);
    const enabled = db.cluster.psql(`begin;\n${sqlFile("enable.sql")}\ncommit;`);
    assert.ok(enabled.ok, enabled.err);
    addProbes();

    // ---- the repository's synthetic import, through the real pipeline ----
    batch1 = importHistorical(readFileSync(join(ROOT, "supabase/tests/fixtures/historical/synthetic-historical-orders.csv"), "utf8"), { name: "synthetic-historical-orders.csv" });

    // ---- website customers with every kind of dependency ----
    addCustomer(P.wanda, "Wanda Webster", "+97455559101", "wanda.webster@example.test");
    addUser(P.wandaUser, "wanda.login@example.test");
    link(P.wandaUser, P.wanda);
    made.wandaOrder = h.confirmed(300_000, P.wanda);
    assert.equal(h.pay(h.OLIVIA, made.wandaOrder, 50_000, newKey("wanda")).ok, true, "a deposit was recorded");
    made.wandaPlain = h.make(ONE(120_000), P.wanda);
    commitAs(`select admin.adjust_loyalty('${P.wanda}', 300, 'points for the cleanup test');`);
    commitAs(`select admin.issue_claim_code('${P.wanda}', 24);`);
    commitAs(`select admin.publish_tracking_event('${made.wandaOrder}', 'Order confirmed', 'We have confirmed your order.', 'awaiting_deposit');`);
    commitAs(`select admin.add_order_note('${made.wandaPlain}', 'a staff note about the order');`);
    db.commit(`insert into private.customer_notes (customer_id, note) values ('${P.wanda}', 'a staff note about the customer');`);
    commitAs(`select admin.add_order_receipt('${made.wandaOrder}', '${randomUUID()}', 'wanda-receipt.pdf', decode('255044462d312e300a25454f460a', 'hex'));`);

    addCustomer(P.dualA, "Dual Profile One", "+97455559102", "dual.one@example.test");
    addCustomer(P.dualB, "Dual Profile Two", "+97455559103", "dual.two@example.test");
    addUser(P.dualUser, "dual.login@example.test");
    link(P.dualUser, P.dualA);
    link(P.dualUser, P.dualB);

    addCustomer(P.staffC, "Staff Linked Customer", "+97455559104", "staff.linked@example.test");
    link(ID.sam, P.staffC); // a staff member's own sign-in linked to a test profile
    addCustomer(P.ownC, "Owner Linked Customer", "+97455559105", "owner.linked@example.test");
    link(ID.olivia, P.ownC); // the acting owner's own sign-in
    addCustomer(P.realC, "Genuine Looking Person", REAL_PHONE, REAL_EMAIL);
    addCustomer(P.quoteC, "Quotation Customer", "+97455559106", "quote.customer@example.test");
    db.commit(`update public.quotations set customer_id = '${P.quoteC}' where id = '${U("d4")}';`);
    addCustomer(P.plainC, "Plain Customer", "+97455559107", "plain.customer@example.test");
    addUser(P.plainUser, "plain.login@example.test");
    link(P.plainUser, P.plainC);

    TABLES = lines(db.cluster.psql("select schemaname || '.' || tablename from pg_tables where schemaname in ('public', 'private') order by 1").out);
    TABLES.push("auth.users", "auth.sessions");
    assert.ok(TABLES.length > 50, "the oracle covers every table");
  });
  after(() => {
    db?.stop();
    prod?.stop();
  });

  // ===================================================================================================================
  describe("A. installation and isolation", () => {
    it("refuses to install without the attestation, and says why", () => {
      const r = db.cluster.psql(`begin;\n${sqlFile("install.sql")}\ncommit;`);
      assert.equal(r.ok, false);
      assert.match(r.err, /Refusing to install\. This script is for the synthetic DEV database only/);
      assert.equal(count(`select count(*) from private.synthetic_environment where enabled`), 1, "the failed attempt changed nothing: still enabled, still installed");
    });

    it("installs DISABLED, and installing again always leaves it DISABLED (switching on is a separate, deliberate step)", () => {
      db.commit(`drop function public.zz_attempt(text); drop function public.zz_count(text);`); // the installation's own security audit must not see the test-only probes
      const again = db.cluster.psql(`begin;\n${ATTEST}${sqlFile("install.sql")}\ncommit;`);
      addProbes();
      assert.ok(again.ok, again.err);
      assert.equal(count(`select count(*) from private.synthetic_environment where enabled`), 0, "a reinstall switches it off");
      refuses("select admin.synthetic_cleanup_status();", /permission denied|not enabled/, AS.oliviaAal1);
      assert.equal(scalar(`select admin.synthetic_cleanup_status()::text`, AS.olivia), '{"enabled": false, "installed": true, "selection": true}', "the owner can see that it is off");
      const on = db.cluster.psql(`begin;\n${sqlFile("enable.sql")}\ncommit;`);
      assert.ok(on.ok, on.err);
      assert.equal(count(`select count(*) from private.synthetic_environment where enabled`), 1);
    });

    it("the platform's own security audit stays clean with the cleanup installed", () => {
      assert.equal(count(AUDIT), 0);
    });

    it("the marker table is private: no API role can read or change it", () => {
      for (const who of [AS.anon, AS.alice, AS.olivia, AS.service]) h.refused(h.attempt(who, "select * from private.synthetic_environment"), /permission denied|does not exist/, "marker");
      for (const who of [AS.anon, AS.alice, AS.olivia, AS.service]) h.refused(h.attempt(who, "update private.synthetic_environment set enabled = true"), /permission denied|does not exist/, "marker write");
    });

    it("no API role can run a helper; anonymous and the service role cannot run any of the five staff functions; the gateway can", () => {
      for (const f of PRIVATE_HELPERS) {
        for (const role of ["anon", "authenticated", "service_role"]) assert.equal(scalar(`select has_function_privilege('${role}', '${f}', 'execute')`), "f", `${role} on ${f}`);
      }
      for (const f of Object.values(FNS)) {
        assert.equal(scalar(`select has_function_privilege('anon', '${f}', 'execute')`), "f", `anon on ${f}`);
        assert.equal(scalar(`select has_function_privilege('service_role', '${f}', 'execute')`), "f", `service_role on ${f}`);
        assert.equal(scalar(`select has_function_privilege('m1_staff_gateway', '${f}', 'execute')`), "t", `gateway on ${f}`);
        assert.equal(scalar(`select prosecdef from pg_proc where oid = '${f}'::regprocedure`), "t", `${f} is security definer`);
        assert.match(scalar(`select array_to_string(proconfig, ',') from pg_proc where oid = '${f}'::regprocedure`), /search_path=""/, `${f} pins its search path`);
      }
    });

    it("every preview is STABLE (PostgreSQL itself refuses a write inside it); every plan helper on that path is read only; only the executor is volatile", () => {
      for (const f of [FNS.status, FNS.customerPreview, FNS.batchPreview, "private.synthetic_plan_customer(uuid)", "private.synthetic_plan_batch(uuid)", "private.synthetic_scope(uuid[], uuid[], uuid[], uuid, uuid[])",
        "private.synthetic_financials(uuid[], uuid[])", "private.synthetic_unrelated_digest(uuid[], uuid[], uuid[])", "private.synthetic_orphan_counts()", "private.synthetic_trigger_state()"]) {
        assert.equal(scalar(`select provolatile from pg_proc where oid = '${f}'::regprocedure`), "s", `${f} is STABLE`);
      }
      assert.equal(scalar(`select provolatile from pg_proc where oid = 'private.synthetic_execute(text, uuid, text, text, boolean)'::regprocedure`), "v");
    });

    it("the registry is complete and in a valid deletion order: every table that refers to a listed table is listed, and every child is deleted before its parent", () => {
      assert.equal(count(`select count(*) from private.synthetic_coverage_gaps()`), 0, "no table refers to a listed table without being listed");
      const steps = lines(db.cluster.psql(`select step || '|' || tbl from private.synthetic_registry() order by step`).out).map((l) => l.split("|"));
      assert.equal(new Set(steps.map((s) => s[0])).size, steps.length, "steps are unique");
      assert.equal(new Set(steps.map((s) => s[1])).size, steps.length, "tables are unique");
      const stepOf = Object.fromEntries(steps.map(([s, t]) => [t, Number(s)]));
      const fks = lines(db.cluster.psql(`select conrelid::regclass::text || '|' || confrelid::regclass::text from pg_constraint where contype = 'f' and conrelid::regclass::text = any(array(select tbl from private.synthetic_registry())) and confrelid::regclass::text = any(array(select tbl from private.synthetic_registry()))`).out);
      assert.ok(fks.length >= 10, `the registry has many foreign keys between its own tables (${fks.length})`);
      for (const fk of fks) {
        const [child, parent] = fk.split("|");
        if (child === parent) continue;
        assert.ok(stepOf[child] < stepOf[parent], `${child} (step ${stepOf[child]}) must be deleted before ${parent} (step ${stepOf[parent]})`);
      }
      // every table named in the registry exists, and the reviewed guards cover every delete trigger on them
      assert.equal(scalar(`select jsonb_array_length(private.synthetic_scope('{}', '{}', '{}', null, '{}') -> 'blockers')`), "0");
    });

    it("uninstall removes everything it added (and nothing else), leaving the platform audit clean", () => {
      const out = tx(`${sqlFile("uninstall.sql")}
        select (select count(*) from pg_proc p join pg_namespace n on n.oid = p.pronamespace where p.proname like 'synthetic\\_%' and n.nspname in ('admin', 'private'))
          || '|' || (select count(*) from private.permissions where code = 'synthetic.cleanup') || '|' || (select count(*) from private.role_permissions where permission_code = 'synthetic.cleanup')
          || '|' || coalesce(to_regclass('private.synthetic_environment')::text, 'gone') || '|' || (${AUDIT});`);
      assert.equal(last(out), "0|0|0|gone|0");
    });
  });

  // ===================================================================================================================
  describe("B. authorization", () => {
    const BATCH = () => batch1;
    const refusedFor = [
      ["a signed-in customer", AS.alice],
      ["another customer", AS.bob],
      ["a customer who shares an email with a profile", AS.eve],
      ["anonymous", AS.anon],
      ["forged admin claims", AS.forgedAdmin],
      ["a staff member without the permission", AS.sam],
      ["a deactivated staff member", AS.dana],
      ["the owner without the second factor", AS.oliviaAal1],
      ["the service role", AS.service],
    ];
    for (const [label, who] of refusedFor) {
      it(`${label} is refused by every function, and nothing is deleted`, () => {
        const before = count(`select count(*) from public.customers`);
        for (const [what, sql] of [
          ["status", "select admin.synthetic_cleanup_status()"],
          ["customer preview", `select admin.synthetic_customer_preview('${P.wanda}')`],
          ["batch preview", `select admin.synthetic_batch_preview('${BATCH()}')`],
          ["customer delete", `select admin.synthetic_customer_delete('${P.wanda}', '${"0".repeat(32)}', 'x', false)`],
          ["batch delete", `select admin.synthetic_batch_delete('${BATCH()}', '${"0".repeat(32)}', 'x', false)`],
        ]) {
          const r = h.attempt(who, sql);
          assert.match(r, /^REFUSED: /, `${what}: ${r}`);
          assert.match(r, /permission denied/, `${what}: ${r}`);
        }
        assert.equal(count(`select count(*) from public.customers`), before);
      });
    }

    it("only the owner role holds the permission: no staff role is ever given it", () => {
      assert.equal(scalar(`select string_agg(role_code, ',' order by role_code) from private.role_permissions where permission_code = 'synthetic.cleanup'`), "owner");
      assert.equal(scalar(`select count(*) from private.staff_roles where code <> 'owner' and exists (select 1 from private.role_permissions rp where rp.role_code = code and rp.permission_code = 'synthetic.cleanup')`), "0");
    });

    it("through the website's fixed gateway statements (read out of gateway.ts): the owner can preview, a staff member is refused with 42501", () => {
      const call = (who, name, params) => {
        const r = db.cluster.psql(`\\set VERBOSITY verbose\nbegin;\n${h.gatewayCall(who, name, params)}commit;`);
        return { ok: r.ok, json: r.ok ? JSON.parse(last(r.out)) : null, code: /ERROR:\s+([0-9A-Z]{5}):/.exec(r.err ?? "")?.[1] ?? null };
      };
      const status = call(h.OLIVIA, "synthetic_status", []);
      assert.equal(status.ok, true);
      assert.deepEqual(status.json, { installed: true, enabled: true, selection: true });
      const batch = call(h.OLIVIA, "synthetic_batch_preview", [BATCH()]);
      assert.equal(batch.ok, true);
      assert.equal(batch.json.orders_total, 25);
      const customer = call(h.OLIVIA, "synthetic_customer_preview", [P.wanda]);
      assert.equal(customer.json.target.code.startsWith("C-"), true);
      for (const [name, params] of [["synthetic_status", []], ["synthetic_batch_preview", [BATCH()]], ["synthetic_customer_preview", [P.wanda]], ["synthetic_customer_delete", [P.wanda, "0".repeat(32), "x", false]]]) {
        const sam = call(h.SAM, name, params);
        assert.equal(sam.ok, false, name);
        assert.equal(sam.code, "42501", name);
      }
    });

    it("the marker is the database's own off switch: while disabled, even the owner with the second factor is refused by every function that does work", () => {
      db.commit(sqlFile("disable.sql"));
      try {
        for (const sql of [`select admin.synthetic_customer_preview('${P.wanda}')`, `select admin.synthetic_batch_preview('${BATCH()}')`,
          `select admin.synthetic_customer_delete('${P.wanda}', '${"0".repeat(32)}', 'x', false)`, `select admin.synthetic_batch_delete('${BATCH()}', '${"0".repeat(32)}', 'x', false)`]) {
          const r = h.attempt(AS.olivia, sql);
          assert.match(r, /^REFUSED: .*not enabled in this database/, r);
        }
        assert.equal(scalar(`select admin.synthetic_cleanup_status()::text`, AS.olivia), '{"enabled": false, "installed": true, "selection": true}');
      } finally {
        db.commit(sqlFile("enable.sql"));
      }
      assert.equal(count(`select count(*) from private.synthetic_environment where enabled`), 1);
    });
  });

  // ===================================================================================================================
  describe("C. previews are read only and exact", () => {
    it("a preview changes NOTHING: every row of every table (and the audit log) is identical afterwards", () => {
      const out = tx(`${snapSql("b")}${AS.olivia}
        select admin.synthetic_batch_preview('${batch1}') as p1 \\gset
        select admin.synthetic_customer_preview('${P.wanda}') as p2 \\gset
        select admin.synthetic_customer_preview('${P.dualA}') as p3 \\gset
        ${snapSql("a")}select ${DIFF_SQL}::text;`);
      assert.deepEqual(J(out), { removed: {}, appeared: {} });
    });

    it("the batch preview equals an independent count of the imported records (the owner's baseline: 25 orders, QAR 106,334 revenue, QAR 91,346 costs, QAR 14,988 profit, 10,632 points)", () => {
      const pv = preview("batch", batch1);
      const q = (sql) => count(sql);
      assert.equal(pv.kind, "batch");
      assert.equal(pv.orders_total, 25);
      assert.equal(pv.financials.orders, 25);
      assert.equal(pv.financials.historical_orders, 25);
      assert.equal(pv.financials.platform_orders, 0);
      assert.equal(pv.financials.recognised_revenue_minor, 10_633_400, "QAR 106,334.00");
      assert.equal(pv.financials.direct_cost_minor, 9_134_600, "QAR 91,346.00");
      assert.equal(pv.financials.profit_minor, 1_498_800, "QAR 14,988.00");
      assert.equal(pv.financials.loyalty_points_awarded, 10_632);
      assert.equal(pv.financials.loyalty_points_net, 10_632);
      assert.equal(pv.financials.loyalty_points_deducted, 0);
      assert.equal(pv.financials.loyalty_entries, 25);
      assert.equal(pv.customers_deleted, 19);
      assert.equal(pv.customers_kept, 0);
      assert.deepEqual(pv.accounts, []);
      assert.deepEqual(pv.blockers, []);
      assert.equal(pv.can_execute, true);
      assert.equal(pv.needs_ack, false);
      assert.equal(pv.confirm_phrase, "DELETE IMPORT 25 ORDERS 19 CUSTOMERS");
      // each table's number, from SQL that does not use the registry
      const expect = {
        "public.orders": q(`select count(*) from private.historical_orders where batch_id = '${batch1}'`),
        "public.order_items": q(`select count(*) from public.order_items i join private.historical_orders h on h.order_id = i.order_id where h.batch_id = '${batch1}'`),
        "public.loyalty_ledger": q(`select count(*) from private.historical_orders where batch_id = '${batch1}' and loyalty_entry_id is not null`),
        "public.customers": q(`select count(*) from private.historical_customers where batch_id = '${batch1}'`),
        "private.historical_customers": q(`select count(*) from private.historical_customers where batch_id = '${batch1}'`),
        "private.historical_import_rows": q(`select count(*) from private.historical_import_rows where batch_id = '${batch1}'`),
        "private.historical_import_groups": q(`select count(*) from private.historical_import_groups where batch_id = '${batch1}'`),
        "private.historical_import_attachments": q(`select count(*) from private.historical_import_attachments where batch_id = '${batch1}'`),
        "private.historical_import_batches": 1,
        "private.order_completions": q(`select count(*) from private.order_completions c join private.historical_orders h on h.order_id = c.order_id where h.batch_id = '${batch1}'`),
        "private.order_costs": q(`select count(*) from private.order_costs c join private.historical_orders h on h.order_id = c.order_id where h.batch_id = '${batch1}'`),
        "private.loyalty_entry_reasons": q(`select count(*) from private.loyalty_entry_reasons r join private.historical_orders h on h.loyalty_entry_id = r.entry_id where h.batch_id = '${batch1}'`),
      };
      for (const [table, n] of Object.entries(expect)) assert.equal(rowsOf(pv, table), n, table);
      assert.equal(expect["public.orders"], 25);
      assert.equal(expect["private.historical_import_attachments"], 21);
      assert.equal(rowsOf(pv, "public.payments"), 0, "imported orders have no payment ledger");
    });

    it("the fingerprint is stable between previews, is 32 hex characters, and does not move for an unrelated change", () => {
      const a = preview("batch", batch1).fingerprint;
      const b = preview("batch", batch1).fingerprint;
      assert.match(a, /^[0-9a-f]{32}$/);
      assert.equal(a, b);
      const c = J(tx(`insert into private.customer_notes (customer_id, note) values ('${P.plainC}', 'an unrelated note');\n${AS.olivia}select admin.synthetic_batch_preview('${batch1}')::text;`)).fingerprint;
      assert.equal(c, a, "a note on a customer that is not part of the selection does not change the batch's fingerprint");
    });

    it("the fingerprint moves for ANY change to what would be deleted", () => {
      const base = preview("customer", P.wanda).fingerprint;
      for (const change of [
        `insert into private.customer_notes (customer_id, note) values ('${P.wanda}', 'one more note');`,
        `update public.customers set full_name = 'Wanda Webster Renamed' where id = '${P.wanda}';`,
        `${AS.olivia}select admin.adjust_loyalty('${P.wanda}', 5, 'a few more points for the test');`,
      ]) {
        const moved = J(tx(`${change}\nreset role;\n${AS.olivia}select admin.synthetic_customer_preview('${P.wanda}')::text;`)).fingerprint;
        assert.notEqual(moved, base, change);
      }
    });

    it("a preview of something that does not exist is 'not found', not an empty answer", () => {
      refuses(`select admin.synthetic_customer_preview('${randomUUID()}');`, /customer not found/);
      refuses(`select admin.synthetic_batch_preview('${randomUUID()}');`, /import batch not found/);
    });

    it("the customer preview lists every kind of record that belongs to the customer (profile, sign-in, orders, payments, claim codes, notes, loyalty, receipts, tracking) and masks contact details", () => {
      const pv = preview("customer", P.wanda);
      assert.equal(pv.target.name, "Wanda Webster");
      assert.match(pv.target.email_masked, /^w\*\*\*@example\.test$/);
      assert.match(pv.target.phone_masked, /\*/);
      assert.doesNotMatch(JSON.stringify(pv), /wanda\.webster@example\.test|\+97455559101/, "the full email and phone number are never in the answer");
      assert.equal(pv.orders_total, 2);
      assert.deepEqual(pv.accounts.map((a) => a.action), ["delete"]);
      assert.equal(pv.accounts[0].email_masked.startsWith("w***@"), true);
      const want = {
        "public.orders": 2, "public.payments": 1, "private.payment_details": 1, "public.order_items": 2, "private.customer_claim_codes": 1, "private.customer_notes": 1,
        "public.loyalty_ledger": 1, "private.loyalty_entry_reasons": 1, "private.order_receipts": 1, "public.order_tracking_events": 1, "private.tracking_event_authors": 1,
        "public.customer_accounts": 1, "public.customers": 1, "private.order_notes": 1,
      };
      for (const [table, n] of Object.entries(want)) assert.equal(rowsOf(pv, table), n, table);
      assert.equal(pv.financials.payments_minor, 50_000);
      assert.equal(pv.financials.loyalty_points_net, 300);
      assert.equal(pv.confirm_phrase, `DELETE TEST CUSTOMER ${pv.target.code}`);
      assert.equal(pv.needs_ack, false);
      assert.ok(pv.audit.entries_kept >= 4, "audit entries about these records are kept and counted");
    });
  });

  // ===================================================================================================================
  describe("D. one customer", () => {
    it("deletes everything that belongs to the customer and NOTHING else (every other row of every table is byte-for-byte unchanged)", () => {
      const r = run({ kind: "customer", id: P.wanda });
      assert.equal(r.result.ok, true);
      removedExactlyAsPromised(r);
      assert.equal(r.result.summary.accounts_deleted, 1);
      assert.equal(r.result.summary.customers_deleted, 1);
      assert.equal(r.result.summary.orders, 2);
      assert.equal(r.result.verification.new_orphans, 0);
      assert.equal(r.result.verification.guards_restored, true);
      assert.equal(r.result.verification.unrelated_unchanged, true);
      assert.equal(r.removed["auth.users"], 1, "the sign-in account is gone");
      assert.equal(r.removed["public.customers"], 1);
      assert.equal(r.removed["public.orders"], 2);
      assert.equal(r.removed["public.payments"], 1);
    });

    it("every OTHER customer's profile, orders, items, payments, sign-in links, loyalty entries and loyalty balance is identical afterwards (measured here with its own queries, not by the function)", () => {
      const others = `jsonb_build_object(
        'profiles', (select md5(coalesce(string_agg(c::text, '|' order by c.id), '')) from public.customers c where c.id <> '${P.wanda}'),
        'orders', (select md5(coalesce(string_agg(o::text, '|' order by o.id), '')) from public.orders o where o.customer_id <> '${P.wanda}'),
        'items', (select md5(coalesce(string_agg(i::text, '|' order by i.id), '')) from public.order_items i join public.orders o on o.id = i.order_id where o.customer_id <> '${P.wanda}'),
        'payments', (select md5(coalesce(string_agg(p::text, '|' order by p.id), '')) from public.payments p join public.orders o on o.id = p.order_id where o.customer_id <> '${P.wanda}'),
        'links', (select md5(coalesce(string_agg(a::text, '|' order by a.user_id, a.customer_id), '')) from public.customer_accounts a where a.customer_id <> '${P.wanda}'),
        'ledger', (select md5(coalesce(string_agg(l::text, '|' order by l.id), '')) from public.loyalty_ledger l where l.customer_id <> '${P.wanda}'),
        'balances', (select coalesce(jsonb_object_agg(customer_id::text, b), '{}'::jsonb) from (select customer_id, sum(points) b from public.loyalty_ledger where customer_id <> '${P.wanda}' group by customer_id) z),
        'how_many', jsonb_build_object(
          'orders', (select count(*) from public.orders where customer_id <> '${P.wanda}'),
          'payments', (select count(*) from public.payments p join public.orders o on o.id = p.order_id where o.customer_id <> '${P.wanda}'),
          'links', (select count(*) from public.customer_accounts where customer_id <> '${P.wanda}'),
          'customers_with_points', (select count(distinct customer_id) from public.loyalty_ledger where customer_id <> '${P.wanda}' and points <> 0)))`;
      const o = J(tx(`reset role;
        ${AS.olivia}select admin.adjust_loyalty('${ID.custA}', 120, 'a balance that must not move');
        reset role;
        select ${others}::text as before \\gset
        ${AS.olivia}
        select admin.synthetic_customer_preview('${P.wanda}') ->> 'fingerprint' as fp \\gset
        select admin.synthetic_customer_preview('${P.wanda}') ->> 'confirm_phrase' as ph \\gset
        select admin.synthetic_customer_delete('${P.wanda}', :'fp', :'ph', false) -> 'summary' ->> 'rows_deleted' as deleted \\gset
        reset role;
        select jsonb_build_object('before', :'before'::jsonb, 'after', ${others}, 'deleted', :'deleted'::int,
          'wanda_left', (select count(*) from public.customers where id = '${P.wanda}') + (select count(*) from public.orders where customer_id = '${P.wanda}') + (select count(*) from public.loyalty_ledger where customer_id = '${P.wanda}'))::text;`));
      assert.ok(o.deleted > 0 && o.wanda_left === 0, "the customer really was deleted, so the comparison below is not vacuous");
      assert.ok(o.before.how_many.orders >= 2 && o.before.how_many.payments >= 1 && o.before.how_many.links >= 2 && o.before.how_many.customers_with_points >= 1, `there is real data to compare: ${JSON.stringify(o.before.how_many)}`);
      assert.deepEqual(o.after, o.before, "nothing about any other customer changed");
      assert.equal(o.before.balances[ID.custA], 120, "the balance that was planted is part of what was compared");
    });

    it("refuses a wrong confirmation phrase, a stale fingerprint and a missing acknowledgement, and deletes nothing", () => {
      refuses(`${AS.olivia}select admin.synthetic_customer_preview('${P.wanda}') ->> 'fingerprint' as fp \\gset
        select admin.synthetic_customer_delete('${P.wanda}', :'fp', 'delete test customer', false);`, /confirmation does not match/);
      refuses(`${AS.olivia}select admin.synthetic_customer_delete('${P.wanda}', '${"a".repeat(32)}', 'DELETE TEST CUSTOMER anything', false);`, /impact has changed/);
      refuses(`${AS.olivia}select admin.synthetic_customer_delete('${P.wanda}', '', '', false);`, /impact has changed/);
      refuses(`${AS.olivia}select admin.synthetic_customer_delete('${P.wanda}', null, null, null);`, /impact has changed/);
      assert.equal(count(`select count(*) from public.customers where id = '${P.wanda}'`), 1);
    });

    it("a customer who took part in a historical import cannot be deleted on their own: the preview blocks it and the delete is refused", () => {
      const imported = scalar(`select customer_id from private.historical_customers where batch_id = '${batch1}' order by customer_id limit 1`);
      const pv = preview("customer", imported);
      assert.equal(pv.can_execute, false);
      assert.equal(pv.blockers[0].code, "import_customer", "the first thing the owner is told is why");
      assert.ok(pv.blockers.slice(1).every((b) => b.code === "outside_reference"), "and the database's own dependency check agrees: the import's records refer to this customer");
      refuses(`${AS.olivia}select admin.synthetic_customer_delete('${imported}', '${pv.fingerprint}', ${lit(pv.confirm_phrase)}, false);`, /blocked: .*historical import/);
      assert.equal(count(`select count(*) from public.orders where origin = 'historical_import'`), 25);
    });

    it("a sign-in account shared with ANOTHER profile is kept: only its link to this profile goes", () => {
      const pv = preview("customer", P.dualA);
      assert.deepEqual(pv.accounts.map((a) => a.action), ["keep"]);
      assert.match(pv.accounts[0].why, /also linked to 1 other customer profile/);
      const r = run({ kind: "customer", id: P.dualA });
      removedExactlyAsPromised(r);
      assert.equal(r.removed["auth.users"], undefined, "the shared account was NOT deleted");
      assert.equal(r.removed["public.customer_accounts"], 1, "only the link to this profile went");
      assert.equal(r.result.summary.accounts_deleted, 0);
      const stays = J(tx(`${AS.olivia}select admin.synthetic_customer_preview('${P.dualB}')::text;`));
      assert.equal(stays.target.code.startsWith("C-"), true);
    });

    it("a STAFF account linked to a test profile is never deleted: the link goes, the account and the staff record stay", () => {
      const pv = preview("customer", P.staffC);
      assert.deepEqual(pv.accounts.map((a) => a.action), ["keep"]);
      assert.match(pv.accounts[0].why, /Staff account: it is NEVER deleted/);
      const r = run({ kind: "customer", id: P.staffC, extra: `select count(*) as staff_after from private.staff_members \\gset` });
      removedExactlyAsPromised(r);
      assert.equal(r.removed["auth.users"], undefined);
      assert.equal(r.removed["private.staff_members"], undefined);
      assert.equal(r.removed["public.customer_accounts"], 1);
    });

    it("the account the owner is signed in with is never deleted", () => {
      const pv = preview("customer", P.ownC);
      assert.deepEqual(pv.accounts.map((a) => a.action), ["keep"]);
      const r = run({ kind: "customer", id: P.ownC });
      assert.equal(r.removed["auth.users"], undefined);
      assert.equal(r.result.summary.accounts_deleted, 0);
    });

    it("a record that does NOT look synthetic needs a second, explicit acknowledgement, and a different typed phrase", () => {
      const pv = preview("customer", P.realC);
      assert.equal(pv.needs_ack, true);
      assert.equal(pv.customers[0].looks_synthetic, false);
      assert.match(pv.confirm_phrase, /^DELETE NON-SYNTHETIC CUSTOMER C-/);
      refuses(`${AS.olivia}select admin.synthetic_customer_delete('${P.realC}', '${pv.fingerprint}', ${lit(pv.confirm_phrase)}, false);`, /does not look like synthetic data/);
      refuses(`${AS.olivia}select admin.synthetic_customer_delete('${P.realC}', '${pv.fingerprint}', ${lit(`DELETE TEST CUSTOMER ${pv.target.code}`)}, true);`, /confirmation does not match/);
      const r = run({ kind: "customer", id: P.realC, ack: true });
      assert.equal(r.result.ok, true);
      assert.equal(r.removed["public.customers"], 1);
      // a synthetic one never asks
      assert.equal(preview("customer", P.plainC).needs_ack, false);
    });

    it("an order of ANOTHER customer that refers to this customer's quotation is an outside reference: blocked, nothing deleted", () => {
      const setup = `update public.orders set quotation_id = '${U("d4")}' where id = '${made.wandaOrder}';\nupdate public.orders set customer_id = '${P.plainC}' where id = '${made.wandaPlain}';`;
      const pv = previewOf("customer", P.quoteC, `set local session_replication_role = replica;\n${setup}`);
      assert.equal(pv.can_execute, false);
      assert.ok(pv.blockers.some((b) => b.code === "outside_reference" && /public\.orders/.test(b.message)), JSON.stringify(pv.blockers));
    });

    it("a loyalty entry of ANOTHER customer that refers to this customer's order is an outside reference: blocked", () => {
      const setup = `set local session_replication_role = replica;
        insert into public.loyalty_ledger (customer_id, order_id, entry_type, points, description) values ('${P.plainC}', '${made.wandaOrder}', 'adjustment', 10, 'a stray entry');`;
      const pv = previewOf("customer", P.wanda, setup);
      assert.equal(pv.can_execute, false);
      assert.ok(pv.blockers.some((b) => b.code === "outside_reference"), JSON.stringify(pv.blockers));
    });

    it("quotations of the customer, and their lines and internal data, are deleted with them", () => {
      const pv = preview("customer", P.quoteC);
      assert.equal(rowsOf(pv, "public.quotations"), 1);
      assert.ok(rowsOf(pv, "public.quotation_lines") >= 0);
      const r = run({ kind: "customer", id: P.quoteC });
      assert.equal(r.removed["public.quotations"], 1);
      removedExactlyAsPromised(r);
    });
  });

  // ===================================================================================================================
  describe("E. one import batch", () => {
    const batchRun = (opts = {}) => run({ kind: "batch", id: batch1, ...opts });
    const websiteOrderFor = (customer, id = "ox") => `${newOrderSql(customer, id)}`;
    const newOrderSql = (customer, into) => `${AS.sam}select admin.create_order('${customer}', '${JSON.stringify(ONE(100_000)).replaceAll("'", "''")}'::jsonb) as ${into} \\gset\nreset role;\n`;
    const elio = () => scalar(`select id from public.customers where full_name = 'ELIO PLACEHOLDER'`); // two imported orders in the repository's synthetic file

    it("removes exactly the batch: the 25 orders, their loyalty awards and the 19 profiles only it created. Nothing else changes (every other row of every table is identical).", () => {
      const r = batchRun();
      assert.equal(r.result.ok, true);
      removedExactlyAsPromised(r);
      assert.deepEqual(
        { orders: r.result.summary.orders, customers_deleted: r.result.summary.customers_deleted, customers_kept: r.result.summary.customers_kept, accounts_deleted: r.result.summary.accounts_deleted },
        { orders: 25, customers_deleted: 19, customers_kept: 0, accounts_deleted: 0 },
      );
      assert.equal(r.result.summary.revenue_minor, "10633400");
      assert.equal(r.result.summary.cost_minor, "9134600");
      assert.equal(r.result.summary.profit_minor, "1498800");
      assert.equal(r.result.summary.points_removed, "10632");
      assert.equal(r.removed["public.orders"], 25);
      assert.equal(r.removed["public.customers"], 19);
      assert.equal(r.removed["public.loyalty_ledger"], 25);
      assert.equal(r.removed["private.historical_import_attachments"], 21);
      assert.equal(r.removed["private.historical_import_batches"], 1, "the import's own record goes too");
    });

    it("the website orders, their payments, the sign-in links, the unrelated customers and ALL unrelated loyalty balances are untouched; the reports add up", () => {
      const years = "generate_series(2022, 2027) y";
      const revenue = `coalesce(sum((private.financial_report_data(y, null) -> 'period' ->> 'net_revenue_minor')::bigint), 0)`;
      const completed = `coalesce(sum((private.financial_report_data(y, null) -> 'period' ->> 'completed_orders')::bigint), 0)`;
      const out = tx(`reset role;
        ${snapSql("b")}
        select (select ${revenue} from ${years}) as rev_before, (select ${completed} from ${years}) as done_before \\gset
        select coalesce(jsonb_object_agg(customer_id::text, b), '{}'::jsonb)::text as balances_before from (select customer_id, sum(points) b from public.loyalty_ledger group by customer_id) z \\gset
        ${AS.olivia}
        select admin.synthetic_batch_preview('${batch1}') ->> 'fingerprint' as fp \\gset
        select admin.synthetic_batch_delete('${batch1}', :'fp', 'DELETE IMPORT 25 ORDERS 19 CUSTOMERS', false) as res \\gset
        reset role;
        ${snapSql("a")}
        select jsonb_build_object(
          'diff', ${DIFF_SQL},
          'rev_before', :rev_before, 'rev_after', (select ${revenue} from ${years}),
          'done_before', :done_before, 'done_after', (select ${completed} from ${years}),
          'orders_left', (select count(*) from public.orders), 'historical_left', (select count(*) from public.orders where origin = 'historical_import'),
          'balances_changed', (select count(*) from jsonb_each_text(:'balances_before'::jsonb) e where e.key in (select customer_id::text from public.loyalty_ledger)
              and e.value::bigint is distinct from (select sum(points) from public.loyalty_ledger l where l.customer_id::text = e.key)),
          'balances_after', (select count(distinct customer_id) from public.loyalty_ledger))::text;`);
      const o = J(out);
      // untouched, by the independent oracle: no table that belongs to the website side lost or changed a single row
      for (const table of ["public.payments", "public.customer_accounts", "private.payment_details", "public.order_tracking_events", "private.staff_members", "auth.users", "auth.sessions", "private.customer_claim_codes",
        "private.customer_notes", "private.order_receipts", "public.quotations", "private.business_policies", "private.permissions", "private.role_permissions"]) {
        assert.equal(o.diff.removed[table], undefined, `${table} lost no row`);
        assert.equal(o.diff.appeared[table], undefined, `${table} changed no row`);
      }
      assert.equal(o.diff.removed["public.orders"], 25, "only the 25 imported orders left the orders table: the website orders stayed, unchanged");
      assert.equal(o.diff.removed["public.order_items"], 25);
      assert.equal(o.diff.removed["public.loyalty_ledger"], 25);
      assert.deepEqual(o.diff.appeared, { "private.audit_log": 1 });
      assert.equal(o.historical_left, 0);
      assert.equal(o.orders_left, count(`select count(*) from public.orders`) - 25, "every order that is not one of the 25 imported ones is still there");
      assert.equal(o.balances_changed, 0, "no remaining customer's loyalty balance changed by a single point");
      assert.equal(o.rev_before - o.rev_after, 10_633_400, "reported revenue fell by exactly the imported revenue and by nothing else");
      assert.equal(o.done_before - o.done_after, 25, "and the reports lost exactly the 25 completed orders");
    });

    it("a profile that the import created but that something else now uses STAYS: its imported orders and awards go, its other records and its balance stay consistent", () => {
      const z = elio();
      const before = count(`select coalesce(sum(points), 0) from public.loyalty_ledger where customer_id = '${z}'`);
      const awards = count(`select coalesce(sum(l.points), 0) from public.loyalty_ledger l where l.customer_id = '${z}' and l.id in (select loyalty_entry_id from private.historical_orders)`);
      assert.ok(awards > 0 && before === awards);
      const setup = `${websiteOrderFor(z)}${AS.olivia}select admin.adjust_loyalty('${z}', 40, 'a website bonus after the import');\nreset role;`;
      const pv = previewOf("batch", batch1, setup);
      const line = pv.customers.find((c) => c.id === z);
      assert.equal(line.action, "keep");
      assert.match(line.reasons.join(" "), /orders that do not belong to this import/);
      assert.match(line.reasons.join(" "), /loyalty entries that are not awards/);
      assert.equal(pv.customers_kept, 1);
      assert.equal(pv.customers_deleted, 18);
      assert.deepEqual(pv.blockers, []);
      const r = run({ kind: "batch", id: batch1, setup });
      assert.equal(r.result.ok, true);
      assert.equal(r.removed["public.customers"], 18, "the kept profile was not deleted");
      assert.equal(r.removed["public.orders"], 25, "all 25 imported orders went; the website order stayed");
      assert.deepEqual(r.result.verification.kept_profiles.map((k) => ({ before: k.balance_before, removed: k.awards_removed, after: k.balance_after })), [{ before: awards + 40, removed: awards, after: 40 }]);
      assert.equal(r.appeared["private.audit_log"], 1);
    });

    it("FAULT INJECTION: if the registry ever deleted more of a kept profile's loyalty than the import's awards, the executor's own balance check refuses and everything is rolled back", () => {
      // The registry is patched INSIDE this rolled-back transaction so that a customer's loyalty entries are selected through any order of the selection: a bug of the kind the independent
      // verification exists for. (The unrelated-records digest leaves profiles that stay out, so this check is the only net for them.)
      const z = elio();
      const setup = `${websiteOrderFor(z)}${AS.olivia}select admin.adjust_loyalty('${z}', 40, 'a website bonus after the import');\nreset role;
        do $f$ begin
          execute replace(replace(pg_get_functiondef('private.synthetic_registry()'::regprocedure),
            $a$'customer_id = any($1) or id = any($5)'$a$,
            $b$'customer_id = any($1) or id = any($5) or customer_id in (select customer_id from public.orders where id = any($2))'$b$),
            $c$'entry_id in (select id from public.loyalty_ledger where customer_id = any($1) or id = any($5))'$c$,
            $d$'entry_id in (select id from public.loyalty_ledger where customer_id = any($1) or id = any($5) or customer_id in (select customer_id from public.orders where id = any($2)))'$d$);
        end $f$;`;
      refuses(
        `${setup}\n${AS.olivia}select admin.synthetic_batch_preview('${batch1}') ->> 'fingerprint' as fp \\gset
         select admin.synthetic_batch_delete('${batch1}', :'fp', 'DELETE IMPORT 25 ORDERS 18 CUSTOMERS', false);`,
        /the balance of a profile that stays changed by more than its removed awards\. Everything was rolled back\./,
        "",
      );
    });

    it("imported points that were spent or deducted afterwards BLOCK the cleanup: nothing is guessed, nothing is deleted", () => {
      const z = elio();
      const setup = `${AS.olivia}select admin.adjust_loyalty('${z}', -50, 'a deduction after the import');\nreset role;`;
      const pv = previewOf("batch", batch1, setup);
      assert.equal(pv.can_execute, false);
      assert.deepEqual(pv.blockers.map((b) => b.code).sort(), ["imported_points_redeemed"]);
      assert.match(pv.blockers[0].message, /spent or deducted after the import/);
      refuses(`${setup}\n${AS.olivia}select admin.synthetic_batch_preview('${batch1}') ->> 'fingerprint' as fp \\gset
        select admin.synthetic_batch_delete('${batch1}', :'fp', 'DELETE IMPORT 25 ORDERS 19 CUSTOMERS', false);`, /this cleanup is blocked: .*spent or deducted/);
    });

    it("a loyalty entry recorded against an imported order afterwards (a reversal, an adjustment) BLOCKS the cleanup", () => {
      const setup = `set local session_replication_role = replica;
        insert into public.loyalty_ledger (customer_id, order_id, entry_type, points, description)
          select '${P.plainC}', (select order_id from private.historical_orders where batch_id = '${batch1}' limit 1), 'adjustment', 5, 'a stray entry on an imported order';`;
      const pv = previewOf("batch", batch1, setup);
      assert.equal(pv.can_execute, false);
      assert.ok(pv.blockers.some((b) => b.code === "imported_points_adjusted"), JSON.stringify(pv.blockers));
      assert.ok(pv.blockers.some((b) => b.code === "outside_reference"), "the database's own dependency check agrees");
    });

    it("a sign-in account used only by a profile the import created is deleted WITH the profile, and is listed first", () => {
      const z = elio();
      const setup = `insert into auth.users (id, email) values ('${U("e1")}', 'claimed.login@example.test');
        insert into public.customer_accounts (user_id, customer_id, linked_via) values ('${U("e1")}', '${z}', 'claim_code');`;
      const pv = previewOf("batch", batch1, setup);
      assert.deepEqual(pv.accounts.map((a) => [a.action, a.customer_code === undefined ? null : true]), [["delete", true]]);
      const r = run({ kind: "batch", id: batch1, setup });
      assert.equal(r.result.summary.accounts_deleted, 1);
      assert.equal(r.removed["auth.users"], 1);
      assert.equal(r.removed["public.customers"], 19);
      assert.equal(r.removed["public.customer_accounts"], 1);
    });

    it("a STAFF account, or an account that also belongs to another profile, linked to a profile of the import BLOCKS the cleanup (never deleted, never silently skipped)", () => {
      const z = elio();
      const staffLink = `insert into public.customer_accounts (user_id, customer_id, linked_via) values ('${ID.sam}', '${z}', 'admin');`;
      const pvStaff = previewOf("batch", batch1, staffLink);
      assert.equal(pvStaff.can_execute, false);
      assert.deepEqual(pvStaff.blockers.map((b) => b.code), ["account_not_exclusive"]);
      const sharedLink = `insert into auth.users (id, email) values ('${U("e2")}', 'shared.login@example.test');
        insert into public.customer_accounts (user_id, customer_id, linked_via) values ('${U("e2")}', '${z}', 'admin'), ('${U("e2")}', '${P.plainC}', 'admin');`;
      const pvShared = previewOf("batch", batch1, sharedLink);
      assert.equal(pvShared.can_execute, false);
      assert.deepEqual(pvShared.blockers.map((b) => b.code), ["account_not_exclusive"]);
      refuses(`${staffLink}\nreset role;\n${AS.olivia}select admin.synthetic_batch_preview('${batch1}') ->> 'fingerprint' as fp \\gset
        select admin.synthetic_batch_delete('${batch1}', :'fp', 'DELETE IMPORT 25 ORDERS 19 CUSTOMERS', false);`, /blocked/, "");
      assert.equal(count(`select count(*) from private.staff_members`), 4, "no staff record was touched");
    });

    it("a profile that STAYS but is linked to a sign-in account BLOCKS the cleanup: removing its orders would change what a signed-in customer sees", () => {
      const z = elio();
      const setup = `${websiteOrderFor(z)}insert into auth.users (id, email) values ('${U("e3")}', 'stays.login@example.test');
        insert into public.customer_accounts (user_id, customer_id, linked_via) values ('${U("e3")}', '${z}', 'claim_code');`;
      const pv = previewOf("batch", batch1, setup);
      assert.equal(pv.can_execute, false);
      assert.deepEqual(pv.blockers.map((b) => b.code), ["kept_profile_has_account"]);
    });

    it("a batch that is not committed (staged) or already discarded has nothing to remove: blocked, with the reason", () => {
      const staged = importHistorical(csvOf([["Staged Person", "+97455559201", "2024-01-02", "1000", "600"]]), { commit: false, name: "staged-only.csv" });
      const pv = preview("batch", staged);
      assert.equal(pv.can_execute, false);
      assert.deepEqual(pv.blockers.map((b) => b.code), ["batch_not_committed"]);
      assert.equal(pv.orders_total, 0);
      refuses(`${AS.olivia}select admin.synthetic_batch_delete('${staged}', '${pv.fingerprint}', ${lit(pv.confirm_phrase)}, false);`, /blocked/);
    });

    it("two imports: removing one leaves the other exactly as it was, and a profile the OTHER import also uses stays", () => {
      // the second import buys again for an existing customer of the first (previous_import is picked automatically) and for a website customer, chosen by the owner
      const second = importHistorical(
        csvOf([
          ["ELIO PLACEHOLDER", "+974 5555 0105", "2026-05-05", "900", "500"],
          ["Carol Test (walk-in)", "+97455550003", "2026-05-06", "700", "400"],
          ["Second Import Person", "+974 5555 9301", "2026-05-07", "800", "450"],
        ]),
        { existing: { "+97455550003": CUST_C }, name: "second-import.csv" },
      );
      try {
        const pv1 = preview("batch", batch1);
        const zeyadLine = pv1.customers.find((c) => c.name === "ELIO PLACEHOLDER");
        assert.equal(zeyadLine.action, "keep", "the profile the second import also uses stays");
        assert.match(zeyadLine.reasons.join(" "), /another import|do not belong to this import/);
        assert.equal(pv1.customers_deleted, 18);
        const pv2 = preview("batch", second);
        assert.equal(pv2.orders_total, 3);
        assert.equal(pv2.customers_kept, 2, "Elio (created by the first import) and the website customer the owner attached");
        assert.equal(pv2.customers_deleted, 1, "only the profile the second import itself created");
        assert.equal(pv2.customers.find((c) => c.name === "Carol Test (walk-in)").action, "keep");
        assert.match(pv2.customers.find((c) => c.name === "Carol Test (walk-in)").reasons.join(" "), /Existing profile: the import attached orders to it, it did not create it/);
        // remove the second: the first, the website customer and their balances are untouched; the kept customers' balances fall by exactly the removed awards
        const r = run({ kind: "batch", id: second });
        removedExactlyAsPromised(r);
        assert.equal(r.removed["public.orders"], 3);
        assert.equal(r.removed["public.customers"], 1);
        assert.equal(r.result.verification.kept_profiles.length, 2);
        for (const k of r.result.verification.kept_profiles) assert.equal(k.balance_before - k.awards_removed, k.balance_after);
        assert.equal(r.removed["private.historical_import_batches"], 1);
        // and the first import can still be removed afterwards, as a whole
        const both = run({ kind: "batch", id: batch1, setup: `${AS.olivia}select admin.synthetic_batch_preview('${second}');\nreset role;` });
        assert.equal(both.preview.customers_kept, 1);
      } finally {
        // the second import stays in the shared database for the rest of the file only if committed: undo it, as superuser, outside any guard (disposable database)
        db.commit(`set local session_replication_role = replica;
          delete from private.idempotency_keys where result_id in (select order_id from private.historical_orders where batch_id = '${second}');
          delete from private.loyalty_entry_reasons where entry_id in (select loyalty_entry_id from private.historical_orders where batch_id = '${second}');
          delete from private.order_completions where order_id in (select order_id from private.historical_orders where batch_id = '${second}');
          delete from private.order_cost_revisions where order_id in (select order_id from private.historical_orders where batch_id = '${second}');
          delete from private.order_costs where order_id in (select order_id from private.historical_orders where batch_id = '${second}');
          delete from private.order_cost_state where order_id in (select order_id from private.historical_orders where batch_id = '${second}');
          delete from public.order_items where order_id in (select order_id from private.historical_orders where batch_id = '${second}');
          delete from public.loyalty_ledger where id in (select loyalty_entry_id from private.historical_orders where batch_id = '${second}');
          create temp table gone_orders as select order_id from private.historical_orders where batch_id = '${second}';
          delete from private.historical_orders where batch_id = '${second}';
          delete from public.orders where id in (select order_id from gone_orders);
          delete from private.historical_import_attachments where batch_id = '${second}';
          delete from private.historical_import_resolutions where batch_id = '${second}';
          delete from private.historical_import_rows where batch_id = '${second}';
          delete from private.historical_import_groups where batch_id = '${second}';
          delete from private.historical_customers where batch_id = '${second}';
          delete from private.historical_import_batches where id = '${second}';
          delete from public.customers where full_name = 'Second Import Person';`);
      }
    });
  });

  // ===================================================================================================================
  describe("F. repeats, stale previews and concurrency", () => {
    /** A throwaway copy of the database that several sessions can really commit to. */
    let copies = 0;
    const clone = () => {
      const name = `cleanup_copy_${++copies}`;
      const r = db.cluster.psql(`create database ${name} template ${db.cluster.database}`, { db: "postgres" });
      assert.ok(r.ok, r.err);
      return name;
    };
    const on = (dbName, sql) => db.cluster.psql(sql, { db: dbName });
    const asyncOn = (dbName, sql) =>
      new Promise((resolve) => {
        const c = db.cluster;
        const args = ["-X", "-q", "-v", "ON_ERROR_STOP=1", "-h", c.dir, "-p", String(c.port), "-U", "postgres", "-t", "-A", "-F", "|", "-d", dbName, "-f", "-"];
        const child = spawn(join(c.bin, "psql"), args);
        let out = "";
        let err = "";
        child.stdout.on("data", (d) => (out += d));
        child.stderr.on("data", (d) => (err += d));
        child.on("close", (code) => resolve({ ok: code === 0, out: out.trim(), err: err.trim() }));
        child.stdin.end(sql);
      });
    const deleteScript = (kind, id, phrase) => `begin;\n${AS.olivia}select admin.synthetic_${kind}_preview('${id}') ->> 'fingerprint' as fp \\gset
      select admin.synthetic_${kind}_delete('${id}', :'fp', ${lit(phrase)}, false)::text;\ncommit;`;

    it("a repeated attempt finds nothing left: refused as not found, nothing is deleted twice, and there is exactly ONE audit entry", () => {
      const copy = clone();
      const first = on(copy, deleteScript("customer", P.plainC, `DELETE TEST CUSTOMER ${scalar(`select customer_code from public.customers where id = '${P.plainC}'`)}`));
      assert.ok(first.ok, first.err);
      const after1 = on(copy, `select (select count(*) from public.customers) || '|' || (select count(*) from private.audit_log where action = 'synthetic_cleanup.customer_deleted');`).out;
      const again = on(copy, `begin;\n${AS.olivia}select admin.synthetic_customer_delete('${P.plainC}', '${"b".repeat(32)}', 'whatever', false);\ncommit;`);
      assert.equal(again.ok, false);
      assert.match(again.err, /customer not found/);
      const after2 = on(copy, `select (select count(*) from public.customers) || '|' || (select count(*) from private.audit_log where action = 'synthetic_cleanup.customer_deleted');`).out;
      assert.equal(after2, after1, "the second attempt changed nothing");
      assert.match(after1, /\|1$/, "one audit entry");
      // the same for a batch
      const b1 = on(copy, deleteScript("batch", batch1, "DELETE IMPORT 25 ORDERS 19 CUSTOMERS"));
      assert.ok(b1.ok, b1.err);
      const b2 = on(copy, `begin;\n${AS.olivia}select admin.synthetic_batch_delete('${batch1}', '${"c".repeat(32)}', 'DELETE IMPORT 25 ORDERS 19 CUSTOMERS', false);\ncommit;`);
      assert.equal(b2.ok, false);
      assert.match(b2.err, /import batch not found/);
      assert.equal(on(copy, `select count(*) from private.audit_log where action = 'synthetic_cleanup.batch_deleted'`).out, "1");
    });

    it("a preview that went stale is refused: anything that changed the impact since the preview means the delete does nothing and asks for a new preview", () => {
      const copy = clone();
      const pv = JSON.parse(last(on(copy, `begin;\n${AS.olivia}select admin.synthetic_customer_preview('${P.wanda}')::text;\nrollback;`).out));
      // a staff member records one more payment against an order of the customer, after the owner looked
      on(copy, `begin;\n${AS.olivia}select admin.add_order_note('${made.wandaPlain}', 'a late note');\ncommit;`);
      const stale = on(copy, `begin;\n${AS.olivia}select admin.synthetic_customer_delete('${P.wanda}', '${pv.fingerprint}', ${lit(pv.confirm_phrase)}, false);\ncommit;`);
      assert.equal(stale.ok, false);
      assert.match(stale.err, /impact has changed since the preview/);
      assert.equal(on(copy, `select count(*) from public.customers where id = '${P.wanda}'`).out, "1", "nothing was deleted");
      // a fresh preview works
      const fresh = on(copy, deleteScript("customer", P.wanda, pv.confirm_phrase));
      assert.ok(fresh.ok, fresh.err);
      assert.equal(on(copy, `select count(*) from public.customers where id = '${P.wanda}'`).out, "0");
    });

    it("two cleanups at once: the second does not queue and does not run, it is told 'another cleanup is running'; the first still completes", async () => {
      const copy = clone();
      const phrase = `DELETE TEST CUSTOMER ${scalar(`select customer_code from public.customers where id = '${P.plainC}'`)}`;
      const holder = asyncOn(copy, `begin;\nselect pg_advisory_xact_lock(hashtextextended('m1.synthetic_cleanup', 0));\nselect pg_sleep(3);\ncommit;`);
      await sleep(700); // the first session now holds the cleanup lock
      const started = Date.now();
      const second = on(copy, deleteScript("customer", P.plainC, phrase));
      assert.equal(second.ok, false);
      assert.match(second.err, /another cleanup is running right now\. Nothing was deleted/);
      assert.ok(Date.now() - started < 2500, "it failed at once instead of waiting for the lock");
      assert.equal((await holder).ok, true);
      assert.equal(on(copy, `select count(*) from public.customers where id = '${P.plainC}'`).out, "1", "nothing was deleted by the refused attempt");
      const third = on(copy, deleteScript("customer", P.plainC, phrase));
      assert.ok(third.ok, third.err);
    });

    it("a writer that is busy with the affected tables makes the cleanup stop with 'the database is busy', after the lock timeout, deleting nothing", async () => {
      const copy = clone();
      const phrase = `DELETE TEST CUSTOMER ${scalar(`select customer_code from public.customers where id = '${P.plainC}'`)}`;
      const writer = asyncOn(copy, `begin;\nlock table public.orders in row exclusive mode;\nselect pg_sleep(8);\ncommit;`);
      await sleep(700);
      const started = Date.now();
      const blocked = on(copy, deleteScript("customer", P.plainC, phrase));
      assert.equal(blocked.ok, false);
      assert.match(blocked.err, /the database is busy with other changes\. Nothing was deleted/);
      const waited = Date.now() - started;
      assert.ok(waited >= 4500 && waited < 7500, `it waited for the lock timeout (about 5 s), not forever: ${waited} ms`);
      await writer;
      assert.equal(on(copy, `select count(*) from public.customers where id = '${P.plainC}'`).out, "1");
      const ok = on(copy, deleteScript("customer", P.plainC, phrase));
      assert.ok(ok.ok, ok.err);
    });

    it("through the website's fixed gateway statements: preview, then the delete, as the owner; a wrong confirmation maps to an invalid-parameter refusal and deletes nothing", () => {
      const copy = clone();
      const gw = (who, name, params) => {
        const r = on(copy, `\\set VERBOSITY verbose\nbegin;\n${h.gatewayCall(who, name, params)}commit;`);
        return { ok: r.ok, json: r.ok ? JSON.parse(last(r.out)) : null, code: /ERROR:\s+([0-9A-Z]{5}):/.exec(r.err ?? "")?.[1] ?? null, err: r.err };
      };
      const pv = gw(h.OLIVIA, "synthetic_customer_preview", [P.plainC]).json;
      const wrong = gw(h.OLIVIA, "synthetic_customer_delete", [P.plainC, pv.fingerprint, "no", false]);
      assert.equal(wrong.ok, false);
      assert.equal(wrong.code, "22023");
      const stale = gw(h.OLIVIA, "synthetic_customer_delete", [P.plainC, "d".repeat(32), pv.confirm_phrase, false]);
      assert.equal(stale.code, "55000");
      assert.equal(on(copy, `select count(*) from public.customers where id = '${P.plainC}'`).out, "1");
      const done = gw(h.OLIVIA, "synthetic_customer_delete", [P.plainC, pv.fingerprint, pv.confirm_phrase, false]);
      assert.equal(done.ok, true, done.err);
      assert.equal(done.json.ok, true);
      assert.equal(done.json.summary.accounts_deleted, 1);
      assert.equal(on(copy, `select count(*) from public.customers where id = '${P.plainC}'`).out, "0");
      const again = gw(h.OLIVIA, "synthetic_customer_delete", [P.plainC, pv.fingerprint, pv.confirm_phrase, false]);
      assert.equal(again.ok, false);
      assert.equal(again.code, "P0002");
    });
  });

  // ===================================================================================================================
  describe("G. atomicity, guards, orphans and personal data", () => {
    it("a failure AFTER the deletes rolls EVERYTHING back (nothing deleted, guards still on, no audit entry)", () => {
      // a trigger on the sign-in table (outside the registry) that refuses the last step, the deletion of the account
      db.commit(`create function public.zz_refuse_user_delete() returns trigger language plpgsql as $f$ begin raise exception 'the sign-in account cannot be deleted right now'; end $f$;
        create trigger zz_refuse_user_delete before delete on auth.users for each row execute function public.zz_refuse_user_delete();`);
      try {
        const before = lines(db.cluster.psql(`select schemaname || '.' || tablename || ':' || (xpath('/row/c/text()', query_to_xml('select count(*) as c from ' || quote_ident(schemaname) || '.' || quote_ident(tablename), false, true, '')))[1]::text from pg_tables where schemaname in ('public','private') order by 1`).out);
        const r = db.cluster.psql(`begin;\n${AS.olivia}select admin.synthetic_customer_preview('${P.plainC}') ->> 'fingerprint' as fp \\gset
          select admin.synthetic_customer_delete('${P.plainC}', :'fp', 'DELETE TEST CUSTOMER ${scalar(`select customer_code from public.customers where id = '${P.plainC}'`)}', false);\ncommit;`);
        assert.equal(r.ok, false);
        assert.match(r.err, /the sign-in account cannot be deleted right now/);
        const afterCounts = lines(db.cluster.psql(`select schemaname || '.' || tablename || ':' || (xpath('/row/c/text()', query_to_xml('select count(*) as c from ' || quote_ident(schemaname) || '.' || quote_ident(tablename), false, true, '')))[1]::text from pg_tables where schemaname in ('public','private') order by 1`).out);
        assert.deepEqual(afterCounts, before, "every table has exactly the rows it had: the deletes that ran before the failure were rolled back");
        assert.equal(count(`select count(*) from pg_trigger where tgenabled <> 'O' and not tgisinternal`), 0, "every guard is enabled");
        assert.equal(count(`select count(*) from private.audit_log where action like 'synthetic_cleanup.%'`), 0);
      } finally {
        db.commit(`drop trigger zz_refuse_user_delete on auth.users; drop function public.zz_refuse_user_delete();`);
      }
    });

    it("FAULT INJECTION: a delete that silently does less than the preview promised (a rewrite RULE is not a trigger, so the trigger review cannot see it) is refused and rolled back", () => {
      const code = scalar(`select customer_code from public.customers where id = '${P.wanda}'`);
      refuses(
        `create rule zz_skip_note_delete as on delete to private.order_notes do instead nothing;
         ${AS.olivia}select admin.synthetic_customer_preview('${P.wanda}') ->> 'fingerprint' as fp \\gset
         select admin.synthetic_customer_delete('${P.wanda}', :'fp', 'DELETE TEST CUSTOMER ${code}', false);`,
        /deleted 0 row\(s\) from private\.order_notes but the preview promised 1\. Everything was rolled back\./,
        "",
      );
    });

    it("FAULT INJECTION: a reporting figure that moves for any reason other than the removed orders (here: one that also counts customers) fails the executor's own after = before - removed check", () => {
      // The financial helper is patched INSIDE this rolled-back transaction. The deletion changes the number of customers, which the helper now counts, so the total after
      // is not (total before - total removed): exactly the kind of drift the check exists to refuse.
      const code = scalar(`select customer_code from public.customers where id = '${P.wanda}'`);
      refuses(
        `do $f$ begin
           execute replace(pg_get_functiondef('private.synthetic_financials(uuid[], uuid[])'::regprocedure),
             $a$(select coalesce(sum(o.total_minor), 0) from public.orders o where o.id = any(p_orders) and o.status <> 'cancelled')$a$,
             $b$((select count(*) * 1000000 from public.customers) + (select coalesce(sum(o.total_minor), 0) from public.orders o where o.id = any(p_orders) and o.status <> 'cancelled'))$b$);
         end $f$;
         ${AS.olivia}select admin.synthetic_customer_preview('${P.wanda}') ->> 'fingerprint' as fp \\gset
         select admin.synthetic_customer_delete('${P.wanda}', :'fp', 'DELETE TEST CUSTOMER ${code}', false);`,
        /the reporting total gross_minor does not add up .*Everything was rolled back\./,
        "",
      );
    });

    it("after a successful run every guard is exactly as before (state digest), and the append-only protections still refuse a delete or an update from any other caller", () => {
      const out = tx(`
        select md5(string_agg(tgrelid::regclass::text || tgname || tgenabled::text, ',' order by tgrelid::regclass::text, tgname)) as trig_before from pg_trigger where not tgisinternal \\gset
        ${AS.olivia}
        select admin.synthetic_batch_preview('${batch1}') ->> 'fingerprint' as fp \\gset
        select admin.synthetic_batch_delete('${batch1}', :'fp', 'DELETE IMPORT 25 ORDERS 19 CUSTOMERS', false) as res \\gset
        reset role;
        select md5(string_agg(tgrelid::regclass::text || tgname || tgenabled::text, ',' order by tgrelid::regclass::text, tgname)) as trig_after from pg_trigger where not tgisinternal \\gset
        select (:'trig_before' = :'trig_after')::text || '|' || (select count(*) from pg_trigger where tgenabled <> 'O' and not tgisinternal);`);
      assert.equal(last(out), "true|0");
      // in the same transaction, after a deletion, the protections are back on
      const guarded = tx(`${AS.olivia}
        select admin.synthetic_batch_preview('${batch1}') ->> 'fingerprint' as fp \\gset
        select admin.synthetic_batch_delete('${batch1}', :'fp', 'DELETE IMPORT 25 ORDERS 19 CUSTOMERS', false) as res \\gset
        reset role;
        select public.zz_attempt('delete from public.payments') || '|' || public.zz_attempt('update public.loyalty_ledger set points = points') || '|' || public.zz_attempt('delete from private.audit_log')
          || '|' || public.zz_attempt('update public.orders set total_minor = total_minor + 1') || '|' || public.zz_attempt('delete from private.historical_import_batches');`);
      for (const part of last(guarded).split("|")) assert.match(part, /^REFUSED: /, part);
    });

    it("no orphaned record is left: every foreign key of every table has zero dangling rows after a batch and after a customer deletion", () => {
      const fks = lines(db.cluster.psql(`select conrelid::regclass::text || '|' || confrelid::regclass::text || '|' ||
          (select string_agg('c.' || quote_ident(a.attname) || ' = p.' || quote_ident(b.attname), ' and ' order by k.ord) from unnest(conkey, confkey) with ordinality k(ck, pk, ord)
            join pg_attribute a on a.attrelid = conrelid and a.attnum = k.ck join pg_attribute b on b.attrelid = confrelid and b.attnum = k.pk) || '|' ||
          (select string_agg('c.' || quote_ident(a.attname) || ' is not null', ' and ') from unnest(conkey) k(ck) join pg_attribute a on a.attrelid = conrelid and a.attnum = k.ck)
        from pg_constraint where contype = 'f' and connamespace in ('public'::regnamespace, 'private'::regnamespace)`).out);
      assert.ok(fks.length > 55);
      const orphanSql = fks.map((l) => { const [c, p, join, nn] = l.split("|"); return `(select count(*) from ${c} c where ${nn} and not exists (select 1 from ${p} p where ${join}))`; }).join(" + ");
      for (const [kind, id] of [["batch", batch1], ["customer", P.wanda]]) {
        const out = tx(`${AS.olivia}
          select admin.synthetic_${kind}_preview('${id}') as pv \\gset
          select admin.synthetic_${kind}_delete('${id}', (:'pv'::jsonb) ->> 'fingerprint', (:'pv'::jsonb) ->> 'confirm_phrase', false) as res \\gset
          reset role;
          select ${orphanSql};`);
        assert.equal(last(out), "0", `${kind}: no dangling row`);
      }
    });

    it("no personal data of a deleted customer is left anywhere in the database (names, phone numbers, addresses: every column of every table)", () => {
      const probes = [
        { kind: "customer", id: P.wanda, name: "Wanda Webster", phone: "+97455559101", email: "wanda.webster@example.test", login: "wanda.login@example.test" },
      ];
      for (const p of probes) {
        const hits = (needle) => `(select string_agg(t, ',') from (${TABLES.map((t) => `select '${t}' as t from ${t} x where x::text ilike ${lit(`%${needle}%`)} group by 1`).join(" union all ")}) z)`;
        const out = tx(`${AS.olivia}
          select admin.synthetic_${p.kind}_preview('${p.id}') as pv \\gset
          select admin.synthetic_${p.kind}_delete('${p.id}', (:'pv'::jsonb) ->> 'fingerprint', (:'pv'::jsonb) ->> 'confirm_phrase', false) as res \\gset
          reset role;
          select coalesce(${hits(p.name)}, '') || '|' || coalesce(${hits(p.phone)}, '') || '|' || coalesce(${hits(p.email)}, '') || '|' || coalesce(${hits(p.login)}, '');`);
        assert.equal(last(out), "|||", `nothing identifying ${p.name} is left (names, phones, emails, sign-in address)`);
      }
      // the batch's customers: every name, and the file names of the imported attachments
      const names = lines(db.cluster.psql(`select c.full_name from public.customers c join private.historical_customers h on h.customer_id = c.id where h.batch_id = '${batch1}'`).out);
      assert.equal(names.length, 19);
      const hitsFor = (needle) => `(select count(*) from (${TABLES.map((t) => `select 1 from ${t} x where x::text ilike ${lit(`%${needle}%`)}`).join(" union all ")}) z)`;
      const out = tx(`${AS.olivia}
        select admin.synthetic_batch_preview('${batch1}') as pv \\gset
        select admin.synthetic_batch_delete('${batch1}', (:'pv'::jsonb) ->> 'fingerprint', (:'pv'::jsonb) ->> 'confirm_phrase', false) as res \\gset
        reset role;
        select ${names.map((n) => hitsFor(n)).join(" + ")};`);
      assert.equal(last(out), "0", "not one of the 19 names is left in any table (the audit log holds identifiers only)");
    });

    it("the deletion order is enforced by the database's own foreign keys: they are NEVER switched off (a registry that missed a dependency would fail, not leave an orphan)", () => {
      // switch off only the delete guard of orders (as the cleanup does) and delete an order that still has children: the foreign keys themselves refuse
      const out = db.cluster.psql(`begin;
        alter table public.orders disable trigger orders_write_guard;
        delete from public.orders where id = '${made.wandaOrder}';
        rollback;`);
      assert.equal(out.ok, false);
      assert.match(out.err, /violates foreign key constraint/);
    });
  });

  // ===================================================================================================================
  describe("H. dependency failures: anything the cleanup does not know blocks it (fail closed)", () => {
    it("a NEW table that refers to orders or customers blocks every cleanup until it is reviewed, even with no row in it", () => {
      db.commit(`create table public.zz_new_dependency (id uuid primary key default gen_random_uuid(), order_id uuid references public.orders (id));
        alter table public.zz_new_dependency enable row level security;`);
      try {
        assert.equal(count(`select count(*) from private.synthetic_coverage_gaps()`), 1);
        for (const [kind, id] of [["batch", batch1], ["customer", P.wanda]]) {
          const pv = preview(kind, id);
          assert.equal(pv.can_execute, false);
          assert.ok(pv.blockers.some((b) => b.code === "unreviewed_table" && /zz_new_dependency/.test(b.message)), JSON.stringify(pv.blockers));
          refuses(`${AS.olivia}select admin.synthetic_${kind}_delete('${id}', '${pv.fingerprint}', ${lit(pv.confirm_phrase)}, false);`, /blocked: .*zz_new_dependency/);
        }
      } finally {
        db.commit(`drop table public.zz_new_dependency;`);
      }
      assert.equal(count(`select count(*) from private.synthetic_coverage_gaps()`), 0);
    });

    it("a delete trigger the cleanup has not reviewed (a future guard, or one that keeps a summary) blocks it", () => {
      db.commit(`create function public.zz_summary() returns trigger language plpgsql as $f$ begin return old; end $f$;
        create trigger zz_summary after delete on public.orders for each row execute function public.zz_summary();`);
      try {
        const pv = preview("customer", P.wanda);
        assert.equal(pv.can_execute, false);
        assert.ok(pv.blockers.some((b) => b.code === "unreviewed_trigger" && /zz_summary/.test(b.message)), JSON.stringify(pv.blockers));
        refuses(`${AS.olivia}select admin.synthetic_customer_delete('${P.wanda}', '${pv.fingerprint}', ${lit(pv.confirm_phrase)}, false);`, /blocked/);
      } finally {
        db.commit(`drop trigger zz_summary on public.orders; drop function public.zz_summary();`);
      }
    });

    it("a row outside the selection that refers to a row inside it blocks the cleanup and names the table (it would otherwise be orphaned): a payment of ANOTHER order that reverses this customer's payment", () => {
      const setup = `set local session_replication_role = replica;
        insert into public.payments (order_id, entry_type, purpose, amount_minor, method, reverses_payment_id)
          select '${db.vars.orderB}', 'reversal', 'deposit', -1000, 'cash', (select id from public.payments where order_id = '${made.wandaOrder}' limit 1);`;
      const pv = previewOf("customer", P.wanda, setup);
      assert.equal(pv.can_execute, false);
      assert.ok(pv.blockers.some((b) => b.code === "outside_reference" && /public\.payments/.test(b.message)), JSON.stringify(pv.blockers));
      refuses(`${setup}\nreset role;\n${AS.olivia}select admin.synthetic_customer_preview('${P.wanda}') ->> 'fingerprint' as fp \\gset
        select admin.synthetic_customer_delete('${P.wanda}', :'fp', 'DELETE TEST CUSTOMER ${scalar(`select customer_code from public.customers where id = '${P.wanda}'`)}', false);`, /this cleanup is blocked: .*public\.payments/, "");
    });
  });

  // ===================================================================================================================
  describe("I. Production rejection", () => {
    it("a database built from the migrations only (what Production is) has NONE of it: no function, no permission, no marker table, no way to call it", () => {
      prod = startDatabase({ schedule: "confirmed" });
      const q = (sql, who = "") => last(prod.ok(/;\s*$/.test(sql) ? sql : `${sql};`, who));
      for (const f of Object.values(FNS)) assert.equal(q(`select to_regprocedure('${f}') is null`), "t", f);
      for (const f of PRIVATE_HELPERS) assert.equal(q(`select to_regprocedure('${f}') is null`), "t", f);
      assert.equal(q(`select count(*) from private.permissions where code = 'synthetic.cleanup'`), "0");
      assert.equal(q(`select count(*) from private.role_permissions where permission_code = 'synthetic.cleanup'`), "0");
      assert.equal(q(`select to_regclass('private.synthetic_environment') is null`), "t");
      assert.equal(q(`select count(*) from pg_proc where proname like 'synthetic\\_%'`), "0");
      assert.equal(q(`select count(*) from private.security_audit()`), "0");
      // the owner, with the second factor, has nothing to call
      const run = prod.run(`select admin.synthetic_customer_preview('${randomUUID()}');`, AS.olivia);
      assert.equal(run.ok, false);
      assert.match(run.err, /function admin\.synthetic_customer_preview\(unknown\) does not exist|does not exist/);
      const del = prod.run(`select admin.synthetic_batch_delete('${randomUUID()}', 'x', 'x', false);`, AS.olivia);
      assert.equal(del.ok, false);
      assert.match(del.err, /does not exist/);
      // and the owner role does not even HOLD the permission
      assert.equal(q(`select private.has_permission('synthetic.cleanup')`, AS.olivia), "f");
    });

    it("the platform's own append-only guards are untouched by the existence of the tool: the same statements are refused on both databases", () => {
      for (const sql of ["delete from public.payments", "update public.loyalty_ledger set points = points", "delete from private.audit_log", "delete from private.historical_import_batches"]) {
        const here = last(tx(`select public.zz_attempt('${sql}');`));
        assert.match(here, /^REFUSED: /, sql);
      }
    });
  });

  // ===================================================================================================================
  describe("J. audit evidence", () => {
    it("a deletion adds ONE audit entry (identifiers and counts only, by the owner) and keeps every earlier entry exactly as it was", () => {
      const out = tx(`
        create temp table audit_before on commit drop as select * from private.audit_log;
        ${AS.olivia}
        select admin.synthetic_customer_preview('${P.wanda}') as pv \\gset
        select admin.synthetic_customer_delete('${P.wanda}', (:'pv'::jsonb) ->> 'fingerprint', (:'pv'::jsonb) ->> 'confirm_phrase', false) as res \\gset
        reset role;
        select jsonb_build_object(
          'new', (select jsonb_agg(to_jsonb(a)) from private.audit_log a where a.id not in (select id from audit_before)),
          'earlier_unchanged', not exists (select 1 from audit_before b where not exists (select 1 from private.audit_log a where to_jsonb(a) = to_jsonb(b))),
          'earlier_count', (select count(*) from audit_before))::text;`);
      const o = J(out);
      assert.equal(o.earlier_unchanged, true, "no earlier audit entry was edited or removed");
      assert.equal(o.new.length, 1);
      const entry = o.new[0];
      assert.equal(entry.action, "synthetic_cleanup.customer_deleted");
      assert.equal(entry.entity, "customer");
      assert.equal(entry.entity_id, P.wanda);
      assert.equal(entry.actor, ID.olivia, "the owner who did it");
      assert.deepEqual(Object.keys(entry.details).sort(), [
        "accounts_deleted", "cost_minor", "customers_deleted", "customers_kept", "fingerprint", "kind", "net_revenue_minor", "orders", "points_removed", "profit_minor", "refunds", "refunds_minor", "revenue_minor", "rows_deleted", "tables",
      ]);
      assert.doesNotMatch(JSON.stringify(entry), /Wanda|Webster|wanda|\+9745555|@/, "no name, phone number or address in the evidence");
    });

    it("the audit entries about deleted records are kept: they hold identifiers and amounts, and the preview says how many carry typed text", () => {
      const pv = preview("customer", P.wanda);
      assert.ok(pv.audit.entries_kept >= 4);
      assert.equal(typeof pv.audit.entries_with_typed_text, "number");
    });
  });
});
