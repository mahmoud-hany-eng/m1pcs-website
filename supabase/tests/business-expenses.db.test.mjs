// PLAT-0020: business expenses. A real PostgreSQL with the real migrations and synthetic fixtures (nothing hosted).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { ROOT } from "./support/browser.mjs";
import { findPgBin } from "./harness.mjs";
import { AS, ID, newOrder, startDatabase } from "./fixtures.mjs";

const haveServer = Boolean(findPgBin());
if (!haveServer && process.env.M1_REQUIRE_PG === "1") throw new Error("M1_REQUIRE_PG=1 but no PostgreSQL server programs were found (set PG_BIN)");
const suite = haveServer ? describe : describe.skip;

suite("business expenses (PLAT-0020)", () => {
  let db;
  const val = (sql, who = AS.superuser) => {
    const r = db.cluster.psql(`begin;\n${who}\\pset tuples_only on\n\\pset format unaligned\n${sql}\ncommit;`);
    assert.ok(r.ok, r.err);
    return (r.out.split("\n").filter((l) => l && l !== "BEGIN" && l !== "COMMIT").pop() ?? "").trim();
  };
  const json = (sql, who = AS.olivia) => JSON.parse(val(sql, who));
  const failing = (sql, who = AS.olivia) => {
    const r = db.cluster.psql(`\\set VERBOSITY verbose\nbegin;\n${who}\n${sql}\nrollback;`);
    assert.equal(r.ok, false, `expected a failure: ${sql}`);
    return { code: /ERROR:\s+(\w+):/.exec(r.err)?.[1] ?? "", text: r.err };
  };
  const U = (n) => `00000000-0000-4000-8000-0000000e${String(n).padStart(4, "0")}`;
  const add = (n, type, desc, amount, date, who = AS.olivia) => `select admin.add_expense('${U(n)}', '${type}', '${desc}', ${amount}, '${date}')::text;`;
  const list = (y, m = "null") => json(`select admin.list_expenses(${y}, ${m})::text;`);
  const total = (y) => Number(val(`select admin.expense_total(${y});`, AS.olivia));
  // everything an expense must never touch
  const finance = () => val(`select md5(concat_ws('|',
    (select md5(coalesce(string_agg(o::text, ',' order by o.id), '')) from public.orders o),
    (select md5(coalesce(string_agg(p::text, ',' order by p.id), '')) from public.payments p),
    (select md5(coalesce(string_agg(c::text, ',' order by c.id), '')) from private.order_costs c),
    (select md5(coalesce(string_agg(r::text, ',' order by r.id), '')) from public.order_refunds r),
    (select md5(coalesce(string_agg(l::text, ',' order by l.id), '')) from public.loyalty_ledger l),
    (select md5(coalesce(string_agg(c::text, ',' order by c.id), '')) from public.customers c),
    (select md5(coalesce(string_agg(x::text, ',' order by x.kind, x.scope), '')) from private.reference_counters x),
    (select md5(string_agg(private.financial_report_data(2026, m)::text || private.financial_report_data(2027, m)::text, '|' order by m)) from generate_series(1, 12) m)));`);

  before(() => {
    db = startDatabase({ schedule: "confirmed", before: "20261218120000_customer_second_step_and_sessions.sql" });
    // a genuine completed order so the reports have real figures to protect
    const items = [{ kind: "component", description: "SYNTHETIC TEST item", quantity: 1, unit_price_minor: 300000 }];
    const r = db.cluster.psql(`begin;\n${newOrder({ customer: ID.custA, items, into: "o", who: AS.olivia })}commit;`);
    assert.ok(r.ok, r.err);
  });
  after(() => db?.stop());

  it("only the owner with the second factor can read or change expenses; nobody can reach the table directly", () => {
    for (const who of [AS.sam, AS.alice, AS.anon, AS.oliviaAal1, AS.forgedAdmin]) {
      assert.equal(failing(add(1, "other", "x", 100, "2026-01-05"), who).code, "42501");
      assert.equal(failing(`select admin.list_expenses(2026, null)`, who).code, "42501");
      assert.equal(failing(`select admin.update_expense('${U(1)}', 'other', 'x', 100, '2026-01-05')`, who).code, "42501");
      assert.equal(failing(`select admin.delete_expense('${U(1)}')`, who).code, "42501");
      assert.equal(failing(`select admin.expense_total(2026)`, who).code, "42501");
    }
    for (const who of [AS.alice, AS.anon, AS.sam]) assert.ok(failing(`select * from private.business_expenses`, who).text.length > 0);
    // even a privileged session cannot write around the functions, or destroy a row
    assert.ok(failing(`insert into private.business_expenses (id, expense_type, description, amount_minor, expense_date) values (gen_random_uuid(), 'other', 'x', 1, '2026-01-01')`, AS.superuser).text.length > 0);
    assert.equal(val("select count(*) from private.business_expenses;"), "0");
  });

  it("adds an expense with its type, description, cost and date, and lists it with the total of what is shown", () => {
    const before = finance();
    const r = json(add(1, "advertising", "Instagram campaign", 25000, "2026-12-03"));
    assert.deepEqual([r.id, r.replayed], [U(1), false]);
    json(add(2, "subscription", "Design software", 8000, "2026-12-10"));
    json(add(3, "transportation", "Delivery run", 5000, "2026-11-28"));
    const dec = list(2026, 12);
    assert.deepEqual([dec.total_minor, dec.count, dec.rows.map((x) => x.description)], [33000, 2, ["Design software", "Instagram campaign"]], "newest date first");
    assert.deepEqual(dec.rows[1], { id: U(1), expense_type: "advertising", description: "Instagram campaign", amount_minor: 25000, expense_date: "2026-12-03", created_at: dec.rows[1].created_at });
    assert.equal(list(2026).total_minor, 38000, "the year");
    assert.equal(total(2026), 38000);
    assert.equal(finance(), before, "no order, cost, payment, refund, point, customer, number or report changed");
  });

  it("sending the same form twice saves it once; a different expense under the same entry is refused", () => {
    const again = json(add(1, "advertising", "Instagram campaign", 25000, "2026-12-03"));
    assert.equal(again.replayed, true);
    assert.equal(list(2026).count, 3);
    assert.equal(failing(add(1, "advertising", "Instagram campaign", 26000, "2026-12-03")).code, "55000");
    assert.equal(total(2026), 38000, "nothing is deducted twice");
    assert.equal(val("select count(*) from private.audit_log where action = 'expense.added';"), "3");
  });

  it("rejects an unknown type, an empty description, a zero or negative cost, a future date and a date before 2020", () => {
    for (const [type, desc, amount, date] of [["fuel", "x", 100, "2026-01-01"], ["other", "   ", 100, "2026-01-01"], ["other", "x", 0, "2026-01-01"], ["other", "x", -5, "2026-01-01"], ["other", "x", 100, "2019-12-31"], ["other", "x".repeat(201), 100, "2026-01-01"]]) {
      assert.equal(failing(add(9, type, desc, amount, date)).code, "22023", `${type}/${desc.slice(0, 5)}/${amount}/${date}`);
    }
        const tomorrow = val("select (private.qatar_today() + 1)::text;");
    assert.equal(failing(`select admin.add_expense('${U(9)}', 'other', 'x', 100, '${tomorrow}')`).code, "22023", "tomorrow (Qatar) is the future");
    assert.equal(val("select count(*) from private.business_expenses;"), "3");
    assert.equal(val("select count(*) from private.business_expenses;"), "3");
  });

  it("attributes expenses to the month and year of their expense DATE: boundaries, several months and several years", () => {
    json(add(10, "licensing", "Licence 2025", 11100, "2025-12-31"));
    json(add(11, "equipment", "Tripod", 22200, "2026-01-01"));
    json(add(12, "other", "Jan end", 3300, "2026-01-31"));
    json(add(13, "other", "Feb start", 4400, "2026-02-01"));
    assert.equal(total(2025), 11100);
    assert.deepEqual([list(2026, 1).total_minor, list(2026, 2).total_minor, list(2026, 12).total_minor, list(2026, 11).total_minor], [25500, 4400, 33000, 5000]);
    assert.equal(list(2026).total_minor, 38000 + 22200 + 3300 + 4400);
    assert.equal(list(2026).years.includes(2025) && list(2026).years.includes(2026), true);
    assert.equal(list(2024).total_minor, 0);
    assert.equal(failing("select admin.list_expenses(2026, 13)").code, "22023");
  });

  it("corrects an expense (moving it between months and years) and removes one, each audited with the values before and after; removed expenses leave every total", () => {
    const before = finance();
    assert.equal(json(`select admin.update_expense('${U(13)}', 'advertising', 'Feb start (corrected)', 4500, '2025-02-01')::text;`).changed, true);
    assert.equal(list(2026, 2).total_minor, 0, "no longer in February 2026");
    assert.equal(total(2025), 11100 + 4500, "now in 2025");
    assert.equal(json(`select admin.update_expense('${U(13)}', 'advertising', 'Feb start (corrected)', 4500, '2025-02-01')::text;`).changed, false, "nothing to correct");
    const audit = json(`select details::text from private.audit_log where action = 'expense.corrected' order by id desc limit 1;`, AS.superuser);
    assert.deepEqual([audit.before.amount_minor, audit.after.amount_minor, audit.before.expense_date, audit.after.expense_date], [4400, 4500, "2025-02-01".replace("2025", "2026"), "2025-02-01"]);
    assert.equal(json(`select admin.delete_expense('${U(12)}')::text;`).removed, true);
    assert.equal(json(`select admin.delete_expense('${U(12)}')::text;`).removed, false, "removing twice changes nothing");
    assert.equal(list(2026, 1).total_minor, 22200);
    assert.equal(failing(`select admin.update_expense('${U(12)}', 'other', 'x', 1, '2026-01-31')`).code, "55000", "a removed expense cannot be corrected");
    assert.equal(val("select count(*) from private.audit_log where action = 'expense.removed';"), "1");
    assert.equal(val("select count(*) from private.business_expenses where deleted_at is not null;"), "1", "the row is kept, marked removed");
    assert.ok(failing("delete from private.business_expenses", AS.superuser).text.length > 0);
    assert.equal(finance(), before, "corrections and removals touch no financial record");
  });

  it("an expense dated today (Qatar) counts in today's month and year, and today is the latest date allowed", () => {
    const today = val("select private.qatar_today();");
    const [y, m] = today.split("-").map(Number);
    const [yb, mb] = [total(y), list(y, m).total_minor];
    json(add(20, "other", "Today in Qatar", 100, today));
    assert.deepEqual([total(y) - yb, list(y, m).total_minor - mb], [100, 100]);
  });

  it("the snapshot script copies every table (recording matching checksums, never overwriting) and the rollback removes the feature without losing a single expense or touching any financial record", () => {
    const read = (rel) => readFileSync(join(ROOT, rel), "utf8");
    const BACKUP = read("supabase/release/business_expenses_backup.sql");
    const ROLLBACK = read("supabase/release/business_expenses_rollback.sql");
    const older = startDatabase({ schedule: "confirmed", before: "20261217120000_business_expenses.sql" });
    try {
      const fnNames = (d) => d.cluster.psql(`${AS.superuser}\\pset tuples_only on\nselect string_agg(n.nspname || '.' || p.proname, ',' order by 1) from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname in ('admin','private') and p.prokind = 'f';`).out.trim();
      const added = fnNames(db).split(",").filter((n) => !fnNames(older).split(",").includes(n));
      assert.deepEqual(added.sort(), ["admin.add_expense", "admin.delete_expense", "admin.expense_total", "admin.list_expenses", "admin.update_expense", "private.expense_check"], "the migration adds only expense functions");
      // the snapshot
      const snap = db.cluster.psql(`begin;\n${BACKUP}\ncommit;`);
      assert.ok(snap.ok, snap.err);
      assert.equal(val("select count(*) from backup_v9._checksums c where c.source = 'private.business_expenses' and c.row_count = (select count(*) from private.business_expenses);"), "1");
      assert.equal(val("select (select count(*) from backup_v9._checksums) = (select count(*) from pg_tables where schemaname in ('public','private') and tablename not like 'backup%');"), "t");
      const again = db.cluster.psql(`begin;\n${BACKUP}\ncommit;`);
      assert.equal(again.ok, false);
      assert.match(again.err, /already exists; it is never overwritten/);
      // the rollback, with expenses present: the table is kept
      const fin = finance();
      const rows = val("select count(*) from private.business_expenses;");
      const r = db.cluster.psql(`begin;\n${ROLLBACK}\ncommit;`);
      assert.ok(r.ok, r.err);
      assert.match(r.err, /kept as private.business_expenses_kept/);
      assert.equal(val("select count(*) from private.business_expenses_kept;"), rows, "every expense is kept");
      assert.equal(val("select count(*) from pg_proc where proname in ('add_expense','update_expense','delete_expense','list_expenses','expense_total','expense_check');"), "0");
      assert.equal(val("select count(*) from private.permissions where code = 'expenses.manage';"), "0");
      assert.equal(finance(), fin, "no financial record changed");
      assert.equal(fnNames(db), fnNames(older), "the functions are exactly those of the earlier release");
      const second = db.cluster.psql(`begin;\n${ROLLBACK}\nrollback;`);
      assert.equal(second.ok, false);
      assert.match(second.err, /not applied: nothing to roll back/);
      // an empty table is dropped
      const empty = startDatabase({ schedule: "confirmed" });
      try {
        const e = empty.cluster.psql(`begin;\n${ROLLBACK}\ncommit;`);
        assert.ok(e.ok, e.err);
        assert.equal(empty.cluster.psql(`${AS.superuser}\\pset tuples_only on\nselect to_regclass('private.business_expenses') is null;`).out.trim(), "t");
      } finally {
        empty.stop();
      }
    } finally {
      older.stop();
    }
  });
});
