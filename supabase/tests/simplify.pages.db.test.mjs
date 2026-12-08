// PLAT-0013: the SIMPLIFIED SCREENS rendered for real (real PostgreSQL, real staff functions, real components, server/client boundary emulated; only the sign-in is stubbed):
// the new-order form, the order page (four cards, package selector, collapsed history, Add Cost / Add Payment with exactly their fields), the monthly report,
// and what a customer sees of packages. Clicking is not possible here (the staff dashboard needs a real second factor): the toggle is checked as markup (both panels
// closed, one state) and as source; the owner's checklist covers the clicking.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire, register } from "node:module";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { findPgBin } from "./harness.mjs";
import { AS, ID, startDatabase } from "./fixtures.mjs";
import { refundApi } from "./support/refund-api.mjs";
import { ROOT } from "./support/browser.mjs";

const haveServer = Boolean(findPgBin());
if (!haveServer && process.env.M1_REQUIRE_PG === "1") throw new Error("M1_REQUIRE_PG=1 but no PostgreSQL server programs were found (set PG_BIN)");
const suite = haveServer ? describe : describe.skip;

register("./support/page-render-loader.mjs", import.meta.url);
const require = createRequire(import.meta.url);
const { renderToStaticMarkup } = require("react-dom/server");

const lines = (out) => out.split("\n").filter((l) => l !== "");
const text = (html) => html.replace(/<[^>]+>/g, " ").replace(/&amp;/g, "&").replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/\s+/g, " ");
const tag = (html, testId) => new RegExp(`<[a-z]+[^>]*data-testid="${testId}"[^>]*>`).exec(html)?.[0] ?? null;
const block = (html, testId) => {
  const m = new RegExp(`<([a-z]+)[^>]*data-testid="${testId}"[^>]*>([\\s\\S]*?)</\\1>`).exec(html);
  return m ? m[2] : null;
};
const names = (html) => [...html.matchAll(/<(?:input|select)[^>]*name="([a-z_]+)"/g)].map((m) => m[1]);
const num = (v) => (v === null || v === undefined ? "null" : String(Number(v)));
const lit = (v) => (v === null || v === undefined ? "null" : `'${String(v).replaceAll("'", "''")}'`);

suite("the simplified screens, rendered with the database's own answers (PLAT-0013)", () => {
  let db;
  let ownerPerms;
  let orderPage;
  let newPage;
  let ordersPage;
  let packagesPanel;
  let ids = {};
  const read = (sql, who = "") => lines(db.ok(/;\s*$/.test(sql) ? sql : `${sql};`, who)).pop() ?? "";
  const q = (sql, who) => JSON.parse(read(sql, who));
  const apiFor = (who) => ({
    ...refundApi((sql) => q(sql, who)),
    getOrder: async (id) => q(`select admin.get_order(${lit(id)})::text`, who),
    getCustomer: async (cid) => q(`select admin.get_customer(${lit(cid)})::text`, who),
    searchCustomers: async () => [],
    orderCosts: async (oid) => q(`select admin.order_costs(${lit(oid)})::text`, who),
    orderCompletion: async (oid) => q(`select admin.order_completion(${lit(oid)})::text`, who),
    orderOrigin: async (oid) => q(`select admin.order_origin(${lit(oid)})::text`, who),
    orderPackages: async (oid) => q(`select admin.order_packages(${lit(oid)})::text`, who),
    orderCostVendors: async (oid) => q(`select admin.order_cost_vendors(${lit(oid)})::text`, who),
    orderPayLater: async (oid) => q(`select admin.order_paylater(${lit(oid)})::text`, who),
    listOrdersOverview: async (o) => q(`select admin.list_orders_overview(${lit(o.search)}, ${lit(o.status)}, ${num(o.year)}, ${num(o.month)}, ${lit(o.from)}::date, ${lit(o.to)}::date, ${lit(o.sort)}, ${o.page}, ${o.pageSize})::text`, who),
    financialReportNet: async (y, m) => q(`select admin.financial_report_net(${y ?? "null"}, ${m ?? "null"})::text`, who),
    financialReport: async (y, m) => q(`select admin.financial_report(${y ?? "null"}, ${m ?? "null"})::text`, who),
  });
  async function render(module, args, { who = AS.olivia, permissions = ownerPerms } = {}) {
    globalThis.__M1_STAFF__ = { staff: { email: "owner@example.test" }, permissions, api: apiFor(who) };
    return renderToStaticMarkup(await module.default(args));
  }
  const one = (script, who = AS.olivia) => lines(db.commit(`${who}\\pset tuples_only on\n\\pset format unaligned\n${script}`)).pop().trim();
  const from = (html, id) => text(html.slice(html.indexOf(`data-testid="${id}"`)));
  const orderHtml = (id) => render(orderPage, { params: Promise.resolve({ id }) });

  before(async () => {
    db = startDatabase({ schedule: "confirmed" });
    const dep = (total) => `(admin.preview_deposit(${total}) ->> 'amount_minor')::bigint`;
    ids.pc = one(`select admin.create_simple_order('${ID.custA}', 'whole_pc', 'Ryzen 7 9800X3D + RTX 5070 Ti Gaming PC', 3, 339000, 'pages-pc-1', ${dep(339000)});`);
    ids.part = one(`select admin.create_simple_order('${ID.custA}', 'component', 'Gigabyte RTX 5070 12GB', 1, 250000, 'pages-part-1', ${dep(250000)});`);
    const pk = (n) => one(`select id from public.order_packages where order_id='${ids.pc}' and position=${n};`, AS.superuser);
    one(`select admin.update_order_package('${pk(1)}', 'AB-111', 'Aramex', 'shipped', 'Left the warehouse');`);
    one(`select admin.update_order_package('${pk(1)}', 'AB-111', 'Aramex', 'in_transit', 'Cleared customs');`);
    one(`select admin.add_order_cost_simple('${ids.pc}', gen_random_uuid(), 'Amazon US', 'RTX 5070 Ti', 250000);`);
    one(`select admin.record_payment('${ids.pc}', 'deposit', 50000, 'card', null, null, null, null, 'pg-dep-1', 0);`);
    one(`select admin.record_paylater('${ids.pc}', 'fawran', 100000);`);
    ownerPerms = new Set(JSON.parse(read("select coalesce(jsonb_agg(p), '[]'::jsonb)::text from admin.my_permissions() p", AS.olivia)));
    orderPage = await import("../../src/app/admin/orders/[id]/page.tsx");
    newPage = await import("../../src/app/admin/orders/new/page.tsx");
    ordersPage = await import("../../src/app/admin/orders/page.tsx");
    packagesPanel = await import("../../src/components/account/PackagesPanel.tsx");
  });
  after(() => db?.stop());

  it("the new-order form asks for exactly the type, the description, the packages and the total price", async () => {
    const html = await render(newPage, { searchParams: Promise.resolve({ customer: ID.custA }) });
    assert.deepEqual(names(html).filter((n) => !["customer_id", "idempotency_key"].includes(n)), ["order_type", "description", "packages", "total"]);
    assert.ok(tag(html, "simple-order-form"));
  });

  it("the order page shows the summary, four cards, package tracking and two collapsed money buttons", async () => {
    const html = await orderHtml(ids.pc);
    const t = text(html);
    assert.match(t, /Whole PC Order/);
    assert.match(t, /Ryzen 7 9800X3D \+ RTX 5070 Ti Gaming PC/);
    assert.match(t, /Alice Test/);
    const cards = block(html, "order-money");
    assert.ok(cards);
    for (const id of ["card-value", "card-costs", "card-outstanding", "card-profit"]) assert.ok(tag(html, id), id);
    assert.match(text(block(html, "card-value")), /QAR 3,390\.00/);
    assert.match(text(block(html, "card-costs")), /QAR 2,500\.00/);
    assert.match(text(block(html, "card-outstanding")), /QAR 2,890\.00/, "3,390 less the 500 deposit; the 1,000 PayLater is not counted as received");
    assert.match(text(block(html, "card-outstanding")), /QAR 1,000\.00 PayLater awaiting settlement/);
    assert.match(text(block(html, "card-profit")), /Profit estimate.*QAR 890\.00.*Estimate: more costs may still come/);
    // both buttons, both panels closed; nothing of either is visible until chosen
    assert.ok(tag(html, "open-cost") && tag(html, "open-payment"));
    assert.match(tag(html, "costs-panel"), /hidden/);
    assert.match(tag(html, "payments-panel"), /hidden/);
    assert.ok(t.indexOf("Package tracking") < t.indexOf("Add Cost"), "tracking comes before the buttons");
  });

  it("packages: Package 1 of 3, one panel at a time, the latest update only, and the full history collapsed", async () => {
    const html = await orderHtml(ids.pc);
    for (const n of [1, 2, 3]) assert.match(text(block(html, `package-tab-${n}`)), new RegExp(`Package ${n} of 3`));
    const panel = text(block(html, "package-panel"));
    assert.match(panel, /In transit/);
    assert.match(panel, /Tracking number: AB-111 · Aramex/);
    assert.match(text(block(html, "package-latest")), /Cleared customs/);
    assert.ok(tag(html, "package-history-toggle"), "a button for the full history");
    assert.equal(tag(html, "package-history"), null, "the history is not shown until asked for");
    assert.doesNotMatch(panel, /Left the warehouse/, "only the latest update is shown by default");
    assert.ok(tag(html, "update-package"), "an obvious, compact way to update the package");
  });

  it("the cost form has exactly a vendor (the seven), a description and an amount; the payment form a type, a method and an amount", async () => {
    const html = await orderHtml(ids.pc);
    const cost = block(html, "simple-cost-form");
    assert.deepEqual(names(cost).filter((n) => !["order_id", "idempotency_key"].includes(n)), ["vendor", "description", "amount"]);
    const vendors = [...cost.matchAll(/<option value="([^"]+)"/g)].map((m) => m[1]).filter(Boolean);
    assert.deepEqual(vendors, ["Store974", "ABBASMA Store", "PCbuilder Qatar", "Amazon US", "Amazon Qatar", "Best Buy", "Aramex"]);
    const pay = block(html, "simple-payment-form");
    assert.deepEqual(names(pay).filter((n) => !["order_id", "idempotency_key", "expected_paid_minor"].includes(n)), ["payment_type", "method", "amount"]);
    assert.match(text(pay), /Deposit Payment.*Finalized Payment.*PayLater/);
    assert.match(text(pay), /Cash.*Card.*Fawran Transfer/);
    // the tables show the three columns, and a PayLater approval is marked as awaiting settlement
    const costs = from(html, "costs-section");
    assert.match(costs, /Vendor Description Amount \(QAR\)/);
    assert.match(costs, /Amazon US RTX 5070 Ti QAR 2,500\.00/);
    const payments = from(html, "payments-section");
    assert.match(payments, /Payment type Payment method Amount \(QAR\)/);
    assert.match(payments, /Deposit Payment.*Card.*QAR 500\.00/);
    assert.match(payments, /PayLater.*Awaiting settlement.*Fawran Transfer.*QAR 1,000\.00/, payments);
  });

  it("the toggle is one piece of state, so both money sections can never be open together, and both forms stay mounted so nothing typed is lost", () => {
    const src = readFileSync(join(ROOT, "src/components/admin/simple-forms.tsx"), "utf8");
    assert.match(src, /useState<"cost" \| "payment" \| null>\(null\)/, "one state, closed at first");
    assert.match(src, /hidden=\{open !== "cost"\}/);
    assert.match(src, /hidden=\{open !== "payment"\}/);
  });

  it("an order created before the simplified form keeps its one-package representation of the earlier tracking (nothing is guessed)", async () => {
    const legacy = one("select id from public.orders where order_type is null order by created_at limit 1;", AS.superuser);
    const html = await orderHtml(legacy);
    assert.equal(tag(html, "package-tracker"), null);
    assert.match(text(html), /Package 1 of 1/);
  });

  it("a customer sees the packages of their own order, with the latest update and the history collapsed, and no staff name", async () => {
    const rows = (sql) => q(`select coalesce(jsonb_agg(t), '[]'::jsonb)::text from (${sql}) t`, AS.alice);
    const packs = rows(`select * from public.order_packages where order_id = '${ids.pc}' order by position`);
    assert.equal(packs.length, 3);
    const first = packs[0];
    const events = rows(`select id, package_id, status, message, created_at from public.order_package_events where package_id = '${first.id}' order by created_at desc, id desc`);
    const html = renderToStaticMarkup(packagesPanel.PackagesPanel({ packages: packs.map((pack) => ({ pack, events: pack.id === first.id ? events : [] })) }));
    const t = text(html);
    assert.match(t, /Package 1 of 3/);
    assert.match(t, /In transit/);
    assert.match(t, /Cleared customs/);
    assert.match(t, /View full tracking history/);
    assert.doesNotMatch(t, /Owner \(test\)/);
    // Bob cannot read Alice's packages
    assert.equal(q(`select count(*)::text::jsonb from public.order_packages where order_id = '${ids.pc}'`, AS.bob), 0);
  });

  it("the Orders page's report shows Net Revenue, Total Costs, Net Profit, twelve months and the annual total", async () => {
    db.commit(`${AS.olivia}select admin.transition_order('${ids.part}', 'cancelled', 'not needed');`);
    const html = await render(ordersPage, { searchParams: Promise.resolve({}) });
    assert.ok(tag(html, "sfin-figures"), "the three figures");
    assert.match(from(html, "sfin-figures"), /Net Revenue.*Total Costs.*Net Profit/);
    for (let m = 1; m <= 12; m++) assert.ok(tag(html, `sfin-month-${m}`), `month ${m}`);
    assert.ok(tag(html, "sfin-total"));
    assert.match(from(html, "sfin-months"), /Month Revenue Costs Profit Profit Margin \(%\)/);
    assert.doesNotMatch(from(html, "sfin-figures").slice(0, 160), /Gross|Refunds|Pending/, "no extra primary cards");
  });
});
