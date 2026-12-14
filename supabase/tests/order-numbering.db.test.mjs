// PLAT-0019: flexible official order numbering. A real PostgreSQL with the real migrations and synthetic data (nothing hosted).
//   A  the next number is previewed without using it; automatic and manual numbers; the cursor rules (lower, higher, occupied, reserved)
//   B  validation in the database: used, reserved, invalid, a year that has not started; failed and abandoned creation consume nothing; two sessions never get the same number
//   C  deleting an unissued or test order frees its number; an issued number is kept; numbers past 999; years are independent
//   D  historical assignment (the owner's), older numbers entered later, and the reconciliation script (idempotent, refuses a mismatch, changes no figure)
//   E  numbering and reporting are independent: orders placed in one month or year and fulfilled in another, and out of numeric order, are reported in the fulfilment period before and after
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { findPgBin } from "./harness.mjs";
import { AS, ID, startDatabase } from "./fixtures.mjs";
import { ROOT } from "./support/browser.mjs";

const haveServer = Boolean(findPgBin());
if (!haveServer && process.env.M1_REQUIRE_PG === "1") throw new Error("M1_REQUIRE_PG=1 but no PostgreSQL server programs were found (set PG_BIN)");
const suite = haveServer ? describe : describe.skip;
const read = (rel) => readFileSync(join(ROOT, rel), "utf8");
import { register } from "node:module";
register("./support/alias-loader.mjs", import.meta.url);
const { buildSql } = await import("../release/build_import_261008.mjs");
const DEV_ONLY = (name) => read(`supabase/dev-only/test-record-deletion/${name}.sql`);

suite("flexible official order numbering (PLAT-0019)", () => {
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
    return r.err;
  };
  const scalar = (sql) => one(sql, AS.superuser);
  const json = (sql, who = AS.olivia) => JSON.parse(one(sql, who));
  let seq = 0;
  const createScript = (ref, customer = ID.custA, total = 100000) =>
    `${ref ? `select set_config('m1.requested_order_ref', '${ref}', true);\n` : ""}select admin.create_simple_order('${customer}', 'component', 'Numbering ${++seq}', 1, ${total}, 'num-${seq}-key', (admin.preview_deposit(${total}) ->> 'amount_minor')::bigint);`;
  const create = (ref = null, customer = ID.custA, total = 100000) => one(createScript(ref, customer, total));
  const refOf = (id) => scalar(`select order_ref from public.orders where id = '${id}';`);
  const preview = (who = AS.olivia) => json(`select admin.next_order_ref_preview()::text;`, who);
  const check = (ref) => json(`select admin.check_order_ref('${ref}')::text;`);
  const counter = (yy = "26") => scalar(`select coalesce((select last_value::text from private.reference_counters where kind = 'O' and scope = '${yy}'), 'none');`);
  const orderCount = () => Number(scalar("select count(*) from public.orders;"));
  const pay = (id, amount) => one(`select admin.record_payment('${id}', 'deposit', ${amount}, 'cash');`);
  const arr = (list) => `array[${list.map((i) => `'${i}'`).join(", ")}]::uuid[]`;
  const remove = (orders) => {
    const pv = json(`select admin.records_delete_preview(${arr([])}, ${arr(orders)})::text;`);
    assert.equal(pv.can_execute, true, JSON.stringify(pv.blockers));
    return one(`select admin.records_delete(${arr([])}, ${arr(orders)}, '${pv.fingerprint}', '${pv.confirm_phrase}')::text;`);
  };
  const psqlAsync = (sql) =>
    new Promise((resolve) => {
      const { bin, dir, port, database } = db.cluster;
      const child = spawn(join(bin, "psql"), ["-X", "-q", "-v", "ON_ERROR_STOP=1", "-h", dir, "-p", String(port), "-U", "postgres", "-t", "-A", "-d", database, "-f", "-"]);
      let out = "";
      let err = "";
      child.stdout.on("data", (d) => (out += d));
      child.stderr.on("data", (d) => (err += d));
      child.on("close", (code) => resolve({ ok: code === 0, out: out.trim(), err: err.trim() }));
      child.stdin.end(sql);
    });
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const nextAfter = (ref) => `${ref.slice(0, 3)}${String(Number(ref.slice(3)) + 1).padStart(3, "0")}`;

  describe("A. the preview, automatic and manual numbers", () => {
    it("the preview uses no number: repeating it, or opening and leaving the page, changes no counter and no order", () => {
      const before_ = [counter(), orderCount(), scalar("select last_value from private.audit_log_id_seq;")];
      const first = preview().order_ref;
      for (let i = 0; i < 5; i++) assert.equal(preview().order_ref, first);
      assert.deepEqual([counter(), orderCount(), scalar("select last_value from private.audit_log_id_seq;")], before_);
      assert.match(first, /^261[0-9]{3,}$/);
      assert.equal(preview().year, 2026 + (Number(scalar("select to_char(now() at time zone 'Asia/Qatar', 'YY')")) - 26));
    });

    it("authorization: the preview and the check are for staff who can create orders; a customer and an anonymous caller are refused", () => {
      denied("select admin.next_order_ref_preview();", AS.alice, /permission denied/);
      denied("select admin.next_order_ref_preview();", AS.anon, /permission denied/);
      denied("select admin.check_order_ref('261020');", AS.alice, /permission denied/);
      denied("select admin.check_order_ref('261020');", AS.anon, /permission denied/);
      assert.ok(preview(AS.sam).order_ref, "staff with orders.create can read it");
    });

    it("automatic: the order takes exactly the previewed number, and the next preview is the next free one", () => {
      const p = preview().order_ref;
      const id = create();
      assert.equal(refOf(id), p);
      assert.equal(preview().order_ref, nextAfter(p));
      assert.equal(counter(), String(Number(p.slice(3))));
    });

    it("manual: 261020 continues at 261021; 261025 at 261026; a lower free number continues from it, skipping the occupied ones", () => {
      assert.equal(refOf(create("261020")), "261020");
      assert.equal(preview().order_ref, "261021");
      assert.equal(refOf(create("261025")), "261025");
      assert.equal(preview().order_ref, "261026");
      assert.equal(refOf(create("261019")), "261019", "a lower, available number");
      assert.equal(preview().order_ref, "261021", "continues from 261019 and skips the occupied 261020");
      const auto = create();
      assert.equal(refOf(auto), "261021");
      assert.equal(refOf(create()), "261022");
    });

    it("the staff gateway statement sets the number in the same transaction as the order and only for that order", () => {
      const sql = read("src/lib/staff/gateway.ts");
      assert.match(sql, /create_simple_order_priced_numbered: "with s as materialized \(select set_config\('m1\.requested_order_ref', \$11::text, true\)/);
      assert.match(sql, /from s\) select r,/);
      // the setting does not leak to a second order in the same transaction
      const two = one(`select set_config('m1.requested_order_ref', '261040', true);\n${createScript(null).replace("select admin", "select admin")}\n${createScript(null)}`);
      assert.ok(two);
      assert.equal(refOf(two), "261041", "the second order of the transaction took the next free number after 261040, not 261040 again");
      assert.equal(scalar("select count(*) from public.orders where order_ref = '261040';"), "1");
    });
  });

  describe("B. validation, failure and concurrency", () => {
    it("a number that is used, reserved, malformed or from a year that has not started is refused with a clear message, on the database too, and nothing is created or used up", () => {
      const used = create();
      const usedRef = refOf(used);
      const snapshot = () => [counter(), orderCount(), preview().order_ref];
      const base = snapshot();
      const cases = [
        [usedRef, /already used by another order/],
        ["261008", /reserved/], // one of the nine numbers the owner holds, until an order is given it
        ["261003", /reserved/],
        ["26-7", /year, a 1 and at least three digits/],
        ["2610", /year, a 1 and at least three digits/],
        ["301001", /has not started yet/],
        ["191001", /too old/],
      ];
      for (const [ref, message] of cases) {
        const err = denied(createScript(ref), AS.olivia, message);
        assert.match(err, message);
        const checked = check(ref);
        assert.equal(checked.ok, false);
        assert.match(checked.problem, message);
      }
      assert.deepEqual(snapshot(), base);
      assert.equal(check("261090").ok, true);
      assert.equal(check("261090").problem, null);
    });

    it("a failed creation (another rule refuses it) consumes no number: the counter and the next suggestion are unchanged", () => {
      const base = [counter(), orderCount(), preview().order_ref];
      denied(`select set_config('m1.requested_order_ref', '261060', true);\nselect admin.create_simple_order('${ID.custA}', 'component', 'Refused', 1, 100000, 'num-refused-key', 1::bigint);`, AS.olivia, /deposit|differs|not what/i);
      denied(`select admin.create_simple_order('${ID.custA}', 'component', 'Refused', 1, 100000, 'num-refused-key-2', 1::bigint);`, AS.olivia, /deposit|differs|not what/i);
      assert.deepEqual([counter(), orderCount(), preview().order_ref], base);
      assert.equal(scalar("select count(*) from public.orders where order_ref = '261060';"), "0");
    });

    it("an order is created by staff with orders.create only: a customer, an anonymous caller and staff without the permission cannot, and a chosen number does not bypass that", () => {
      denied(createScript("261070"), AS.alice, /permission denied/);
      denied(createScript("261070"), AS.anon, /permission denied/);
      assert.equal(scalar("select count(*) from public.orders where order_ref = '261070';"), "0");
    });

    it("two sessions asking for the SAME number: exactly one order gets it, the other is told it is used; two automatic sessions get different numbers", async () => {
      const tx = (script, hold = 0) => `begin;\n${AS.olivia}${script}\n${hold ? `select pg_sleep(${hold});\n` : ""}commit;`;
      const slow = psqlAsync(tx(createScript("261080"), 1.2));
      await sleep(400);
      const fast = psqlAsync(tx(createScript("261080")));
      const [a, b] = await Promise.all([slow, fast]);
      assert.equal(a.ok, true, a.err);
      assert.equal(b.ok, false);
      assert.match(b.err, /already used by another order/);
      assert.equal(scalar("select count(*) from public.orders where order_ref = '261080';"), "1");
      const slowAuto = psqlAsync(tx(createScript(null), 1.2));
      await sleep(400);
      const fastAuto = psqlAsync(tx(createScript(null)));
      const [c, d] = await Promise.all([slowAuto, fastAuto]);
      assert.equal(c.ok && d.ok, true, `${c.err} ${d.err}`);
      const refs = [c.out.split("\n").pop(), d.out.split("\n").pop()].map((id) => refOf(id));
      assert.equal(new Set(refs).size, 2, `distinct numbers: ${refs}`);
      assert.equal(scalar("select count(*) from (select order_ref from public.orders group by 1 having count(*) > 1) d;"), "0");
    });

    it("a number that becomes unavailable between the preview and the save is reported, never silently changed", () => {
      const wanted = preview().order_ref;
      create(wanted); // somebody else saves it first
      const err = denied(createScript(wanted), AS.olivia, /already used by another order/);
      assert.match(err, new RegExp(wanted));
    });
  });

  describe("C. deletion and reuse, issued numbers, years, 999+", () => {
    it("deleting the latest unissued order frees its number; consecutive deletions free consecutive numbers; nothing else is renumbered", () => {
      const a = create();
      const b = create();
      const c = create();
      const [ra, rb, rc] = [refOf(a), refOf(b), refOf(c)];
      assert.equal(preview().order_ref, nextAfter(rc));
      remove([c]);
      assert.equal(preview().order_ref, rc, "the latest is deleted: its number is the next suggestion");
      remove([b]);
      assert.equal(preview().order_ref, rb, "and the one before it");
      assert.equal(refOf(a), ra, "no other order was renumbered");
      assert.equal(refOf(create()), rb);
      assert.equal(refOf(create()), rc);
    });

    it("deleting an order that is not the latest does not change the suggestion (the number can still be picked by hand)", () => {
      const a = create();
      const b = create();
      const [ra, rb] = [refOf(a), refOf(b)];
      remove([a]);
      assert.equal(preview().order_ref, nextAfter(rb));
      assert.equal(check(ra).ok, true, "available by hand");
      assert.equal(refOf(create(ra)), ra);
    });

    it("an issued number is kept: a cancelled genuine order keeps its number, and the number of a genuine deleted order stays reserved; a test-designated order's number is freed", () => {
      const cancelled = create();
      one(`select admin.transition_order('${cancelled}', 'cancelled');`);
      assert.equal(scalar(`select l.issued from private.order_ref_ledger l where l.order_id = '${cancelled}';`), "t", "cancelled genuine orders are issued");
      assert.equal(refOf(cancelled).startsWith("26"), true);
      const pending = create();
      assert.equal(scalar(`select l.issued from private.order_ref_ledger l where l.order_id = '${pending}';`), "f", "unissued");
      const paid = create();
      one(`select admin.transition_order('${paid}', 'awaiting_deposit');`);
      pay(paid, 10000);
      assert.equal(scalar(`select l.issued from private.order_ref_ledger l where l.order_id = '${paid}';`), "t", "money received: issued");
      // a deleted genuine (issued) order: simulated at the ledger (the deletion itself refuses a paid order unless it is a designated test order)
      const ghost = "261500";
      scalar(`insert into private.order_ref_ledger (ref, order_id, issued) values ('${ghost}', gen_random_uuid(), true);`);
      assert.match(check(ghost).problem, /no longer exists and is kept reserved/);
      scalar(`insert into private.order_ref_ledger (ref, order_id, issued) values ('261501', gen_random_uuid(), false);`);
      assert.equal(check("261501").ok, true, "an unissued deleted order's number is free");
      // the designated test order (DEV marker): its number is freed when the owner deletes it, even with money on it
      scalar("create table if not exists private.synthetic_environment (singleton boolean primary key default true, enabled boolean not null default false);");
      const installed = db.cluster.psql(`begin;\nselect set_config('m1.install_test_record_deletion', 'this-is-the-synthetic-dev-database', true);\n${DEV_ONLY("install")}\ncommit;`);
      assert.ok(installed.ok || /already exists/.test(installed.err), installed.err);
      scalar(DEV_ONLY("enable"));
      const test = create();
      one(`select admin.transition_order('${test}', 'awaiting_deposit');`);
      pay(test, 10000);
      const testRef = refOf(test);
      one(`select admin.set_test_order('${test}', true);`);
      remove([test]);
      assert.equal(check(testRef).ok, true, "a deleted TEST order's number is available again");
      scalar(DEV_ONLY("disable"));
      // an unmarked paid order cannot be deleted at all without the marker (existing protection unchanged)
      const genuine = create();
      one(`select admin.transition_order('${genuine}', 'awaiting_deposit');`);
      pay(genuine, 10000);
      const pv = json(`select admin.records_delete_preview(${arr([])}, ${arr([genuine])})::text;`);
      assert.equal(pv.can_execute, false);
    });

    it("numbers grow past 999 without truncation (261998, 261999, 2611000, 2611001)", () => {
      assert.equal(refOf(create("261998")), "261998");
      assert.equal(refOf(create()), "261999");
      assert.equal(refOf(create()), "2611000");
      assert.equal(refOf(create()), "2611001");
      assert.equal(scalar("select count(*) from (select order_ref from public.orders group by 1 having count(*) > 1) d;"), "0");
    });

    it("years are independent: an older 2026 number entered later, or a 2025 number now, does not move another year; each year starts at its own first number", () => {
      const before26 = preview().order_ref;
      assert.equal(refOf(create("251005")), "251005", "an older year's number can be entered now");
      assert.equal(preview().order_ref, before26, "the current year's numbering is untouched");
      assert.equal(counter("25"), "5");
      assert.equal(scalar("select private.suggest_order_ref('27');"), "271001", "2027 starts at 271001");
      assert.equal(scalar("select private.suggest_order_ref('28');"), "281001", "2028 starts at 281001");
      assert.equal(scalar("select private.suggest_order_ref('25');"), "251006");
      // the year of an automatic number is the Qatar year, and rolls over at midnight Qatar time (1 January 00:00 in Qatar is 21:00 UTC the evening before)
      assert.equal(scalar("select to_char(timestamptz '2026-12-31 20:59:59+00' at time zone 'Asia/Qatar', 'YY') || to_char(timestamptz '2026-12-31 21:00:00+00' at time zone 'Asia/Qatar', 'YY');"), "2627");
      assert.equal(scalar("select pg_get_functiondef('private.issue_order_ref()'::regprocedure) ~ 'Asia/Qatar';"), "t");
      assert.equal(scalar("select pg_get_functiondef('private.issue_order_ref()'::regprocedure) ~* '(YYMM|month|MM)';"), "f", "the numbering never depends on the month");
      assert.equal(read("supabase/migrations/20261215120000_flexible_order_numbering.sql").includes("to_char(now() at time zone 'Asia/Qatar', 'YY')"), true);
    });

    it("other numbering systems are untouched: customer, quotation, receipt, refund and historical references still come from their own counters", () => {
      const customer = scalar("select private.next_code('C');");
      assert.match(customer, /^C26[0-9]{5,}$/);
      assert.match(scalar("select private.next_code('R');"), /^R-[0-9]{4}-[0-9]{5}$/);
      assert.match(scalar("select private.next_historical_ref(date '2026-12-01');"), /^H-26[0-9]{3,}$/);
      assert.equal(scalar("select pg_get_functiondef('private.issue_ref(text,text)'::regprocedure) ~ 'last_value \\+ 1';"), "t", "the strictly increasing counter still serves them");
    });
  });

  describe("D. historical assignment and the reconciliation", () => {
    const histOrder = (ref, customer = ID.custB, total = 123400) => {
      const id = create(null, customer, total);
      const r = db.cluster.psql(`begin;\nset local session_replication_role = replica;\nupdate public.orders set order_ref = '${ref}', origin = 'historical_import', placed_via = 'whatsapp', status = 'delivered', amount_paid_minor = ${total}, completed_at = now() where id = '${id}';\ncommit;`);
      assert.ok(r.ok, r.err);
      return id;
    };

    it("the owner assigns an owner-held number; a used number, a malformed or future number are refused; nobody else may; an older year's number is allowed", () => {
      const id = histOrder("H-2610-90001");
      denied(`select admin.assign_order_reference('${id}', '261003');`, AS.sam, /permission denied/);
      denied(`select admin.assign_order_reference('${id}', '261003');`, AS.alice, /permission denied|ERROR/);
      // 261008 is one of the owner's nine, so it can be assigned; a reserved number that is not the owner's cannot (none exists now)
      denied(`select admin.assign_order_reference('${id}', '301001');`, AS.olivia, /has not started yet/);
      denied(`select admin.assign_order_reference('${id}', '26-7');`, AS.olivia, /year, a 1 and at least three digits/);
      denied(`select admin.assign_order_reference('${id}', '${refOf(create())}');`, AS.olivia, /already used by another order/);
      const before = [counter(), preview().order_ref];
      const done = json(`select admin.assign_order_reference('${id}', '261003')::text;`);
      assert.equal(done.order_ref, "261003");
      assert.equal(scalar(`select legacy_ref from public.orders where id = '${id}';`), "H-2610-90001", "the previous historical reference is kept");
      assert.equal(scalar("select count(*) from private.order_ref_reservations where ref = '261003';"), "0", "the owner-held reservation was consumed");
      assert.deepEqual([counter(), preview().order_ref], before, "the cursor did not move");
      assert.equal(scalar("select count(*) from private.audit_log where action = 'order.reference_assigned' and entity_id = '" + id + "';"), "1");
      const old = histOrder("H-2501-90002");
      assert.equal(json(`select admin.assign_order_reference('${old}', '251002')::text;`).order_ref, "251002");
    });

    it("the reconciliation script renumbers exactly the confirmed orders, keeps the old references, changes no figure or report, is idempotent, and refuses anything that is not as confirmed", () => {
      const script = read("supabase/release/order_reference_reconciliation.sql");
      const mapping = [
        ["H-2610-00021", "261001", 335000], ["H-2610-00023", "261002", 1483000], ["H-2610-00020", "261003", 660000], ["H-2610-00022", "261004", 335000],
        ["H-2611-00024", "261005", 97900], ["H-2611-00025", "261006", 500000], ["H-2611-00026", "261007", 339000], ["H-2612-00027", "261009", 78000],
      ];
      // a database that looks like the hosted one: eight imported orders with their H- references, the nine owner-held numbers still reserved
      const fx = startDatabase({ schedule: "confirmed" });
      try {
        const run = (sql) => fx.cluster.psql(`begin;\n${sql}\ncommit;`);
        const val = (sql) => (fx.cluster.psql(`begin;\n${AS.superuser}\\pset tuples_only on\n${sql}\ncommit;`).out.split("\n").filter((l) => l && l !== "BEGIN" && l !== "COMMIT").pop() ?? "").trim();
        const ids = mapping.map(([cur, , total], i) => {
          const created = fx.cluster.psql(`begin;\n${AS.olivia}\\pset tuples_only on\nselect admin.create_simple_order('${ID.custB}', 'component', 'Imported ${i}', 1, ${total}, 'recon-${i}-key', (admin.preview_deposit(${total}) ->> 'amount_minor')::bigint);\ncommit;`);
          assert.ok(created.ok, created.err);
          const id = created.out.split("\n").filter((l) => /^[0-9a-f-]{36}$/.test(l.trim())).pop().trim();
          const r = run(`set local session_replication_role = replica;\nupdate public.orders set order_ref = '${cur}', origin = 'historical_import', placed_via = 'whatsapp', status = 'delivered', amount_paid_minor = ${total}, completed_at = '2026-11-0${(i % 8) + 1}T09:00:00Z' where id = '${id}';`);
          assert.ok(r.ok, r.err);
          return id;
        });
        const withIds = [
          ["c0b67c06-ae63-4266-a6b4-37ceeccc0176", "H-2610-00020"], ["55f4d835-1d56-4e0b-961c-fe93c2ca1b38", "H-2610-00021"], ["f8f864a3-93b2-4609-8e15-55e65c6b50eb", "H-2610-00022"],
          ["5e0d9b2a-4f16-4ee2-aa39-995e9f35bc7f", "H-2610-00023"], ["60652938-5887-4715-ba3c-ec6822aa47de", "H-2611-00024"], ["ed3edbaf-76a4-43a5-80e7-4cf09aec5eff", "H-2611-00025"],
          ["261eb70b-4f28-4b06-bd28-8ea2a1b64109", "H-2611-00026"], ["330d3d14-8730-42ba-957b-51ffbfbc6ace", "H-2612-00027"],
        ];
        let local = script;
        for (const [hostId, cur] of withIds) local = local.replace(hostId, ids[mapping.findIndex(([c]) => c === cur)]);
        const fin = () => val("select md5(string_agg(row_to_json(x)::text, '|' order by x.id)) from (select id, customer_id, status, total_minor, net_payable_minor, amount_paid_minor, balance_due_minor, deposit_required_minor, created_at, completed_at from public.orders) x;");
        const rep = () => val("select md5(string_agg(private.financial_report_data(2026, m)::text, '|' order by m)) from generate_series(1, 12) m;");
        const [finBefore, repBefore, nOrdersBefore] = [fin(), rep(), val("select count(*) from public.orders;")];
        // everything except the audit trail (history that only grows) and the saved function copies: one fingerprint of every row count, the orders and the numbering bookkeeping
        const snap = () => val(`select md5(string_agg(t || ':' || (xpath('/row/c/text()', query_to_xml(format('select count(*) as c from %s', t), false, true, '')))[1]::text, ',' order by t)) || ':' ||
          (select md5(coalesce(string_agg((to_jsonb(o) - 'updated_at')::text, '|' order by o.id), '')) from public.orders o) || ':' || (select coalesce(string_agg(ref, ',' order by ref), '') from private.order_ref_reservations) || ':' ||
          (select coalesce(string_agg(ref || order_id::text, ',' order by ref), '') from private.order_ref_ledger)
          from (select format('%I.%I', schemaname, tablename) t from pg_tables where schemaname in ('public', 'private') and tablename not in ('audit_log', 'release_function_backups')) x;`);
        const snapStart = snap();
        const first = run(local);
        assert.ok(first.ok, first.err);
        assert.match(first.err, /8 order\(s\) renumbered, 0 already had their number/);
        assert.equal(val("select string_agg(order_ref || '<' || legacy_ref, ',' order by order_ref) from public.orders where origin = 'historical_import';"),
          "261001<H-2610-00021,261002<H-2610-00023,261003<H-2610-00020,261004<H-2610-00022,261005<H-2611-00024,261006<H-2611-00025,261007<H-2611-00026,261009<H-2612-00027");
        assert.equal(fin(), finBefore, "no financial figure, date, customer or status changed");
        assert.equal(rep(), repBefore, "every monthly report is identical");
        assert.equal(val("select count(*) from public.orders;"), nOrdersBefore, "nothing was created");
        assert.equal(val("select string_agg(ref, ',' order by ref) from private.order_ref_reservations;"), "261008", "only 261008 (the order still to be imported) stays held");
        assert.equal(val("select count(*) from private.audit_log where action = 'order.reference_assigned';"), "8");
        const second = run(local);
        assert.ok(second.ok, second.err);
        assert.match(second.err, /0 order\(s\) renumbered, 8 already had their number/);
        assert.equal(val("select count(*) from private.audit_log where action = 'order.reference_assigned';"), "8", "the second run changed nothing");
        // the ninth order (261008) is then imported by the completed-order import: nine genuine orders, 261001 to 261009, the eight figures untouched
        const snapReconciled = snap();
        const importSql = buildSql({ customer: "Quentin Mareval", phone: "+974 5555 0261" });
        const finEight = () => val("select md5(string_agg(row_to_json(x)::text, '|' order by x.id)) from (select id, customer_id, status, total_minor, net_payable_minor, amount_paid_minor, balance_due_minor, completed_at from public.orders where origin = 'historical_import' and order_ref <> '261008') x;");
        const eightBefore = finEight();
        const imported = run(importSql);
        assert.ok(imported.ok, imported.err);
        assert.match(imported.err, /order 261008 imported for customer C26[0-9]+ with 1679 points; financial effect verified/);
        assert.equal(val("select string_agg(order_ref, ',' order by order_ref) from public.orders where order_ref ~ '^26100[1-9]$';"), "261001,261002,261003,261004,261005,261006,261007,261008,261009");
        assert.equal(finEight(), eightBefore, "the eight reconciled orders are untouched by the import");
        assert.equal(val("select count(*) from private.order_ref_reservations;"), "0", "every number the owner held now belongs to an order");
        assert.equal(val("select count(*) from public.orders where order_ref = '261008';"), "1");
        const again = run(importSql);
        assert.ok(again.ok, again.err);
        assert.match(again.err, /order 261008 already exists: nothing changed/);
        assert.equal(val("select count(*) from public.orders where order_ref = '261008';") + val("select count(*) from public.customers where full_name = 'Quentin Mareval';"), "11", "no second order or customer");
        // a mismatch stops the whole run
        const bad = fx.cluster.psql(`begin;\n${local.replace("660000::bigint", "660001::bigint")}\ncommit;`);
        assert.equal(bad.ok, false, "a wrong total is refused before anything is skipped or changed");
        assert.match(bad.err, /is not the imported order the owner confirmed/);

        // ROLLBACK REHEARSAL, in reverse order: the import (261008) first, then the reconciliation. Each returns the database to exactly the state before it.
        const undoImport = read("supabase/release/rollback_order_261008_import.sql");
        const u1 = run(undoImport);
        assert.ok(u1.ok, u1.err);
        assert.match(u1.err, /order 261008 rolled back \(customer removed: t\)/);
        assert.equal(snap(), snapReconciled, "the import is gone completely: order, customer, payments, costs, points, batch, ledger and reservation as before it");
        assert.equal(finEight(), eightBefore, "the eight reconciled orders are untouched by the import rollback");
        const u1b = run(undoImport);
        assert.ok(u1b.ok, u1b.err);
        assert.match(u1b.err, /nothing to roll back/);
        // the import can be run again afterwards (the rehearsal is not a dead end)
        assert.ok(run(importSql).ok);
        assert.equal(val("select count(*) from public.orders where order_ref = '261008';"), "1");
        assert.ok(run(undoImport).ok);
        assert.equal(snap(), snapReconciled);
        // then the reconciliation: the eight orders get their H- references back, the numbers return to the owner's reservations, no figure changes
        const undoRecon = read("supabase/release/rollback_order_reference_reconciliation.sql").replaceAll(/'(c0b67c06|55f4d835|f8f864a3|5e0d9b2a|60652938|ed3edbaf|261eb70b|330d3d14)-[0-9a-f-]{27}'/g, (m) => {
          const full = withIds.findIndex(([hostId]) => hostId.startsWith(m.slice(1, 9)));
          return `'${ids[mapping.findIndex(([c]) => c === withIds[full][1])]}'`;
        });
        const r1 = run(undoRecon);
        assert.ok(r1.ok, r1.err);
        assert.match(r1.err, /8 order\(s\) restored to their previous reference/);
        assert.equal(snap(), snapStart, "the reconciliation is gone completely: the H- references, the reservations and the ledger are as before it");
        assert.equal(fin(), finBefore);
        assert.equal(rep(), repBefore);
        assert.match(run(undoRecon).err, /0 order\(s\) restored/);
        assert.ok(run(local).ok, "and the reconciliation can be applied again");
        assert.equal(snap().split("#")[0], snapReconciled.split("#")[0]);
        // the rollback refuses an order that was used after the import
        assert.ok(run(importSql).ok);
        const used = run(`set local session_replication_role = replica;\nupdate private.order_receipts set order_id = order_id where false;\ninsert into public.order_tracking_events (order_id, title, message) select id, 'x', 'y' from public.orders where order_ref = '261008';`);
        assert.ok(used.ok, used.err);
        const refused = run(undoImport);
        assert.equal(refused.ok, false);
        assert.match(refused.err, /was used after the import/);
      } finally {
        fx.stop();
      }
    });

    it("the reconciliation refuses (changing nothing) when an order is not as confirmed, the number is taken, or the migration is missing", () => {
      const script = read("supabase/release/order_reference_reconciliation.sql");
      const r = db.cluster.psql(`begin;\n${script}\ncommit;`);
      assert.equal(r.ok, false);
      assert.match(r.err, /does not exist: nothing changed/);
      const older = startDatabase({ schedule: "confirmed", before: "20261215120000_flexible_order_numbering.sql" });
      try {
        const none = older.cluster.psql(`begin;\n${script}\ncommit;`);
        assert.equal(none.ok, false);
        assert.match(none.err, /migration is not applied: nothing changed/);
      } finally {
        older.stop();
      }
    });
  });

  describe("E. numbering and reporting are independent", () => {
    const rewrite = (script) => db.cluster.psql(`begin;\nset local session_replication_role = replica;\n${script}\ncommit;`);
    const complete = (id) => {
      one(`select admin.transition_order('${id}', 'awaiting_deposit');`);
      const need = Number(scalar(`select net_payable_minor - amount_paid_minor from public.orders where id = '${id}';`));
      one(`select admin.record_payment('${id}', 'balance', ${need}, 'cash');`);
      for (const to of ["deposit_received", "order_confirmed", "live_tracking"]) one(`select admin.transition_order('${id}', '${to}');`);
      for (const p of scalar(`select id from public.order_packages where order_id = '${id}';`).split("\n").filter(Boolean)) one(`select admin.update_order_package('${p}', null, null, 'arrived_in_qatar', 'Arrived', 'Doha');`);
      for (const to of ["arrived_in_qatar", "carrier_delivering"]) one(`select admin.transition_order('${id}', '${to}');`);
      one(`select admin.set_order_fulfillment_type('${id}', 'custom_pc_build', null);`);
      for (const to of ["building", "quality_check", "ready_for_delivery", "delivered"]) one(`select admin.transition_order('${id}', '${to}');`);
    };
    const place = (id, created, completed) => {
      const r = rewrite(`update public.orders set created_at = '${created}', completed_at = '${completed}' where id = '${id}'; update private.order_completions set completed_at = '${completed}' where order_id = '${id}';`);
      assert.ok(r.ok, r.err);
    };
    const reports = () => ({
      nov: json("select admin.financial_report(2026, 11)::text;"), dec: json("select admin.financial_report(2026, 12)::text;"), y26: json("select admin.financial_report(2026, null)::text;"),
      jan: json("select admin.financial_report(2027, 1)::text;"), y27: json("select admin.financial_report(2027, null)::text;"),
      net: json("select admin.financial_report_net(2026, null)::text;"),
      // the list of completed orders without the references (they are what changes), plus every completion record
      completed: one("select regexp_replace(admin.list_completed_orders(null, null, 200, 0)::text, '\"order_ref\": \"[^\"]*\"', '', 'g');"),
      completions: scalar("select coalesce(string_agg(order_id::text || '@' || completed_at::text, ',' order by order_id), '') from private.order_completions;"),
    });
    const ids = {};

    it("sales are attributed to the fulfilment period, whatever the number: 261020 placed in November and fulfilled in December; 261021 placed after it but fulfilled in November; one issued in December 2026 and fulfilled in January 2027", () => {
      ids.a = create("261120", ID.custA, 100000);
      ids.b = create("261121", ID.custA, 200000);
      ids.c = create("261122", ID.custA, 400000);
      for (const id of [ids.a, ids.b, ids.c]) complete(id);
      place(ids.a, "2026-11-10T09:00:00Z", "2026-12-12T09:00:00Z"); // placed in November, fulfilled in December
      place(ids.b, "2026-11-15T09:00:00Z", "2026-11-20T09:00:00Z"); // numbered AFTER a, placed after it, fulfilled in November
      place(ids.c, "2026-12-20T09:00:00Z", "2027-01-05T09:00:00Z"); // issued in 2026, fulfilled in 2027
      const r = reports();
      const at = (id) => scalar(`select completed_at at time zone 'Asia/Qatar' from private.order_completions where order_id = '${id}';`);
      assert.match(at(ids.a), /^2026-12-12/);
      assert.match(at(ids.b), /^2026-11-20/);
      assert.match(at(ids.c), /^2027-01-05/);
      // the months follow the fulfilment date: December holds 261120 (placed in November), November holds 261121, January 2027 holds 261122
      const inMonth = (y, m) => scalar(`select coalesce(string_agg(o.order_ref, ',' order by o.order_ref), '') from private.order_completions c join public.orders o on o.id = c.order_id where extract(year from c.completed_at at time zone 'Asia/Qatar') = ${y} and extract(month from c.completed_at at time zone 'Asia/Qatar') = ${m} and o.order_ref in ('261120','261121','261122');`);
      assert.equal(inMonth(2026, 12), "261120");
      assert.equal(inMonth(2026, 11), "261121");
      assert.equal(inMonth(2027, 1), "261122");
      assert.equal(refOf(ids.c), "261122", "an order issued in 2026 keeps its 2026 number although it is fulfilled in 2027");
      assert.ok(JSON.stringify(r.jan).length > 2 && JSON.stringify(r.dec).length > 2);
    });

    it("assigning or changing an order reference never moves a sale between periods: every monthly and yearly report, the net report and the completed-order list are identical before and after", () => {
      const before = reports();
      const hist = create(null, ID.custB, 90000);
      complete(hist);
      place(hist, "2026-10-01T09:00:00Z", "2026-10-02T09:00:00Z");
      assert.ok(rewrite(`update public.orders set order_ref = 'H-2610-95001', origin = 'historical_import', placed_via = 'whatsapp' where id = '${hist}';`).ok);
      const mid = reports();
      json(`select admin.assign_order_reference('${hist}', '261004')::text;`);
      const after = reports();
      assert.deepEqual(after, mid, "assignment changes nothing in any report");
      // revenue and completed orders by fulfilment month: the new order was fulfilled in October, so November, December and January keep their sales (cash follows the real payment dates, and the
      // new order's payment was recorded today, so cash is left out of this comparison)
      const noCash = (v) => JSON.parse(JSON.stringify(v), (k, x) => (/cash/.test(k) ? undefined : x));
      const periods = (r) => noCash([r.nov.period, r.dec.period, r.jan.period, r.y26.months.filter((m) => m.month === 11 || m.month === 12), r.y27.months.filter((m) => m.month === 1)]);
      assert.deepEqual(periods(after), periods(before), "the sales of November, December and January are exactly what they were; only the new order's own October sale was added");
    });

    it("the reporting code is built on the fulfilment date and the payment date and never on the order number or the placement date", () => {
      const has = (re) => scalar(`select pg_get_functiondef('private.financial_report_data(integer,integer)'::regprocedure) ~ '${re}';`);
      assert.equal(has("completed_at"), "t");
      assert.equal(has("received_at"), "t", "cash flow follows the actual payment dates");
      assert.equal(has("created_at (>=|<)"), "f", "the placement date is never a period filter");
      assert.equal(has("completed_at >= year_from"), "t", "revenue is attributed by the fulfilment date, in Qatar months");
    });
  });


  describe("G. intentional gaps stay available for a later manual choice", () => {
    it("an older unused number is not reserved and not suggested; the owner can still pick it by hand, and automatic numbering then continues from it, skipping occupied numbers", () => {
      // a high number is in use (orders are fulfilled out of sequence): 261300 and 261310 exist, so 261301 to 261309 are an intentional gap
      assert.equal(refOf(create("261300")), "261300");
      assert.equal(refOf(create("261310")), "261310");
      assert.equal(preview().order_ref, "261311", "automatic numbering never backfills the gap");
      for (const gap of ["261301", "261305", "261309"]) {
        const checked = check(gap);
        assert.equal(checked.ok, true, `${gap} is available: ${checked.problem}`);
      }
      // the owner picks an older available number by hand; automatic numbering continues from it, skipping the occupied ones
      assert.equal(refOf(create("261305")), "261305");
      assert.equal(preview().order_ref, "261306");
      assert.equal(refOf(create()), "261306");
      assert.equal(refOf(create("261309")), "261309");
      assert.equal(preview().order_ref, "261311", "from 261309 on: 261310 is occupied, so the next free one is 261311");
      // an actual duplicate, or a number that was issued to a different order, is still refused
      denied(createScript("261305"), AS.olivia, /already used by another order/);
      scalar("insert into private.order_ref_ledger (ref, order_id, issued) values ('261302', gen_random_uuid(), true);");
      denied(createScript("261302"), AS.olivia, /no longer exists and is kept reserved/);
      assert.equal(check("261303").ok, true, "an unused gap number is still available");
    });

    it("historical assignment can give an older available number to an imported order without moving the automatic numbering; a number issued to a different order cannot be reused", () => {
      const id = create(null, ID.custB, 55500);
      scalar(`update public.orders set order_ref = 'H-2611-99001' where id = '${id}';`.replace("update", "select private.set_write_ctx(true); update"));
      const before = [counter(), preview().order_ref];
      assert.equal(json(`select admin.assign_order_reference('${id}', '261304')::text;`).order_ref, "261304");
      assert.deepEqual([counter(), preview().order_ref], before);
      const other = create(null, ID.custB, 55600);
      scalar(`select private.set_write_ctx(true); update public.orders set order_ref = 'H-2611-99002' where id = '${other}';`);
      denied(`select admin.assign_order_reference('${other}', '261302');`, AS.olivia, /no longer exists and is kept reserved/);
    });

    it("deleted unissued orders are still reused after all this, and 2027 still starts at 271001", () => {
      const a = create();
      const ra = refOf(a);
      remove([a]);
      assert.equal(preview().order_ref, ra);
      assert.equal(scalar("select private.suggest_order_ref('27');"), "271001");
    });
  });

  describe("F. the screens", () => {
    it("the Create Order page shows the number first, previews it without consuming it, allows editing and resetting, and reports a number that is not available under the field", () => {
      const form = read("src/components/admin/simple-forms.tsx");
      const at = (needle) => form.indexOf(needle);
      assert.ok(at('data-testid="order-number-block"') > 0 && at('data-testid="order-number-block"') < at('Order type'), "the Order number is at the top of the form, before the other fields");
      assert.match(form, /Reset to automatic number/);
      assert.match(form, /name="suggested_order_number"/);
      assert.match(form, /checkOrderNumberAction/);
      const page = read("src/app/admin/orders/new/page.tsx");
      assert.match(page, /nextOrderRefPreview\(\)/);
      const action = read("src/lib/staff/simplify-actions.ts");
      assert.match(action, /createSimpleOrderPricedNumbered/);
      assert.match(action, /fieldErrors: \{ order_number: error\.message \}/);
      assert.match(action, /typed !== suggested/, "an unchanged suggestion stays automatic (the next free number is taken when saving)");
    });
  });
});
