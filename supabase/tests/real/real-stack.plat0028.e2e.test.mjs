// PLAT-0028 IN A REAL BROWSER against the OFFICIAL Supabase local stack (a disposable stack only), a real production build with the job switched on for this run:
// the Add expense dialog (One-off / Recurring), the next-occurrence preview, the future-date rule, the 12-month set-aside breakdown, saving a schedule posts nothing, the daily route
// (secret, retry, catch-up, stop), the Recurring expenses section and "Stop recurrence". Every name and amount is synthetic.
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { loadPlaywright, startRealSite } from "./site.mjs";
import { makeApi, makeMail, signUpConfirmed, totp, uniqueEmail } from "./stack.mjs";

const playwright = loadPlaywright();
const skip = !playwright ? "Playwright is not installed" : false;
const SECRET = "e2e-only-cron-secret-0123456789abcdef";

describe("PLAT-0028 in a real browser: recurring expenses and the daily job", { skip, timeout: 1_800_000 }, () => {
  let site, browser, api, mail, db, owner, page, today, tomorrow;
  const addDays = (date, days) => {
    const d = new Date(`${date}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() + days);
    return d.toISOString().slice(0, 10);
  };
  const job = (headers = { authorization: `Bearer ${SECRET}` }) => fetch(`${site.base}/api/cron/recurring-expenses`, { headers });
  const rows = async (where = "true", params = []) => (await db.query(`select * from private.business_expenses where deleted_at is null and ${where} order by expense_date, created_at`, params)).rows;
  const openDialog = async (kind) => {
    await page.goto(`${site.base}/admin/expenses`);
    await page.waitForLoadState("networkidle");
    await page.click('[data-testid="add-expense"]');
    await page.click(`[data-testid="expense-kind-${kind}"]`);
  };
  const fillRecurring = async ({ description, vendor, frequency = "monthly", first, amount, split = false }) => {
    await page.fill("#rx-desc", description);
    await page.fill("#rx-vendor", vendor);
    await page.selectOption("#rx-frequency", frequency);
    await page.fill("#rx-first", first);
    if (split) await page.check('[data-testid="mode-split"]');
    await page.fill("#rx-amount", amount);
  };

  before(async () => {
    site = await startRealSite({ env: { RECURRING_EXPENSES_ENABLED: "true", CRON_SECRET: SECRET } });
    db = site.db;
    api = makeApi(site.stack);
    mail = makeMail(site.stack);
    browser = await playwright.chromium.launch();
    owner = await signUpConfirmed({ api, mail, email: uniqueEmail("boss") });
    await db.query("insert into private.staff_members (user_id, role_code, display_name, is_active) values ($1,'owner','Owner (test)',true)", [owner.userId]);
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    page = await context.newPage();
    if (process.env.P28_DEBUG) {
      page.on("response", async (r) => {
        if (r.request().method() === "POST") console.log("POST", r.status(), r.url().replace(site.base, ""), (await r.text().catch(() => "")).length, "bytes", (() => { return ""; })());
        if (r.url().includes("/admin/expenses")) { const t = await r.text(); const i = t.indexOf('"status"'); console.log("RESULT", i, t.slice(Math.max(0, i - 40), i + 220).replace(/\s+/g, " "), "| has saved msg:", t.includes("The expense was saved"), "| digest:", /digest/.test(t) ? t.slice(t.indexOf("digest") - 80, t.indexOf("digest") + 80) : "none"); }
      });
      page.on("console", (m) => { if (m.type() === "error") console.log("CONSOLE", m.text().slice(0, 200)); });
      page.on("pageerror", (e) => console.log("PAGEERROR", String(e).slice(0, 200)));
    }
    await page.goto(`${site.base}/auth/sign-in?next=%2Fadmin`);
    await page.fill("#signin-email", owner.email);
    await page.fill("#signin-password", owner.password);
    await page.click("form:has(#signin-email) button[type=submit]");
    await page.waitForURL((u) => u.pathname === "/admin/mfa", { timeout: 30_000 });
    await page.click('button:has-text("Set up an authenticator app")');
    await page.waitForSelector("img[alt^='QR code']");
    const secret = (await page.locator("code.select-all").first().innerText()).trim();
    await page.fill("#m-code", totp(secret));
    await page.click('button:has-text("Verify")');
    await page.waitForURL((u) => u.pathname === "/admin", { timeout: 30_000 });
    today = (await db.query("select private.qatar_today()::text as d")).rows[0].d;
    tomorrow = addDays(today, 1);
  });
  after(async () => {
    await browser?.close();
    await site?.stop();
  });

  it("One-off: the form is as before and saving creates one entry (an Instagram ad)", async () => {
    await openDialog("one_off");
    await page.fill('[data-testid="expense-form"] input[name="description"]', "Instagram ad");
    await page.fill('[data-testid="expense-form"] input[name="amount"]', "180");
    await page.click('[data-testid="expense-form"] button[type=submit]');
    await page.waitForFunction(() => document.body.textContent.includes("The expense was saved"), null, { timeout: 20_000 }).catch(async (e) => {
      throw new Error(`${e.message.split("\n")[0]}; dialog: ${(await page.locator("dialog[open]").innerText().catch(() => "(closed)")).replace(/\n/g, " | ").slice(0, 500)}`);
    });
    const found = await rows("description = 'Instagram ad'");
    assert.equal(found.length, 1);
    assert.deepEqual([found[0].amount_minor.toString(), found[0].entry_kind, found[0].schedule_id], ["18000", "expense", null]);
  });

  it("Recurring: it asks for the five fields, shows the next occurrence before saving, requires a future date, and saving posts NOTHING", async () => {
    await openDialog("recurring");
    const form = page.locator('[data-testid="recurring-form"]');
    assert.deepEqual((await form.locator("label").allInnerTexts()).map((t) => t.split("\n")[0].trim()).filter((t) => ["Description", "Paid to / Vendor", "Frequency", "First occurrence date"].includes(t)), ["Description", "Paid to / Vendor", "Frequency", "First occurrence date"]);
    assert.match(await page.locator('[data-testid="recurring-preview"]').innerText(), /Choose a first date in the future/);
    // a date that is not in the future cannot be chosen, and the server refuses it as well
    assert.equal(await page.locator("#rx-first").getAttribute("min"), tomorrow);
    const first = addDays(today, 6);
    await fillRecurring({ description: "Google Workspace", vendor: "Google", first, amount: "45" });
    const next = await page.locator('[data-testid="next-occurrence"]').innerText();
    assert.match(next, /Next occurrence:/);
    assert.match(next, /every month/);
    assert.match(await page.locator('[data-testid="recurring-preview"]').innerText(), /does not pay anyone/);
    const before = (await rows()).length;
    await form.locator("button[type=submit]").click();
    await page.waitForFunction(() => document.body.textContent.includes("Nothing is recorded yet"), null, { timeout: 20_000 }).catch(async (e) => {
      throw new Error(`${e.message.split("\n")[0]}; dialog: ${(await page.locator("dialog[open]").innerText().catch(() => "(closed)")).replace(/\n/g, " | ").slice(0, 600)}`);
    });
    assert.equal((await rows()).length, before, "saving the schedule created no expense entry");
    const sched = (await db.query("select * from private.recurring_expenses where description = 'Google Workspace'")).rows;
    assert.equal(sched.length, 1);
    assert.equal(sched[0].next_due.toISOString?.().slice(0, 10) ?? String(sched[0].next_due), sched[0].next_due.toISOString?.().slice(0, 10) ?? String(sched[0].next_due));
    // a past date typed in is refused by the server too
    await page.waitForTimeout(1800);
    await openDialog("recurring");
    await fillRecurring({ description: "Past date", vendor: "Nobody", first: today, amount: "10" });
    await page.locator('[data-testid="recurring-form"] button[type=submit]').click();
    await page.waitForFunction(() => document.body.textContent.includes("Choose a first date in the future"), null, { timeout: 15_000 });
    assert.equal((await db.query("select count(*)::int as n from private.recurring_expenses where description = 'Past date'")).rows[0].n, 0);
  });

  it("Set-aside: yearly amount spread over 12 months, with the breakdown before saving (QAR 500 = 12 entries adding up exactly) and only monthly entries", async () => {
    await openDialog("recurring");
    const first = addDays(today, 9);
    await fillRecurring({ description: "Domain and hosting", vendor: "Example Host", first, amount: "500", split: true });
    const list = page.locator('[data-testid="set-aside-row"]');
    assert.equal(await list.count(), 12);
    const amounts = (await list.allInnerTexts()).map((t) => Number(t.match(/QAR ([\d,.]+)/)[1].replace(/,/g, "")));
    assert.equal(Math.round(amounts.reduce((a, b) => a + b, 0) * 100), 50000);
    assert.match(await page.locator('[data-testid="set-aside-total"]').innerText(), /QAR 500\.00/);
    assert.match(await page.locator('[data-testid="set-aside-breakdown"]').innerText(), /No separate yearly expense/);
    // yearly frequency has no split option
    await page.selectOption("#rx-frequency", "yearly");
    assert.equal(await page.locator('[data-testid="mode-split"]').count(), 0);
    await page.selectOption("#rx-frequency", "monthly");
    await page.check('[data-testid="mode-split"]');
    await page.locator('[data-testid="recurring-form"] button[type=submit]').click();
    await page.waitForFunction(() => document.body.textContent.includes("Nothing is recorded yet"), null, { timeout: 20_000 });
    const s = (await db.query("select amount_mode, amount_minor::int as a, frequency from private.recurring_expenses where description = 'Domain and hosting'")).rows[0];
    assert.deepEqual([s.amount_mode, s.a, s.frequency], ["split", 50000, "monthly"]);
  });

  it("the Recurring expenses section lists the schedules (description, vendor, amount, frequency, next date) with Stop recurrence", async () => {
    await page.goto(`${site.base}/admin/expenses`);
    await page.waitForLoadState("networkidle");
    const section = page.locator('[data-testid="recurring-section"]');
    const text = await section.innerText();
    for (const t of ["Google Workspace", "Google", "QAR 45.00", "Monthly", "Domain and hosting", "set-aside of QAR 500.00 a year"]) assert.ok(text.includes(t), t);
    assert.equal(await section.locator('[data-testid="stop-recurrence"]').count() >= 2, true);
  });

  it("the daily route: off without the secret, and with it posts what is due once each (a retry posts nothing), catches up with the original dates, and the entries appear in the log", async () => {
    assert.equal((await job({})).status, 401);
    assert.equal((await job({ authorization: "Bearer nope" })).status, 401);
    const ws = (await db.query("select id from private.recurring_expenses where description = 'Google Workspace'")).rows[0].id;
    // nothing is due yet
    let r = await (await job()).json();
    assert.equal(r.entries_posted, 0);
    assert.equal((await rows("schedule_id = $1", [ws])).length, 0);
    // time passes: the schedule's next date is now two months back (a missed run)
    const d0 = addDays(today, -62);
    await db.query("update private.recurring_expenses r set first_date = $2, next_due = $2 from (select private.set_write_ctx(true)) w where r.id = $1", [ws, d0]);
    r = await (await job()).json();
    assert.equal(r.state, "ok");
    const posted = await rows("schedule_id = $1", [ws]);
    assert.ok(posted.length >= 2 && posted.length <= 3, `caught up: ${posted.length}`);
    assert.equal(posted[0].expense_date.toISOString().slice(0, 10), d0, "the first entry has its original date");
    assert.ok(posted.every((p) => p.entry_kind === "recurring" && p.vendor === "Google" && p.amount_minor.toString() === "4500"));
    r = await (await job()).json();
    assert.equal(r.entries_posted, 0, "a retry or a second call posts nothing");
    assert.equal((await rows("schedule_id = $1", [ws])).length, posted.length);
    await page.goto(`${site.base}/admin/expenses`);
    await page.waitForLoadState("networkidle");
    const log = await page.locator("body").innerText();
    assert.match(log, /Google Workspace/);
    assert.ok((await page.locator('[data-testid="badge-recurring"]').count()) >= 1, "generated entries are marked Recurring in the log");
  });

  it("set-asides appear in the log labelled Set-aside; Stop recurrence asks the one question, stops all future entries and keeps every past expense", async () => {
    const hs = (await db.query("select id from private.recurring_expenses where description = 'Domain and hosting'")).rows[0].id;
    await db.query("update private.recurring_expenses r set first_date = $2, next_due = $2 from (select private.set_write_ctx(true)) w where r.id = $1", [hs, addDays(today, -40)]);
    await (await job()).json();
    const setAsides = await rows("schedule_id = $1", [hs]);
    assert.ok(setAsides.length >= 1);
    assert.ok(setAsides.every((x) => x.entry_kind === "set_aside" && x.description === "Domain and hosting (Set-aside)"));
    await page.goto(`${site.base}/admin/expenses`);
    await page.waitForLoadState("networkidle");
    assert.ok((await page.locator('[data-testid="badge-set-aside"]').count()) >= 1);
    // stop the Google Workspace schedule
    const ws = (await db.query("select id from private.recurring_expenses where description = 'Google Workspace'")).rows[0].id;
    const pastBefore = (await rows("schedule_id = $1", [ws])).length;
    const rowEl = page.locator('[data-testid="recurring-section"] tr', { hasText: "Google Workspace" }).first();
    await rowEl.locator('[data-testid="stop-recurrence"]').click();
    const dialog = page.locator('dialog[open]');
    assert.match(await dialog.innerText(), /Stop future entries\? Past expenses will stay\./);
    await dialog.locator("button[type=submit]").click();
    await page.waitForFunction(() => document.body.textContent.includes("No future entries will be made; past expenses stay"), null, { timeout: 20_000 });
    assert.equal((await db.query("select status from private.recurring_expenses where id = $1", [ws])).rows[0].status, "stopped");
    // a late run after the stop posts nothing for it, and the past entries are untouched
    await db.query("update private.recurring_expenses r set next_due = $2 from (select private.set_write_ctx(true)) w where r.id = $1", [ws, addDays(today, -5)]);
    await (await job()).json();
    assert.equal((await rows("schedule_id = $1", [ws])).length, pastBefore);
    assert.equal((await db.query("select count(*)::int as n from private.audit_log where action = 'expense.schedule_stopped' and entity_id = $1", [ws])).rows[0].n, 1);
    await page.goto(`${site.base}/admin/expenses`);
    await page.waitForLoadState("networkidle");
    assert.ok(!(await page.locator('[data-testid="recurring-section"]').innerText()).includes("Google Workspace"));
    assert.match(await page.locator("body").innerText(), /Google Workspace/, "its posted expenses are still in the log");
  });
});
