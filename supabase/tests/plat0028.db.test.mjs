// PLAT-0028 in a real PostgreSQL with the real migrations (every name and amount is synthetic): one-off and recurring expenses, the 12-way set-aside, the daily job.
//   * a one-off Instagram ad; a monthly Google Workspace charge on the 5th; a QAR 500 yearly renewal; a QAR 500 set-aside split over 12 entries that add up to exactly QAR 500;
//   * saving a future schedule posts nothing; the first entry appears on its date; a repeated run posts nothing twice; a missed run catches up once each with the ORIGINAL dates;
//   * short months and leap years (the SQL calendar agrees with the TypeScript one the preview uses); a stop keeps history, prevents every later entry and is itself safe to repeat;
//   * the job is not callable by a person, only by the server's gateway connection with its marker; owner-only schedules; reports count generated entries by their date.
import assert from "node:assert/strict";
import { register } from "node:module";
import { after, before, describe, it } from "node:test";
import { findPgBin } from "./harness.mjs";
import { AS, startDatabase } from "./fixtures.mjs";

register("./support/alias-loader.mjs", import.meta.url);
const lib = await import("../../src/lib/staff/expenses.ts");

const haveServer = Boolean(findPgBin());
if (!haveServer && process.env.M1_REQUIRE_PG === "1") throw new Error("M1_REQUIRE_PG=1 but no PostgreSQL server programs were found (set PG_BIN)");
const suite = haveServer ? describe : describe.skip;

const GW = `reset role;\nreset session authorization;\nset session authorization m1_staff_gateway;\nselect set_config('request.jwt.claims', '{"role":"authenticated"}', true) as c \\gset\n`;
let seq = 0;
const uid = () => `00000000-0000-4000-8000-${String(280000000000 + (seq += 1))}`;

suite("PLAT-0028: one-off and recurring expenses, set-asides, the daily job", () => {
  let db;
  let today;
  const last = (out) => (out.split("\n").filter((l) => l && !["BEGIN", "COMMIT", "SET", "RESET"].includes(l)).pop() ?? "").trim();
  const q = (sql, who = AS.olivia) => {
    const r = db.cluster.psql(`begin;\n${who}\\pset tuples_only on\n\\pset format unaligned\n${sql.replace(/;\s*$/, "")};\ncommit;`);
    assert.ok(r.ok, r.err);
    return last(r.out);
  };
  const J = (sql, who) => JSON.parse(q(`${sql}::text`, who));
  const n = (sql, who = AS.superuser) => Number(q(sql, who));
  const refused = (sql, who) => {
    const r = db.cluster.psql(`\\set VERBOSITY verbose\nbegin;\n${who}\n${sql}\nrollback;`);
    assert.equal(r.ok, false, `${sql} should have been refused`);
    return r.err;
  };
  const addDays = (date, days) => {
    const d = new Date(`${date}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() + days);
    return d.toISOString().slice(0, 10);
  };
  /** The next date after today (Qatar) that has this day of the month. */
  const nextDayOfMonth = (day) => {
    let [y, m] = today.split("-").map(Number);
    for (let i = 0; i < 14; i += 1) {
      const d = `${y}-${String(m).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
      if (d > today && lib.isRealDate(d)) return d;
      m += 1;
      if (m > 12) {
        m = 1;
        y += 1;
      }
    }
    throw new Error("no date");
  };
  /** Every earlier schedule is stopped first, so a run in this test can only post this test's schedules. */
  const isolate = () => db.commit(`${AS.superuser}select private.set_write_ctx(true); update private.recurring_expenses set status = 'stopped' where status = 'active';`);
  const schedule = (o) => {
    isolate();
    const id = uid();
    const r = J(`select admin.add_recurring_expense('${id}', '${o.description}', '${o.vendor}', ${o.amount}, '${o.frequency}', '${o.first}', '${o.mode ?? "fixed"}')`, AS.olivia);
    return { id, ...r };
  };
  /** The server's daily run for a given Qatar date (the real job uses today; the tests move the clock by calling the function underneath it). */
  const run = (date) => J(`select private.post_due_recurring_expenses('${date}')`, AS.superuser);
  const entries = (scheduleId) =>
    J(`select (select coalesce(jsonb_agg(jsonb_build_object('date', x.expense_date, 'amount', x.amount_minor, 'kind', x.entry_kind, 'type', x.expense_type, 'description', x.description, 'vendor', x.vendor, 'occurrence', x.occurrence_date) order by x.expense_date), '[]'::jsonb)
         from private.business_expenses x where x.schedule_id = '${scheduleId}')`, AS.superuser);
  const state = (scheduleId) => J(`select (select to_jsonb(s) from private.recurring_expenses s where s.id = '${scheduleId}')`, AS.superuser);
  const totalExpenseRows = () => n("select count(*) from private.business_expenses");

  before(() => {
    db = startDatabase({ schedule: "confirmed" });
    today = q("select private.qatar_today()", AS.superuser);
  });
  after(() => db?.stop());

  it("a one-off expense, such as an Instagram ad, works as before: one entry, on its date, no schedule", () => {
    const id = uid();
    const before = totalExpenseRows();
    const r = J(`select admin.add_expense('${id}', 'advertising', 'Instagram ad', 18000, '${today}')`, AS.olivia);
    assert.equal(r.replayed, false);
    assert.equal(totalExpenseRows(), before + 1);
    const row = J(`select (select to_jsonb(x) from private.business_expenses x where id = '${id}')`, AS.superuser);
    assert.deepEqual([row.expense_type, row.description, row.amount_minor, row.expense_date, row.entry_kind, row.schedule_id], ["advertising", "Instagram ad", 18000, today, "expense", null]);
    assert.equal(J(`select admin.add_expense('${id}', 'advertising', 'Instagram ad', 18000, '${today}')`, AS.olivia).replayed, true, "the same form twice saves once");
    assert.equal(totalExpenseRows(), before + 1);
  });

  it("a monthly Google Workspace charge on the 5th: saving posts nothing; the first entry appears on its date; a repeat posts nothing twice; the next one is on the 5th of the next month", () => {
    const first = nextDayOfMonth(5);
    const before = totalExpenseRows();
    const s = schedule({ description: 'Google Workspace', vendor: 'Google', amount: 4500, frequency: 'monthly', first });
    assert.equal(s.next_due, first);
    assert.equal(totalExpenseRows(), before, "saving the schedule creates no expense entry");
    assert.deepEqual(run(addDays(first, -1)).entries_posted, 0, "the day before: nothing");
    assert.equal(totalExpenseRows(), before);
    const posted = run(first);
    assert.equal(posted.entries_posted, 1);
    assert.deepEqual(entries(s.id).map((e) => [e.date, e.amount, e.kind, e.type, e.vendor, e.description]), [[first, 4500, "recurring", "subscription", "Google", "Google Workspace"]]);
    assert.equal(run(first).entries_posted, 0, "a retry (a second run on the same day) posts nothing");
    assert.equal(run(first).entries_posted, 0);
    assert.equal(entries(s.id).length, 1);
    const st = state(s.id);
    assert.equal(st.next_due, lib.occurrenceDate(first, "monthly", 1), "the next entry is on the 5th of the next month");
    assert.equal(new Date(`${st.next_due}T00:00:00Z`).getUTCDate(), 5);
    assert.equal(st.posted_count, 1);
    // the audit trail names the schedule and the date; the generated entry is counted by its date like any expense
    assert.equal(n(`select count(*) from private.audit_log where action = 'expense.scheduled_entry_posted' and details ->> 'schedule_id' = '${s.id}'`), 1);
    assert.equal(n(`select count(*) from private.audit_log where action = 'expense.schedule_created' and entity_id = '${s.id}'`), 1);
    const y = Number(first.slice(0, 4));
    const listed = J(`select admin.list_expenses(${y}, ${Number(first.slice(5, 7))})`, AS.olivia);
    assert.ok(listed.rows.some((r) => r.description === "Google Workspace" && r.expense_date === first && r.amount_minor === 4500));
    const info = J(`select admin.expense_entry_info(${y}, ${Number(first.slice(5, 7))})`, AS.olivia);
    assert.ok(Object.values(info).some((v) => v.kind === "recurring" && v.vendor === "Google"));
  });

  it("a missed run catches up: every due entry is posted once, with its ORIGINAL date", () => {
    const first = nextDayOfMonth(5);
    const s = schedule({ description: "Catch-up subscription", vendor: "Example Host", amount: 2500, frequency: "monthly", first });
    const late = lib.occurrenceDate(first, "monthly", 3); // nobody ran the job for three months
    assert.equal(run(late).entries_posted, 4);
    assert.deepEqual(entries(s.id).map((e) => e.date), [0, 1, 2, 3].map((k) => lib.occurrenceDate(first, "monthly", k)));
    assert.equal(run(late).entries_posted, 0, "and the catch-up itself is safe to repeat");
    assert.equal(entries(s.id).length, 4);
    assert.equal(state(s.id).next_due, lib.occurrenceDate(first, "monthly", 4));
  });

  it("a QAR 500 yearly renewal: one entry on its date, and the next one a year later on the same month and day", () => {
    let [y, m, d] = [Number(today.slice(0, 4)) + 1, 3, 15];
    const first = `${y}-0${m}-${d}`;
    const s = schedule({ description: "Domain renewal", vendor: "Example Registrar", amount: 50000, frequency: "yearly", first });
    assert.equal(run(addDays(first, -1)).entries_posted, 0);
    assert.equal(run(first).entries_posted, 1);
    assert.deepEqual(entries(s.id).map((e) => [e.date, e.amount, e.kind]), [[first, 50000, "recurring"]]);
    assert.equal(state(s.id).next_due, `${y + 1}-03-15`);
    assert.equal(run(`${y + 1}-03-14`).entries_posted, 0);
    assert.equal(run(`${y + 1}-03-15`).entries_posted, 1);
    assert.deepEqual(entries(s.id).map((e) => e.date), [first, `${y + 1}-03-15`]);
  });

  it("a QAR 500 set-aside split over 12 months: 12 monthly entries labelled Set-aside that add up to exactly QAR 500.00, and no yearly entry", () => {
    const first = nextDayOfMonth(10);
    const s = schedule({ description: "Domain and hosting", vendor: "Example Host", amount: 50000, frequency: "monthly", first, mode: "split" });
    assert.equal(run(first).entries_posted, 1);
    assert.equal(run(lib.occurrenceDate(first, "monthly", 11)).entries_posted, 11);
    const rows = entries(s.id);
    assert.equal(rows.length, 12, "twelve monthly entries and nothing else");
    assert.equal(rows.reduce((sum, r) => sum + r.amount, 0), 50000, "they add up to exactly the yearly amount");
    assert.deepEqual(rows.map((r) => r.amount), [4167, 4167, 4167, 4167, 4167, 4167, 4167, 4167, 4166, 4166, 4166, 4166], "the rounding is spread in whole minor units");
    assert.ok(rows.every((r) => r.kind === "set_aside" && r.type === "other" && r.description === "Domain and hosting (Set-aside)"));
    assert.deepEqual(rows.map((r) => r.amount), lib.setAsideBreakdown(50000, first).map((r) => r.amountMinor), "the breakdown shown before saving is what is posted");
    assert.deepEqual(rows.map((r) => r.date), lib.setAsideBreakdown(50000, first).map((r) => r.date));
    // the schedule continues: the 13th entry starts the next cycle
    assert.equal(run(lib.occurrenceDate(first, "monthly", 12)).entries_posted, 1);
    assert.equal(entries(s.id)[12].amount, 4167);
    const info = J(`select admin.expense_entry_info(${Number(first.slice(0, 4))}, null)`, AS.olivia);
    assert.ok(Object.values(info).some((v) => v.kind === "set_aside"), "set-asides stay identifiable in the log");
    // a split amount that does not divide: 1 minor unit more in the first months, always summing to the yearly amount
    for (const yearly of [12, 13, 100, 99999, 50001, 123457]) {
      const parts = Array.from({ length: 12 }, (_, i) => Number(q(`select private.set_aside_amount(${yearly}, ${i})`, AS.superuser)));
      assert.equal(parts.reduce((a, b) => a + b, 0), yearly, `yearly ${yearly}`);
      assert.deepEqual(parts, Array.from({ length: 12 }, (_, i) => lib.setAsideAmount(yearly, i)), "the TypeScript preview and SQL agree");
    }
  });

  it("short months and leap years: the 31st becomes the month's last day and returns; 29 February becomes 28 February and returns in a leap year (SQL = TypeScript)", () => {
    const cases = [
      ["2030-01-31", "monthly", 0, "2030-01-31"], ["2030-01-31", "monthly", 1, "2030-02-28"], ["2030-01-31", "monthly", 2, "2030-03-31"], ["2030-01-31", "monthly", 3, "2030-04-30"],
      ["2031-12-31", "monthly", 2, "2032-02-29"], ["2032-01-31", "monthly", 1, "2032-02-29"], ["2030-01-30", "monthly", 1, "2030-02-28"], ["2030-01-29", "monthly", 13, "2031-02-28"],
      ["2032-02-29", "yearly", 0, "2032-02-29"], ["2032-02-29", "yearly", 1, "2033-02-28"], ["2032-02-29", "yearly", 3, "2035-02-28"], ["2032-02-29", "yearly", 4, "2036-02-29"],
      ["2030-03-15", "yearly", 5, "2035-03-15"], ["2030-11-30", "monthly", 3, "2031-02-28"], ["2030-11-30", "monthly", 14, "2032-01-30"],
    ];
    for (const [first, frequency, k, expected] of cases) {
      assert.equal(q(`select private.occurrence_date('${first}', '${frequency}', ${k})`, AS.superuser), expected, `SQL ${first} ${frequency} #${k}`);
      assert.equal(lib.occurrenceDate(first, frequency, k), expected, `TS ${first} ${frequency} #${k}`);
    }
    // through the real posting: a monthly schedule on the 31st
    const s = schedule({ description: "End of month charge", vendor: "Example Vendor", amount: 1000, frequency: "monthly", first: "2030-01-31" });
    run("2030-05-01");
    assert.deepEqual(entries(s.id).map((e) => e.date), ["2030-01-31", "2030-02-28", "2030-03-31", "2030-04-30"]);
    assert.deepEqual(entries(s.id).map((e) => e.occurrence), ["2030-01-31", "2030-02-28", "2030-03-31", "2030-04-30"]);
  });

  it("the database allows one entry per schedule and date; a removed entry is not posted again", () => {
    const first = nextDayOfMonth(20);
    const s = schedule({ description: "Unique charge", vendor: "Example Vendor", amount: 700, frequency: "monthly", first });
    run(first);
    const [row] = entries(s.id);
    const dup = refused(`select private.set_write_ctx(true); insert into private.business_expenses (id, expense_type, description, amount_minor, expense_date, schedule_id, occurrence_date, entry_kind)
                         values ('${uid()}', 'subscription', 'dup', 700, '${first}', '${s.id}', '${first}', 'recurring');`, AS.superuser);
    assert.match(dup, /business_expenses_schedule_occurrence_uq|duplicate key/);
    // the owner removes the generated entry: the date stays taken, so a later run does not bring it back
    const entryId = q(`select id from private.business_expenses where schedule_id = '${s.id}'`, AS.superuser);
    q(`select admin.delete_expense('${entryId}')`, AS.olivia);
    assert.equal(run(lib.occurrenceDate(first, "monthly", 0)).entries_posted, 0);
    assert.equal(n(`select count(*) from private.business_expenses where schedule_id = '${s.id}' and deleted_at is null`), 0);
    assert.equal(n(`select count(*) from private.business_expenses where schedule_id = '${s.id}'`), 1);
    assert.equal(row.amount, 700);
  });

  it("saving rules: a future first date is required (today and the past are refused), a retried save is one schedule, and only the owner may save, list or stop", () => {
    const base = { description: "Rules check", vendor: "Example Vendor", amount: 1000, frequency: "monthly" };
    for (const bad of [today, addDays(today, -3)]) {
      assert.match(refused(`select admin.add_recurring_expense('${uid()}', 'x', 'y', 100, 'monthly', '${bad}', 'fixed');`, AS.olivia), /first date must be in the future/);
    }
    refused(`select admin.add_recurring_expense('${uid()}', 'x', 'y', 100, 'weekly', '${addDays(today, 3)}', 'fixed');`, AS.olivia);
    refused(`select admin.add_recurring_expense('${uid()}', 'x', 'y', 0, 'monthly', '${addDays(today, 3)}', 'fixed');`, AS.olivia);
    refused(`select admin.add_recurring_expense('${uid()}', '', 'y', 100, 'monthly', '${addDays(today, 3)}', 'fixed');`, AS.olivia);
    refused(`select admin.add_recurring_expense('${uid()}', 'x', '', 100, 'monthly', '${addDays(today, 3)}', 'fixed');`, AS.olivia);
    assert.match(refused(`select admin.add_recurring_expense('${uid()}', 'x', 'y', 5000, 'yearly', '${addDays(today, 3)}', 'split');`, AS.olivia), /only be spread over 12 months on a monthly schedule/);
    const id = uid();
    const first = addDays(today, 9);
    const sql = `select admin.add_recurring_expense('${id}', 'Rules check', 'Example Vendor', 1000, 'monthly', '${first}', 'fixed')`;
    assert.equal(J(sql, AS.olivia).replayed, false);
    assert.equal(J(sql, AS.olivia).replayed, true);
    assert.equal(n(`select count(*) from private.recurring_expenses where id = '${id}'`), 1);
    assert.match(refused(`select admin.add_recurring_expense('${id}', 'Another thing', 'Example Vendor', 1000, 'monthly', '${first}', 'fixed');`, AS.olivia), /already used for a different schedule/);
    for (const who of [AS.sam, AS.alice, AS.anon]) {
      refused(`select admin.add_recurring_expense('${uid()}', 'x', 'y', 100, 'monthly', '${addDays(today, 3)}', 'fixed');`, who);
      refused(`select admin.list_recurring_expenses();`, who);
      refused(`select admin.stop_recurring_expense('${id}');`, who);
    }
    assert.equal(state(id).status, "active");
    assert.ok(base);
  });

  it("stopping: no later entry is ever posted, every posted entry and the audit trail stay, and stopping twice is harmless", () => {
    const first = nextDayOfMonth(12);
    const s = schedule({ description: "Stop me", vendor: "Example Vendor", amount: 3300, frequency: "monthly", first });
    run(lib.occurrenceDate(first, "monthly", 1)); // two entries are posted
    assert.equal(entries(s.id).length, 2);
    const before = totalExpenseRows();
    assert.equal(J(`select admin.stop_recurring_expense('${s.id}')`, AS.olivia).stopped, true);
    assert.equal(J(`select admin.stop_recurring_expense('${s.id}')`, AS.olivia).stopped, false);
    assert.equal(run(lib.occurrenceDate(first, "monthly", 9)).entries_posted, 0, "a run after the stop posts nothing, however late");
    assert.equal(totalExpenseRows(), before);
    assert.equal(entries(s.id).length, 2, "the posted entries are untouched");
    assert.equal(state(s.id).status, "stopped");
    assert.ok(!J("select admin.list_recurring_expenses()", AS.olivia).schedules.some((x) => x.id === s.id), "it leaves the active list");
    assert.ok(J("select admin.list_recurring_expenses()", AS.olivia).stopped_count >= 1);
    assert.equal(n(`select count(*) from private.audit_log where action = 'expense.schedule_stopped' and entity_id = '${s.id}'`), 1);
    assert.equal(n(`select count(*) from private.audit_log where action = 'expense.scheduled_entry_posted' and details ->> 'schedule_id' = '${s.id}'`), 2);
    // the other way round: a run that finished before the stop keeps what it posted, and nothing follows it
    const s2 = schedule({ description: "Run first", vendor: "Example Vendor", amount: 100, frequency: "monthly", first: nextDayOfMonth(13) });
    run(s2.next_due);
    q(`select admin.stop_recurring_expense('${s2.id}')`, AS.olivia);
    assert.equal(run(lib.occurrenceDate(s2.next_due, "monthly", 5)).entries_posted, 0);
    assert.equal(entries(s2.id).length, 1);
  });

  it("the run is all-or-nothing: if posting fails, no entry is kept and no schedule moves", () => {
    const first = nextDayOfMonth(14);
    const s = schedule({ description: "Atomic", vendor: "Example Vendor", amount: 900, frequency: "monthly", first });
    // a poisoned run: the run is asked to continue after a deliberate failure in the same transaction
    const r = db.cluster.psql(`begin;\n${AS.superuser}select private.post_due_recurring_expenses('${lib.occurrenceDate(first, "monthly", 2)}');\nselect 1/0;\ncommit;`);
    assert.equal(r.ok, false);
    assert.equal(entries(s.id).length, 0);
    assert.equal(state(s.id).next_due, first);
    assert.equal(state(s.id).next_index, 0);
    assert.equal(run(lib.occurrenceDate(first, "monthly", 2)).entries_posted, 3, "and the next run posts everything");
  });

  it("the job: not callable by a person or the Data API; the server's gateway connection needs its marker; with it, it posts what is due today (Qatar)", () => {
    for (const who of [AS.olivia, AS.sam, AS.alice, AS.anon, AS.service]) {
      refused(`select admin.run_recurring_expenses_job();`, who);
    }
    // the gateway role without the marker
    refused(`${GW}select admin.run_recurring_expenses_job();`, AS.superuser);
    // and with it
    const result = JSON.parse(q(`${GW}\nselect set_config('m1.system_job', 'recurring_expenses', true) as m \\gset\nselect admin.run_recurring_expenses_job()::text`, ""));
    assert.equal(result.today, today);
    assert.equal(typeof result.entries_posted, "number");
    // nothing about the job is exposed to the Data API roles
    const grants = q("select count(*) from information_schema.routine_privileges where specific_schema = 'admin' and routine_name = 'run_recurring_expenses_job' and grantee in ('anon', 'authenticated', 'service_role', 'PUBLIC')", AS.superuser);
    assert.equal(grants, "0");
    assert.equal(n("select count(*) from information_schema.routine_privileges where specific_schema = 'private' and routine_name = 'post_due_recurring_expenses' and grantee in ('anon', 'authenticated', 'service_role', 'PUBLIC')"), 0);
  });

  it("reporting is unchanged: generated entries count in the year's expense total by their date, like any expense", () => {
    const y = 2031;
    const s = schedule({ description: "Reported", vendor: "Example Vendor", amount: 1234, frequency: "monthly", first: `${y}-01-05` });
    const before = Number(q(`select admin.expense_total(${y})`, AS.olivia));
    run(`${y}-03-05`);
    assert.equal(Number(q(`select admin.expense_total(${y})`, AS.olivia)), before + 3 * 1234);
    assert.equal(entries(s.id).length, 3);
    assert.equal(J(`select admin.list_expenses(${y}, 2)`, AS.olivia).rows.filter((r) => r.description === "Reported").length, 1);
  });
});
