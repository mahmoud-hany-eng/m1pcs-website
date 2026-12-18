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
const { createElement } = require("react");
const { renderToStaticMarkup } = require("react-dom/server");

const lines = (out) => out.split("\n").filter((l) => l !== "");
const text = (html) => html.replace(/<[^>]+>/g, " ").replace(/&amp;/g, "&").replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/\s+/g, " ");
const tag = (html, testId) => new RegExp(`<[a-z]+[^>]*data-testid="${testId}"[^>]*>`).exec(html)?.[0] ?? null;

// The inner HTML of the element with this test id. A <div> is read up to ITS OWN closing tag (nested divs are balanced), so a section may contain other divs.
const innerHtml = (html, testId) => {
  const open = new RegExp(`<([a-z0-9]+)[^>]*data-testid="${testId}"[^>]*>`).exec(html);
  if (!open) return null;
  const tagName = open[1];
  if (tagName !== "div") {
    const m = new RegExp(`<${tagName}[^>]*data-testid="${testId}"[^>]*>([\\s\\S]*?)</${tagName}>`).exec(html);
    return m ? m[1] : null;
  }
  const re = /<(\/?)div\b[^>]*>/g;
  re.lastIndex = open.index + open[0].length;
  let depth = 1;
  for (let m = re.exec(html); m; m = re.exec(html)) {
    depth += m[1] ? -1 : 1;
    if (depth === 0) return html.slice(open.index + open[0].length, m.index);
  }
  return null;
};
const block = (html, testId) => innerHtml(html, testId);
const names = (html) => [...html.matchAll(/<(?:input|select)[^>]*name="([a-z_]+)"/g)].map((m) => m[1]);
const num = (v) => (v === null || v === undefined ? "null" : String(Number(v)));
const lit = (v) => (v === null || v === undefined ? "null" : `'${String(v).replaceAll("'", "''")}'`);

suite("the simplified screens, rendered with the database's own answers (PLAT-0013)", () => {
  let db;
  let ownerPerms;
  let orderPage;
  let newPage;
  let ordersPage;
  let timelineModel;
  let timelineView;
  let simpleForms;
  let adminForms;
  let linkedView;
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
    orderPricingContext: async (cid) => q(`select admin.order_pricing_context(${lit(cid)})::text`, who),
    orderCashback: async (oid) => q(`select admin.order_cashback(${lit(oid)})::text`, who),
    orderPaidNow: async (oid) => q(`select admin.order_paid_now(${lit(oid)})::text`, who),
    orderPackageLabels: async (oid) => q(`select admin.order_package_labels(${lit(oid)})::text`, who),
    orderTestMark: async () => ({ available: false, marked: false }),
    nextOrderRefPreview: async () => q(`select admin.next_order_ref_preview()::text`, who),
    orderPayLater: async (oid) => q(`select admin.order_paylater(${lit(oid)})::text`, who),
    listOrdersOverview: async (o) => q(`select admin.list_orders_overview(${lit(o.search)}, ${lit(o.status)}, ${num(o.year)}, ${num(o.month)}, ${lit(o.from)}::date, ${lit(o.to)}::date, ${lit(o.sort)}, ${o.page}, ${o.pageSize})::text`, who),
    financialReportNet: async (y, m) => q(`select admin.financial_report_net(${y ?? "null"}, ${m ?? "null"})::text`, who),
    financialReport: async (y, m) => q(`select admin.financial_report(${y ?? "null"}, ${m ?? "null"})::text`, who),
  });
  async function render(module, args, { who = AS.olivia, permissions = ownerPerms } = {}) {
    globalThis.__M1_STAFF__ = { staff: { email: "owner@example.test" }, permissions, api: apiFor(who) };
    return renderToStaticMarkup(await module.default(args));
  }
  const one = (script, who = AS.olivia) => (lines(db.commit(`${who}\\pset tuples_only on\n\\pset format unaligned\n${script}`)).pop() ?? "").trim();
  const from = (html, id) => text(html.slice(html.indexOf(`data-testid="${id}"`)));
  const orderHtml = (id) => render(orderPage, { params: Promise.resolve({ id }) });

  before(async () => {
    db = startDatabase({ schedule: "confirmed" });
    const dep = (total) => `(admin.preview_deposit(${total}) ->> 'amount_minor')::bigint`;
    ids.pc = one(`select admin.create_simple_order('${ID.custA}', 'whole_pc', 'Ryzen 7 9800X3D + RTX 5070 Ti Gaming PC', 3, 339000, 'pages-pc-1', ${dep(339000)});`);
    ids.part = one(`select admin.create_simple_order('${ID.custA}', 'component', 'Gigabyte RTX 5070 12GB', 1, 250000, 'pages-part-1', ${dep(250000)});`);
    const pk = (n) => one(`select id from public.order_packages where order_id='${ids.pc}' and position=${n};`, AS.superuser);
    // a new simplified order follows the current workflow: shipment updates open when it reaches Live Tracking (after the real deposit)
    one(`select admin.transition_order('${ids.pc}', 'awaiting_deposit');`);
    one(`select admin.record_payment('${ids.pc}', 'deposit', 84750, 'card', null, null, null, null, 'pg-dep-1', 0);`);
    for (const to of ["deposit_received", "order_confirmed", "live_tracking"]) one(`select admin.transition_order('${ids.pc}', '${to}');`);
    one(`select admin.update_order_package('${pk(1)}', 'AB-111', 'Aramex', 'shipped', 'Left the warehouse');`);
    one(`select admin.update_order_package('${pk(1)}', 'AB-111', 'Aramex', 'in_transit', 'Cleared customs');`);
    one(`select admin.add_order_cost_simple('${ids.pc}', gen_random_uuid(), 'Amazon US', 'RTX 5070 Ti', 250000);`);
    one(`select admin.record_paylater('${ids.pc}', 'fawran', 100000);`);
    ownerPerms = new Set(JSON.parse(read("select coalesce(jsonb_agg(p), '[]'::jsonb)::text from admin.my_permissions() p", AS.olivia)));
    orderPage = await import("../../src/app/admin/orders/[id]/page.tsx");
    newPage = await import("../../src/app/admin/orders/new/page.tsx");
    ordersPage = await import("../../src/app/admin/orders/page.tsx");
    timelineModel = await import("../../src/lib/workflow/timeline.ts");
    timelineView = await import("../../src/components/workflow/WorkflowTimeline.tsx");
    simpleForms = await import("../../src/components/admin/simple-forms.tsx");
    adminForms = await import("../../src/components/admin/forms.tsx");
    linkedView = await import("../../src/components/admin/linked-accounts.tsx");
  });
  after(() => db?.stop());

  it("the new-order form asks for the type, the description, the packages and the gross price, then the existing Pricing & Rewards (discount, points, live summary); no costs, vendor, payment, notes or dates", async () => {
    const html = await render(newPage, { searchParams: Promise.resolve({ customer: ID.custA }) });
    const asked = names(html).filter((n) => !["customer_id", "idempotency_key", "suggested_order_number"].includes(n));
    // PLAT-0019: the order number comes first, filled in with the next free number (read only: nothing is used up by showing it)
    assert.deepEqual(asked.slice(0, 5), ["order_number", "order_type", "description", "packages", "total"]);
    assert.match(html, /name="order_number"[^>]*value="26[0-9]{4,}"/);
    assert.match(html, /name="suggested_order_number"[^>]*value="26[0-9]{4,}"/);
    assert.ok(tag(html, "order-number-block"));
    assert.match(text(html), /Reset to automatic number/);
    assert.deepEqual(asked.slice(5), ["discount_mode", "expected_net_minor", "expected_deposit_minor"], "for the owner: the discount type; the screen's own figures travel with the form; the points box opens with its switch");
    assert.ok(tag(html, "simple-order-form"));
    const t = text(html);
    assert.match(t, /Gross selling price \(QAR\)/);
    assert.match(t, /Discount/);
    assert.match(t, /Redeem loyalty points/);
    assert.ok(tag(html, "pricing-rewards") && tag(html, "pricing-summary") && tag(html, "redeem-toggle"));
    assert.doesNotMatch(t, /Supplier|Vendor|Payment method|Notes|Delivery address|Date/i);
  });

  it("the order page shows the summary, four cards, the order's journey with its nested package tracking and two collapsed money buttons", async () => {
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
    assert.match(text(block(html, "card-outstanding")), /QAR 2,542\.50/, "3,390 less the 847.50 deposit; the 1,000 PayLater is not counted as received");
    assert.match(text(block(html, "card-outstanding")), /QAR 1,000\.00 PayLater awaiting settlement/);
    assert.match(text(block(html, "card-profit")), /Profit estimate.*QAR 890\.00.*Estimate: more costs may still come/);
    // both buttons, both panels closed; nothing of either is visible until chosen
    assert.ok(tag(html, "open-cost") && tag(html, "open-payment"));
    assert.match(tag(html, "costs-panel"), /hidden/);
    assert.match(tag(html, "payments-panel"), /hidden/);
    assert.ok(t.indexOf("Order progress") < t.indexOf("Add Cost"), "the order's journey, with its nested tracking, comes before the buttons");
  });

  it("packages: Live Tracking is one nested stage of the journey; Package 1 of 3, one package at a time, a connected timeline of the events staff entered (the latest first marked), no seven-stage route, and the compact form", async () => {
    const html = await orderHtml(ids.pc);
    // one stage of the main journey holds the packages
    const section = html.slice(html.indexOf('data-testid="live-tracking-section"'));
    assert.ok(section.length > 0, "Live Tracking is a nested stage");
    assert.equal([...html.matchAll(/data-testid="live-tracking-section"/g)].length, 1, "one nested section, not one per package");
    for (const n of [1, 2, 3]) assert.match(text(block(html, `package-tab-${n}`)), new RegExp(`Package ${n} of 3`));
    const start = html.indexOf('data-testid="package-timeline"');
    const panel1 = html.slice(start, html.indexOf('data-testid="package-timeline"', start + 10));
    assert.match(text(panel1), /Tracking number: AB-111/);
    assert.match(text(panel1), /Aramex/);
    // the events actually entered, in order, each with its time; the latest highlighted
    const events = [...panel1.matchAll(/data-testid="tracking-update"[^>]*>/g)].map((m) => m[0]);
    assert.equal(events.length, 2);
    assert.match(text(panel1), /Shipped.*Left the warehouse.*In transit.*Cleared customs/s);
    assert.match(events[1], /data-latest="true"/, "the newest is the highlighted one");
    assert.doesNotMatch(events[0], /data-latest="true"/);
    // nothing is invented: packages 2 and 3 have no events and say so
    assert.equal([...html.matchAll(/data-testid="package-empty"/g)].length, 2);
    // the earlier seven-stage route is gone
    assert.doesNotMatch(html, /data-testid="route-stage"|data-testid="route-current-mark"|package-history-toggle|View Full Tracking History/);
    // the order is in Live Tracking, so the compact form is available, with the fields the owner listed
    const form = block(html, "package-update-form");
    assert.ok(form, "the compact tracking form is on the page");
    assert.deepEqual([...new Set(names(form).filter((n) => !["order_id", "idempotency_key"].includes(n)))], ["contents", "package_id", "status", "tracking_number", "carrier", "location", "message", "share_present", "share_tracking"]);
    assert.match(text(form), /Add tracking update/);
    assert.match(text(from(html, "workflow-stage")), /Awaiting deposit/);
    assert.doesNotMatch(text(html), /Order received.*Awaiting deposit.*Deposit confirmed/s, "the journey starts at Awaiting deposit");
  });

  it("the order page by phase: before Live Tracking no tracking form; in Live Tracking the form, the in-transit guard and (owner only) the override; after it the history stays, the form is gone, and only the owner can add an audited correction", async () => {
    const sam = { who: AS.sam, permissions: new Set(JSON.parse(read("select coalesce(jsonb_agg(p), '[]'::jsonb)::text from admin.my_permissions() p", AS.sam))) };
    // before Live Tracking: a new order has no tracking form, says when it opens, and its journey starts at Awaiting deposit
    const fresh = one(`select admin.create_simple_order('${ID.custA}', 'component', 'Phase test part', 2, 120000, 'pages-phase-1', (admin.preview_deposit(120000) ->> 'amount_minor')::bigint);`);
    let html = await orderHtml(fresh);
    assert.equal(tag(html, "package-update-form"), null);
    assert.match(text(html), /Tracking updates open when the order reaches Live Tracking/);
    assert.doesNotMatch(text(from(html, "workflow-timeline")), /Order received/);
    // in Live Tracking: the form for the owner and for staff; the guard names how many packages are still on their way; only the owner can override
    const ph = one(`select admin.create_simple_order('${ID.custA}', 'whole_pc', 'Phase test PC', 3, 240000, 'pages-phase-2', (admin.preview_deposit(240000) ->> 'amount_minor')::bigint);`);
    const phPk = (n) => one(`select id from public.order_packages where order_id='${ph}' and position=${n};`, AS.superuser);
    one(`select admin.transition_order('${ph}', 'awaiting_deposit');`);
    one(`select admin.record_payment('${ph}', 'deposit', (select deposit_required_minor from public.orders where id='${ph}'), 'card', null, null, null, null, 'pg-dep-2', 0);`);
    for (const to of ["deposit_received", "order_confirmed", "live_tracking"]) one(`select admin.transition_order('${ph}', '${to}');`);
    one(`select admin.update_order_package('${phPk(1)}', 'PH-1', 'Aramex', 'shipped', 'Left the warehouse', 'Miami');`);
    html = await orderHtml(ph);
    assert.ok(tag(html, "package-update-form"));
    assert.match(text(from(html, "package-guard")), /3 packages have not arrived yet, so the order stays in Live Tracking/);
    assert.ok(/name="override_packages"/.test(html), "the owner sees the override");
    const staffHtml = await render(orderPage, { params: Promise.resolve({ id: ph }) }, sam);
    assert.ok(tag(staffHtml, "package-update-form"), "staff may add shipment updates");
    assert.ok(tag(staffHtml, "package-guard"));
    assert.doesNotMatch(staffHtml, /name="override_packages"/, "staff cannot override");
    // after Live Tracking: every package arrived, the order moved on
    for (const n of [1, 2, 3]) one(`select admin.update_order_package('${phPk(n)}', null, null, 'arrived_in_qatar', 'Arrived at the hub', 'Doha');`);
    one(`select admin.transition_order('${ph}', 'arrived_in_qatar');`);
    html = await orderHtml(ph);
    assert.equal(tag(html, "package-update-form"), null, "no normal update after Live Tracking");
    assert.equal(tag(html, "package-guard"), null);
    assert.match(text(from(html, "tracking-closed")), /Live Tracking has ended.*read-only/);
    assert.ok(tag(html, "package-correction-form"), "the owner can add an audited correction");
    assert.match(text(from(html, "package-correction-form")), /Reason for the correction/);
    const staffAfter = await render(orderPage, { params: Promise.resolve({ id: ph }) }, sam);
    assert.equal(tag(staffAfter, "package-correction-form"), null, "staff cannot");
    // and the whole history is still reachable inside the nested stage, with the events of every package
    assert.equal([...html.matchAll(/data-testid="live-tracking-section"/g)].length, 1);
    assert.match(text(from(html, "package-tab-1")), /Package 1 of 3/);
    assert.match(text(html), /Left the warehouse/);
    assert.equal([...html.matchAll(/data-testid="tracking-update"/g)].length, 4, "1 + 3 arrival events, every one kept");
    assert.doesNotMatch(html, /<details[^>]*data-testid="live-tracking-section"[^>]* open/, "after Live Tracking the stage is collapsed until asked for");
  });

  it("the test-order designation is one compact row, shown only where the database says it is available (the DEV test database, the owner, not an imported record), and marks the page when set", async () => {
    const draw = async (answer) => {
      globalThis.__M1_STAFF__ = { staff: { email: "owner@example.test" }, permissions: ownerPerms, api: { ...apiFor(AS.olivia), orderTestMark: async () => answer } };
      return renderToStaticMarkup(await orderPage.default({ params: Promise.resolve({ id: ids.pc }) }));
    };
    assert.equal(tag(await orderHtml(ids.pc), "test-order-toggle"), null, "not offered where the database does not offer it (operations, production)");
    let html = await draw({ available: false, marked: false });
    assert.equal(tag(html, "test-order-toggle"), null);
    html = await draw({ available: true, marked: false });
    assert.match(tag(html, "test-order-toggle"), /data-marked="false"/);
    assert.match(text(from(html, "test-order-toggle")), /not marked as a test order.*Mark as test order/);
    assert.doesNotMatch(text(html), /Test order Open/);
    html = await draw({ available: true, marked: true });
    assert.match(tag(html, "test-order-toggle"), /data-marked="true"/);
    assert.match(text(from(html, "test-order-toggle")), /can be deleted with its financial history.*Remove test mark/);
    assert.match(text(html), /Test order/);
    // staff without the owner permission never see it, whatever the database would say
    const sam = new Set(JSON.parse(read("select coalesce(jsonb_agg(p), '[]'::jsonb)::text from admin.my_permissions() p", AS.sam)));
    globalThis.__M1_STAFF__ = { staff: { email: "staff@example.test" }, permissions: sam, api: { ...apiFor(AS.sam), orderTestMark: async () => ({ available: true, marked: true }) } };
    assert.equal(tag(renderToStaticMarkup(await orderPage.default({ params: Promise.resolve({ id: ids.pc }) })), "test-order-toggle"), null);
  });

  it("PLAT-0016: no placeholder for missing tracking details (customer or staff), private details are marked for staff only, the form has the share checkbox, the claim code form names the customer, the linked-account section names the account", async () => {
    const stages = [{ code: "live_tracking", label: "Live Tracking", description: "", position: 1, shows_tracking: true }];
    const build = (shared, number, carrier) => timelineModel.buildWorkflowTimeline({ stages, status: { code: "live_tracking", label: "Live Tracking" }, events: [], packages: [{ id: "p1", position: 1, trackingNumber: number, carrier, shared, statusLabel: "Shipped", events: [] }] });
    const draw = (timeline, audience) => renderToStaticMarkup(timelineView.WorkflowTimeline({ timeline, formatTime: (i) => i, audience }));
    for (const audience of ["customer", "staff"]) {
      const none = draw(build(true, null, null), audience);
      assert.doesNotMatch(none, /No tracking number|data-testid="package-tracking-number"|data-testid="package-carrier"/, `${audience}: nothing is shown when nothing was entered`);
      assert.match(none, /data-testid="package-status"/, "the package status stays");
    }
    const link = draw(build(true, null, "https://track.example.test/ABC"), "customer");
    assert.match(link, /data-testid="package-carrier"/);
    assert.doesNotMatch(link, /Tracking number/, "a link alone shows no number row");
    assert.match(draw(build(true, "N-1", null), "customer"), /Tracking number: <span[^>]*>N-1/);
    // private details: the customer is never given them (the server sends none); staff see them marked
    const priv = draw(build(false, "N-2", "Aramex"), "staff");
    assert.match(priv, /data-testid="package-private"/);
    assert.doesNotMatch(draw(build(true, null, null), "staff"), /package-private/);
    // the form: the checkbox is unchecked for a private package and checked for a shared one
    const formHtml = (share) => renderToStaticMarkup(createElement(simpleForms.PackageUpdateCompactForm, { orderId: "o1", packages: [{ id: "p1", position: 1, share, trackingNumber: null, carrier: null, status: "ordered" }], mode: "live", canAddPackage: false }));
    assert.match(tag(formHtml(false), "share-tracking"), /^(?!.*checked)/);
    assert.match(tag(formHtml(true), "share-tracking"), /checked/);
    assert.match(text(formHtml(false)), /Share tracking details with customer/);
    // the claim code form says exactly who the code is for; the linked-account section names the account and the customer
    const claim = renderToStaticMarkup(createElement(adminForms.IssueClaimCodeForm, { customerId: "c1", customerName: "Alice Test", customerCode: "C2600001", phone: "+97455550001" }));
    assert.match(text(from(claim, "claim-code-recipient")), /Alice Test.*C2600001.*\+97455550001/);
    assert.match(claim, /24 hours/);
    const linked = renderToStaticMarkup(createElement(linkedView.LinkedAccounts, { accounts: [{ user_id: "u1", email: "alice.login@example.test", linked_at: "2026-12-01T10:00:00Z", linked_via: "claim_code" }, { user_id: "u2", email: "other@example.test", linked_at: "2026-12-02T10:00:00Z", linked_via: "admin" }], customerId: "c1", customerName: "Alice Test", customerCode: "C2600001", canUnlink: true, formatWhen: {} }));
    assert.equal([...linked.matchAll(/data-testid="linked-account"/g)].length, 2, "each account is shown separately");
    assert.match(text(linked), /alice\.login@example\.test.*Claim code/);
    assert.match(text(linked), /Unlink this account\?.*alice\.login@example\.test.*Alice Test.*C2600001.*Nothing is deleted/);
    assert.equal([...renderToStaticMarkup(createElement(linkedView.LinkedAccounts, { accounts: [{ user_id: "u1", email: "a@example.test", linked_at: "x", linked_via: "admin" }], customerId: "c1", customerName: "A", customerCode: null, canUnlink: false, formatWhen: {} })).matchAll(/unlink-account/g)].length, 0, "no button without the permission");
  });

  it("PLAT-0017: the owner's merge section shows the impact and the refusal reasons; the receipt panel has the kind and the 'Visible to customer' choice, and each file shows whether it is shared", async () => {
    const overview = {
      duplicates: [{ customer_id: "d1", full_name: "Dup Profile", customer_code: "C2600009", phone: "+97455550009", linked_via: "claim_code", merge_here: true, orders: 2, refunds: 1, points: 300, blockers: [] }],
      merges: [
        { merge_id: "m1", merged_at: "2026-12-10T10:00:00Z", status: "active", via: "claim_code", reversed_at: null, source: { customer_id: "s1", full_name: "Staff Made", customer_code: "C2600008", phone: "+97455550008" }, orders: 3, refunds: 0, points: 500, blockers: ["the points that came with the merge (500) have been partly used since, so they cannot be handed back"] },
        { merge_id: "m2", merged_at: "2026-12-09T10:00:00Z", status: "reversed", via: "owner_reconciliation", reversed_at: "2026-12-10T10:00:00Z", source: { customer_id: "s2", full_name: "Earlier", customer_code: null, phone: null }, orders: 1, refunds: 0, points: 0, blockers: [] },
      ],
    };
    const merges = renderToStaticMarkup(createElement((await import("../../src/components/admin/customer-merges.tsx")).CustomerMerges, { overview, customerId: "c1", customerName: "Primary Person", canAct: true, whens: {} }));
    const t = text(merges);
    assert.match(t, /Dup Profile.*2 orders.*1 refund.*300 points/);
    assert.match(t, /Merge these profiles\?.*Dup Profile.*merged into Primary Person.*2 orders.*archived/);
    assert.match(t, /Reverse this merge\?.*Staff Made.*immediately loses access.*no claim code is reused/);
    assert.match(t, /cannot be reversed safely: the points that came with the merge/);
    assert.match(t, /claim link to this profile is removed, never restored/);
    // the other direction (viewing the staff-created profile) offers no merge: profiles always merge INTO the one the customer created
    const wrongWay = renderToStaticMarkup(createElement((await import("../../src/components/admin/customer-merges.tsx")).CustomerMerges, { overview: { duplicates: [{ ...overview.duplicates[0], merge_here: false, blockers: ["this profile is not the one the customer created"] }], merges: [] }, customerId: "c1", customerName: "Staff Profile", canAct: true, whens: {} }));
    assert.doesNotMatch(wrongWay, /data-testid="merge-open"|data-testid="merge-dialog"/);
    assert.match(text(wrongWay), /To merge, open the profile the customer created/);
    assert.equal([...merges.matchAll(/data-testid="merge-open"/g)].length, 1);
    assert.equal([...merges.matchAll(/data-testid="reverse-open"/g)].length, 1, "only an active merge can be reversed");
    assert.match(merges, /<button[^>]*disabled[^>]*>Reverse merge|disabled=""[^>]*>[^<]*<[^>]*>?Reverse merge/s);
    const receipts = (await import("../../src/components/admin/receipts.tsx")).ReceiptsCell;
    const cell = renderToStaticMarkup(createElement(receipts, { orderId: "o1", orderRef: "261001", canManage: true, uploadKey: "k", view: "table", receipts: [{ id: "r1", file_name: "deposit.pdf", size_bytes: 1000, uploaded_at: "2026-12-10T10:00:00Z", category: "deposit_receipt", visible_to_customer: true }, { id: "r2", file_name: "supplier.pdf", size_bytes: 1000, uploaded_at: "2026-12-10T10:00:00Z", category: "supplier_invoice", visible_to_customer: false }] }));
    assert.match(cell, /data-testid="receipt-category"/);
    assert.match(cell, /data-testid="receipt-visible"/);
    assert.match(text(cell), /Visible to customer/);
    const shared = [...cell.matchAll(/data-testid="receipt-visibility" data-shared="(true|false)"/g)].map((m) => m[1]);
    assert.deepEqual(shared, ["true", "false"], "each file shows whether the customer can see it");
    assert.match(text(cell), /Deposit receipt · Visible to customer Make private/);
    assert.match(text(cell), /Supplier invoice \(private\) · Private Share with customer/);
  });

  it("the cost form has exactly a vendor (the seven), a description and an amount; the payment form a type, a method and an amount", async () => {
    const html = await orderHtml(ids.pc);
    const cost = block(html, "simple-cost-form");
    assert.deepEqual([...new Set(names(cost).filter((n) => !["order_id", "idempotency_key"].includes(n)))], ["entry_type", "vendor", "description", "amount"]);
    assert.match(text(cost), /Entry type.*Purchase Cost.*Cashback/, "two entry types: a purchase cost and cashback");
    assert.match(text(cost), /Add cost/);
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
    assert.match(payments, /Deposit Payment.*Card.*QAR 847\.50/);
    assert.match(payments, /PayLater.*Awaiting settlement.*Fawran Transfer.*QAR 1,000\.00/, payments);
  });

  it("the toggle is one piece of state, so both money sections can never be open together, and both forms stay mounted so nothing typed is lost", () => {
    const src = readFileSync(join(ROOT, "src/components/admin/simple-forms.tsx"), "utf8");
    assert.match(src, /useState<"cost" \| "payment" \| null>\(null\)/, "one state, closed at first");
    assert.match(src, /hidden=\{open !== "cost"\}/);
    assert.match(src, /hidden=\{open !== "payment"\}/);
  });

  it("an order created before the simplified form keeps its one-package representation of the earlier tracking (nothing is guessed), and has no new-workflow tracking form", async () => {
    const legacy = one("select id from public.orders where order_type is null order by created_at limit 1;", AS.superuser);
    const html = await orderHtml(legacy);
    assert.equal(tag(html, "package-tracker"), null);
    assert.match(text(html), /Package 1 of 1/);
    assert.equal(tag(html, "package-update-form"), null, "the compact form belongs to orders that have packages and are in Live Tracking");
  });

  it("a customer sees the packages of their own order nested in Live Tracking, with the events staff entered (location and time), tracking number and carrier, no staff name; and nobody else sees them", async () => {
    const rows = (sql) => q(`select coalesce(jsonb_agg(t), '[]'::jsonb)::text from (${sql}) t`, AS.alice);
    const packs = rows(`select id, order_id, position, status, created_at, updated_at, shared_tracking_number, shared_carrier from public.order_packages where order_id = '${ids.pc}' order by position`);
    assert.equal(packs.length, 3);
    const events = rows(`select id, package_id, status, message, location, created_at, event_kind from public.order_package_events where package_id in (select id from public.order_packages where order_id = '${ids.pc}') order by created_at, id`);
    assert.equal(events.length, 2);
    const stages = [{ code: "awaiting_deposit", label: "Awaiting deposit", description: "", position: 1, shows_tracking: false }, { code: "live_tracking", label: "Live Tracking", description: "", position: 2, shows_tracking: true }, { code: "arrived_in_qatar", label: "Order has arrived in Qatar", description: "", position: 3, shows_tracking: false }];
    const timeline = timelineModel.buildWorkflowTimeline({
      stages,
      status: { code: "live_tracking", label: "Live Tracking" },
      events: [],
      packages: packs.map((p) => ({ id: p.id, position: p.position, trackingNumber: p.shared_tracking_number, carrier: p.shared_carrier, statusLabel: p.status, events: events.filter((e) => e.package_id === p.id).map((e) => ({ id: e.id, title: e.status, message: e.message, location: e.location, created_at: e.created_at, kind: e.event_kind })) })),
    });
    const html = renderToStaticMarkup(timelineView.WorkflowTimeline({ timeline, formatTime: (iso) => iso, audience: "customer" }));
    const t = text(html);
    assert.match(t, /Package 1 of 3/);
    assert.match(t, /Cleared customs/);
    // a new package starts private: the customer's session is never sent its number or carrier, and the page shows no placeholder for them
    assert.doesNotMatch(t, /AB-111|Aramex|No tracking number/);
    assert.equal(packs[0].shared_tracking_number, null);
    // the owner shares package 1: the customer now sees it, and only that package
    one(`select admin.set_package_tracking_share('${packs[0].id}', true);`);
    const shared = rows(`select id, order_id, position, status, created_at, updated_at, shared_tracking_number, shared_carrier from public.order_packages where order_id = '${ids.pc}' order by position`);
    assert.deepEqual(shared.map((p) => p.shared_tracking_number), ["AB-111", null, null]);
    const sharedTimeline = timelineModel.buildWorkflowTimeline({ stages, status: { code: "live_tracking", label: "Live Tracking" }, events: [], packages: shared.map((p) => ({ id: p.id, position: p.position, trackingNumber: p.shared_tracking_number, carrier: p.shared_carrier, statusLabel: p.status, events: [] })) });
    assert.match(text(renderToStaticMarkup(timelineView.WorkflowTimeline({ timeline: sharedTimeline, formatTime: (iso) => iso, audience: "customer" }))), /Tracking number: AB-111.*Aramex/);
    assert.equal([...renderToStaticMarkup(timelineView.WorkflowTimeline({ timeline: sharedTimeline, formatTime: (iso) => iso, audience: "customer" })).matchAll(/data-testid="package-tracking-number"/g)].length, 1);
    assert.equal([...html.matchAll(/data-testid="live-tracking-section"/g)].length, 1);
    assert.doesNotMatch(html, /data-testid="route-stage"/);
    assert.doesNotMatch(t, /Owner \(test\)/);
    // Bob cannot read Alice's packages or their events
    assert.equal(q(`select count(*)::text::jsonb from public.order_packages where order_id = '${ids.pc}'`, AS.bob), 0);
    assert.equal(q(`select count(*)::text::jsonb from public.order_package_events where package_id = '${packs[0].id}'`, AS.bob), 0);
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
  it("cashback on the order page: purchase costs, cashback received and net direct costs; the cost card and the profit use the net; a removed entry stays in its history; the form has two entry types", async () => {
    one(`select admin.add_order_cashback('${ids.pc}', gen_random_uuid(), 'Amazon US', 'Amazon cashback', 12500);`);
    const gone = one(`select admin.add_order_cashback('${ids.pc}', gen_random_uuid(), 'Amazon Qatar', 'entered by mistake', 100);`);
    one(`select admin.void_order_cashback('${gone}', 1, 'entered by mistake');`);
    const html = await orderHtml(ids.pc);
    const t = text(html);
    assert.match(text(block(html, "card-costs")), /QAR 2,375\.00/, "2,500 purchases less 125 received cashback");
    assert.match(text(block(html, "card-costs")), /Net: QAR 2,500\.00 purchases − QAR 125\.00 cashback received/);
    assert.match(text(block(html, "card-profit")), /QAR 1,015\.00/, "3,390 less the NET direct cost of 2,375, as an estimate");
    assert.match(text(block(html, "card-outstanding")), /QAR 2,542\.50/, "what the customer owes is exactly as before");
    const section = from(html, "cashback-section");
    assert.match(section, /Cashback received/);
    assert.match(section, /Vendor Description Received Amount \(QAR\)/);
    assert.match(section, /Amazon US Amazon cashback .* QAR 125\.00/);
    assert.doesNotMatch(text(block(html, "cashback-section")).split("Purchase costs")[0], /entered by mistake/, "a removed entry is not in the live table");
    assert.match(text(block(html, "breakdown-purchase")), /QAR 2,500\.00/);
    assert.match(text(block(html, "breakdown-cashback")), /QAR 125\.00/);
    assert.match(text(block(html, "breakdown-net")), /QAR 2,375\.00/);
    assert.match(from(html, "cashback-history"), /Cashback history \(2\).*entered by mistake.*Removed by/s, "the removed entry, who removed it and when, stay visible");
    assert.ok(tag(html, "cashback-remove") || /data-testid="cashback-remove"/.test(html), "an owner can remove a cashback entry");
    assert.equal(tag(html, "cashback-exceeds"), null);
    const form = block(html, "simple-cost-form");
    assert.match(text(form), /Entry type.*Purchase Cost.*Cashback/);
    assert.ok(/value="cashback"/.test(form) && /value="purchase"/.test(form));
    // cashback is not a payment: the payments section is exactly as before
    assert.match(from(html, "payments-section"), /Deposit Payment.*Card.*QAR 847\.50/);
    assert.doesNotMatch(text(block(html, "payments-section")), /cashback/i);
    assert.doesNotMatch(t, /Expected cashback/i, "no expected-cashback state exists");
  });

  it("a role that may not read finance sees no cost, cashback or profit figure at all", async () => {
    const html = await render(orderPage, { params: Promise.resolve({ id: ids.pc }) }, { who: AS.sam, permissions: new Set(JSON.parse(read("select coalesce(jsonb_agg(p), '[]'::jsonb)::text from admin.my_permissions() p", AS.sam))) });
    assert.equal(tag(html, "cashback-section"), null);
    assert.equal(tag(html, "card-costs"), null);
    assert.equal(tag(html, "card-profit"), null);
    assert.doesNotMatch(text(html), /cashback/i);
  });
});
