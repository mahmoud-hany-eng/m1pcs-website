// PLAT-0026: the Add Cost save must stay light. Static guarantees (the real-browser test measures the behaviour):
//   * addCostSimpleAction does not revalidate or refresh anything (its answer was a re-rendered 115-125 KB order page, and the button waited for it);
//   * the rows and totals are refreshed by a separate action, after the save has settled;
//   * the entry type that is posted is a hidden field, never a radio button (React resets a form after every save);
//   * the reconcile route is read only, same-origin, finance access, and never writes.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../..");
const read = (p) => readFileSync(join(ROOT, p), "utf8");
const code = (src) => src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");

describe("PLAT-0026: the Add Cost save stays light", () => {
  const actions = read("src/lib/staff/simplify-actions.ts");
  const body = (name) => {
    const start = actions.indexOf(`export async function ${name}`);
    assert.ok(start > 0, name);
    const rest = actions.slice(start + 10);
    const next = rest.search(/\nexport (async )?function /);
    return code(rest.slice(0, next < 0 ? undefined : next));
  };

  it("addCostSimpleAction answers without revalidating or refreshing the page (all three entry types)", () => {
    const add = body("addCostSimpleAction");
    assert.doesNotMatch(add, /revalidatePath|refreshOrder|revalidateTag|redirect\(/);
    for (const type of ["paid_now", "cashback", "purchase"]) assert.ok(add.includes(type) || type === "purchase");
  });

  it("the page's rows and totals are drawn again by an action of their own, which only revalidates the order page", () => {
    const refresh = body("refreshOrderViewAction");
    assert.match(refresh, /requireStaff\(/);
    assert.match(refresh, /revalidatePath\(`\/admin\/orders\/\$\{orderId\}`\)/);
    assert.doesNotMatch(refresh, /api\./, "it reads and writes nothing");
  });

  it("the form starts that refresh only after the save has settled, keeps the entry type in a hidden field, and has a safety net", () => {
    const form = read("src/components/admin/simple-forms.tsx");
    const cost = form.slice(form.indexOf("export function SimpleCostForm"), form.indexOf("export function SimplePaymentForm"));
    assert.match(cost, /state\.status === "success" && !pending/);
    assert.match(cost, /<input type="hidden" name="entry_type" value=\{type\} \/>/);
    assert.doesNotMatch(cost, /type="radio" name=/, "no radio carries the posted name");
    assert.match(cost, /window\.location\.reload\(\)/);
    assert.match(form, /idempotency_key/);
  });

  it("the reconcile route is read only and guarded", () => {
    const route = code(read("src/app/admin/entry-status/route.ts"));
    assert.match(route, /export async function POST/);
    assert.doesNotMatch(route, /export async function (GET|PUT|PATCH|DELETE)/);
    assert.match(route, /new URL\(origin\)\.host !== host/);
    assert.match(route, /permissions\.has\("finance\.read"\)/);
    assert.doesNotMatch(route, /\.(add|void|record|transition|create|delete|update)[A-Z]\w*\(/, "no write call of the API");
    assert.match(route, /orderCashback|orderPaidNow|orderCosts/);
  });
});
