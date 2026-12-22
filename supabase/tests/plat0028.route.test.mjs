// PLAT-0028: the daily job's HTTP door. It must be inert unless switched on, refuse everything without the secret, take no input, and the Vercel schedule must be one daily call to it.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { register } from "node:module";
import { fileURLToPath } from "node:url";
import { afterEach, describe, it } from "node:test";

register("./support/alias-loader.mjs", import.meta.url);
const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../..");
const { GET } = await import("../../src/app/api/cron/recurring-expenses/route.ts");

const KEYS = ["RECURRING_EXPENSES_ENABLED", "CRON_SECRET", "STAFF_GATEWAY_DATABASE_URL"];
const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
afterEach(() => {
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});
const call = (headers = {}) => GET(new Request("https://example.test/api/cron/recurring-expenses", { headers }));
const body = async (r) => JSON.parse(await r.text());

describe("PLAT-0028: the recurring-expense job's route", () => {
  it("is inert until it is switched on: with the switch, the secret or the database connection missing it answers 404 and does nothing", async () => {
    for (const env of [{}, { RECURRING_EXPENSES_ENABLED: "true" }, { CRON_SECRET: "s".repeat(24) }, { RECURRING_EXPENSES_ENABLED: "true", CRON_SECRET: "s".repeat(24) }, { RECURRING_EXPENSES_ENABLED: "yes", CRON_SECRET: "s".repeat(24), STAFF_GATEWAY_DATABASE_URL: "postgres://x" }]) {
      for (const k of KEYS) delete process.env[k];
      Object.assign(process.env, env);
      const r = await call({ authorization: `Bearer ${"s".repeat(24)}` });
      assert.equal(r.status, 404, JSON.stringify(env));
      assert.deepEqual(await body(r), { state: "off" });
    }
  });

  it("when on, a missing or wrong secret gets the same bare 401, and nothing reaches the database", async () => {
    for (const k of KEYS) delete process.env[k];
    Object.assign(process.env, { RECURRING_EXPENSES_ENABLED: "true", CRON_SECRET: "correct-secret-value-123456", STAFF_GATEWAY_DATABASE_URL: "postgres://127.0.0.1:1/none" });
    for (const headers of [{}, { authorization: "" }, { authorization: "Bearer wrong" }, { authorization: "correct-secret-value-123456" }, { authorization: "Bearer correct-secret-value-12345" }, { authorization: "Bearer correct-secret-value-1234567" }, { "x-cron-secret": "correct-secret-value-123456" }]) {
      const r = await call(headers);
      assert.equal(r.status, 401, JSON.stringify(headers));
      assert.deepEqual(await body(r), { state: "refused" });
      assert.equal(r.headers.get("cache-control"), "private, no-store");
    }
  });

  it("the route takes no input and has no way to name a date or a schedule; it is GET only; a failure answers 500 without detail", async () => {
    const src = readFileSync(join(ROOT, "src/app/api/cron/recurring-expenses/route.ts"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
    assert.doesNotMatch(src, /searchParams|request\.json|formData|new URL\(/);
    assert.doesNotMatch(src, /export async function (POST|PUT|PATCH|DELETE)/);
    for (const k of KEYS) delete process.env[k];
    Object.assign(process.env, { RECURRING_EXPENSES_ENABLED: "true", CRON_SECRET: "correct-secret-value-123456", STAFF_GATEWAY_DATABASE_URL: "postgres://127.0.0.1:1/none" });
    const r = await call({ authorization: "Bearer correct-secret-value-123456" });
    assert.equal(r.status, 500);
    assert.deepEqual(await body(r), { state: "failed" });
  });

  it("the schedule is ONE call a day to that route (Hobby-compatible), and production switches stay out of the repository", () => {
    const vercel = JSON.parse(readFileSync(join(ROOT, "vercel.json"), "utf8"));
    assert.deepEqual(vercel.crons, [{ path: "/api/cron/recurring-expenses", schedule: "0 21 * * *" }], "21:00 UTC is midnight in Qatar, once a day");
    const files = ["vercel.json", "README.md"].map((f) => readFileSync(join(ROOT, f), "utf8")).join("\n");
    assert.doesNotMatch(files, /CRON_SECRET\s*[=:]\s*['"]?[A-Za-z0-9]{16,}/, "no secret value in the repository");
  });

  it("the expense save actions answer without revalidating (the page is drawn again by a separate step after the save settled), and the stop is a single database call", () => {
    const actions = readFileSync(join(ROOT, "src/lib/staff/expense-actions.ts"), "utf8");
    const code = actions.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
    const first = code.indexOf("export async function refreshExpensesViewAction");
    assert.ok(first > 0);
    assert.doesNotMatch(code.slice(0, first), /revalidatePath\(|refresh\(\)/, "no save action revalidates");
    assert.match(code.slice(first), /revalidatePath\("\/admin\/expenses"\)/);
    const forms = readFileSync(join(ROOT, "src/components/admin/expense-forms.tsx"), "utf8");
    assert.match(forms, /state\.status === "success" && !pending/);
    assert.equal((forms.match(/useRefreshAfterSave\(state, pending\)/g) ?? []).length, 4, "the one-off form, the schedule form, the removal and the stop");
    const stop = code.slice(code.indexOf("export async function stopRecurringExpenseAction"));
    assert.equal((stop.match(/api\.stopRecurringExpense\(/g) ?? []).length, 1);
  });
});
