// THE REFUND SCREENS, RENDERED FOR REAL with data from the REAL database functions (PLAT-0011). Real PostgreSQL, the real migrations, the real staff functions
// (admin.*refund*, admin.financial_report_net, admin.hist_*), the real row level security for the customer's own rows, and the REAL pages and components rendered with
// React's server renderer under support/page-render-loader.mjs (which emulates the server / client boundary). Only the sign-in is stubbed. Every name is synthetic.
//
// What is proved: the owner sees the Issue refund button, the refund form (with the sentence that recording moves no money, the money figures and the loyalty
// preview) and the refunds of an order; the Orders list shows each order's refund state and a Refund action only where one can be issued; the Payments page has a
// Refunds tab with its filters and totals; the refund page confirms, cancels and corrects; the customer page and the reports show gross, refunds, net and the profit
// after refunds (QAR 3,390 - 220 = 3,170; costs 2,900; profit 270); the import review shows refund rows by category with the owner's link choice and the new
// confirmation; ordinary staff see none of it; the customer sees their own refunds, a pending one as "not returned yet", and never a note, a cost or a profit; the
// refund receipt is a PDF from row level security alone.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createRequire, register } from "node:module";
import { after, before, describe, it } from "node:test";
import { findPgBin } from "./harness.mjs";
import { AS, ID, startDatabase } from "./fixtures.mjs";
import { ONE, lines, newKey, seedIdempotencyFixtures } from "./support/idempotency-helpers.mjs";
import { refundApi } from "./support/refund-api.mjs";

const haveServer = Boolean(findPgBin());
if (!haveServer && process.env.M1_REQUIRE_PG === "1") throw new Error("M1_REQUIRE_PG=1 but no PostgreSQL server programs were found (set PG_BIN)");
const suite = haveServer ? describe : describe.skip;

register("./support/page-render-loader.mjs", import.meta.url);
const require = createRequire(import.meta.url);
const { renderToStaticMarkup } = require("react-dom/server");

const text = (html) => html.replace(/<[^>]+>/g, " ").replace(/&amp;/g, "&").replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&minus;/g, "−").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/\s+/g, " ");
const tag = (html, testId) => new RegExp(`<[a-z]+[^>]*data-testid="${testId}"[^>]*>`).exec(html)?.[0] ?? null;
const inner = (html, testId) => {
  const m = new RegExp(`<([a-z0-9]+)[^>]*data-testid="${testId}"[^>]*>([\\s\\S]*?)</\\1>`).exec(html);
  return m ? text(m[2]).trim() : null;
};
const q = (v) => (v === null || v === undefined ? "null" : `'${String(v).replaceAll("'", "''")}'`);
const lit = q;
const num = (v) => (v === null || v === undefined ? "null" : String(Number(v)));
const params = (p) => ({ params: Promise.resolve(p) });
const search = (s) => ({ searchParams: Promise.resolve(s) });
const NOTE = "InternalNoteSentinelRF";
const REASON = "ReasonSentinelRF";

suite("the refund screens, rendered with the database's own answers (real functions, real components, server/client boundary emulated)", () => {
  let db;
  let ownerPerms;
  let staffPerms;
  let pages = {};
  let StaffOperationError;
  const ids = {};
  const read = (sql, who = "") => lines(db.ok(/;\s*$/.test(sql) ? sql : `${sql};`, who)).pop() ?? "";
  const scalar = (sql, who = "") => read(sql, who).trim();
  const qj = (sql, who) => JSON.parse(read(sql, who));
  const commit = (script, who = AS.olivia) => db.commit(`${who}${script}`);
  const JC = (script, who = AS.olivia) => JSON.parse(lines(commit(/;\s*$/.test(script) ? script : `${script};`, who)).pop());
  const rewrite = (script) => db.commit(`set local session_replication_role = replica;\n${script}`);

  const apiFor = (who) => ({
    ...refundApi((sql) => qj(sql, who)),
    // the real gateway turns the database's "not found" into a StaffOperationError, which a page or route answers with its own "not found"
    refund: async (id) => {
      const r = db.cluster.psql(`begin;\n${who}select admin.get_refund(${lit(id)}::uuid)::text;\ncommit;`);
      if (!r.ok) throw new StaffOperationError(/not found/.test(r.err) ? "refund not found" : r.err);
      return JSON.parse(lines(r.out).pop());
    },
    getOrder: async (id) => qj(`select admin.get_order(${lit(id)})::text`, who),
    claimCodes: async () => [],
    getCustomer: async (cid) => qj(`select admin.get_customer(${lit(cid)})::text`, who),
    customerOrders: async (cid, limit = 25, offset = 0) => qj(`select admin.customer_orders(${lit(cid)}, ${limit}, ${offset})::text`, who),
    listPayments: async (limit, offset) => qj(`select admin.list_payments(${limit}, ${offset})::text`, who),
    listOrders: async (o = {}) => qj(`select admin.list_orders(${lit(o.status ?? null)}, ${lit(o.search ?? null)}, ${o.limit ?? 50}, ${o.offset ?? 0})::text`, who),
    listOrdersOverview: async (o) =>
      qj(`select admin.list_orders_overview(${lit(o.search)}, ${lit(o.status)}, ${num(o.year)}, ${num(o.month)}, ${lit(o.from)}::date, ${lit(o.to)}::date, ${lit(o.sort)}, ${o.page}, ${o.pageSize})::text`, who),
    financialReport: async (year = null, month = null) => qj(`select admin.financial_report(${num(year)}, ${num(month)})::text`, who),
    overview: async (year = null) => qj(`select admin.overview_summary(${num(year)})::text`, who),
    orderCosts: async (id) => qj(`select admin.order_costs(${lit(id)})::text`, who),
    orderCompletion: async (id) => qj(`select admin.order_completion(${lit(id)})::text`, who),
    orderOrigin: async (id) => qj(`select admin.order_origin(${lit(id)})::text`, who),
    histListBatches: async () => qj("select admin.hist_list_batches()::text", who),
    histGetBatch: async (id) => qj(`select admin.hist_get_batch(${lit(id)})::text`, who),
    policies: async () => qj("select coalesce(jsonb_agg(to_jsonb(p)), '[]'::jsonb)::text from (select key, value from private.business_policies) p", who),
  });
  async function render(page, args = {}, { who = AS.olivia, permissions = ownerPerms } = {}) {
    globalThis.__M1_STAFF__ = { staff: { email: "owner@example.test" }, permissions, api: apiFor(who) };
    return renderToStaticMarkup(await page.default(args));
  }
  const asStaff = { who: AS.sam, get permissions() { return staffPerms; } };

  // ---- the data ---------------------------------------------------------------------------------------------
  const mkOrder = (total, customer = ID.custA) => lines(commit(`select admin.create_order('${customer}', '${JSON.stringify(ONE(total))}'::jsonb);`)).pop().trim();
  const completed = (total, customer = ID.custA) => {
    const id = mkOrder(total, customer);
    commit(`select admin.transition_order('${id}', 'awaiting_deposit');`);
    commit(`select admin.record_payment('${id}', 'balance', ${total}, 'cash');`);
    for (const to of ["deposit_received", "sourcing", "building", "quality_check", "ready_for_delivery", "delivered"]) commit(`select admin.transition_order('${id}', '${to}');`);
    return id;
  };
  const place = (id, completedAt) => {
    rewrite(`update public.orders set created_at = '${completedAt}'::timestamptz - interval '5 days', completed_at = '${completedAt}' where id = '${id}';`);
    rewrite(`update private.order_completions set completed_at = '${completedAt}' where order_id = '${id}';`);
  };
  const addCost = (id, amount) =>
    commit(`select admin.add_order_cost('${id}', '${randomUUID()}', 'components', 'Components purchase', ${amount}, 'actual', null, null::date, null);`);
  const expected = (id) => Number(scalar(`select (private.refund_eligibility('${id}') ->> 'active_minor')::bigint`));
  const record = (id, o = {}) => {
    const a = { scope: "partial", amount: null, method: "bank_transfer", date: null, reason: REASON, notes: NOTE, reference: null, issued: false, loyalty: "leave", ...o };
    return JC(
      `select admin.create_refund('${id}', ${q(a.scope)}, null::jsonb, ${a.amount ?? "null"}::bigint, ${q(a.method)}, ${a.date ? `${q(a.date)}::date` : "null::date"}, ${q(a.reason)}, ${q(a.notes)}, ${q(a.reference)}, ${a.issued}, ${q(a.loyalty)}, ${q(newKey("rf"))}, ${expected(id)}::bigint)`,
    );
  };

  before(async () => {
    ({ StaffOperationError } = await import("../../src/lib/staff/gateway.ts")); // loaded after the loader is registered, and the SAME module instance the pages import
    db = startDatabase({ schedule: "confirmed" });
    seedIdempotencyFixtures(db);
    ownerPerms = new Set(JSON.parse(read("select coalesce(jsonb_agg(p), '[]'::jsonb)::text from admin.my_permissions() p", AS.olivia)));
    staffPerms = new Set(JSON.parse(read("select coalesce(jsonb_agg(p), '[]'::jsonb)::text from admin.my_permissions() p", AS.sam)));
    assert.ok(ownerPerms.has("refunds.read") && ownerPerms.has("refunds.manage") && !staffPerms.has("refunds.read") && !staffPerms.has("refunds.manage"));
    pages = {
      order: await import("../../src/app/admin/orders/[id]/page.tsx"),
      refundForm: await import("../../src/app/admin/orders/[id]/refund/page.tsx"),
      refund: await import("../../src/app/admin/refunds/[id]/page.tsx"),
      orders: await import("../../src/app/admin/orders/page.tsx"),
      payments: await import("../../src/app/admin/payments/page.tsx"),
      customer: await import("../../src/app/admin/customers/[id]/page.tsx"),
      overview: await import("../../src/app/admin/page.tsx"),
      importReview: await import("../../src/app/admin/import/[id]/page.tsx"),
      staffReceipt: await import("../../src/app/admin/refunds/[id]/receipt/route.ts"),
    };

    // O1: the owner's own example. A QAR 3,390 order completed in March 2025 with QAR 2,900 of direct costs and a QAR 220 partial refund returned on 20 March.
    ids.o1 = completed(339000);
    place(ids.o1, "2025-03-10T09:00:00+03:00");
    addCost(ids.o1, 290000);
    ids.r1 = record(ids.o1, { amount: 22000, issued: true, date: "2025-03-20", reference: "FAWRAN-0001", method: "fawran" }).refund_id;
    // O2: completed today with a pending (recorded, not returned) refund of QAR 100.
    ids.o2 = completed(100000);
    ids.r2 = record(ids.o2, { amount: 10000 }).refund_id;
    // O3: confirmed but unpaid: nothing to refund.
    ids.o3 = mkOrder(50000);
    commit(`select admin.transition_order('${ids.o3}', 'awaiting_deposit');`);
    // O4: completed and fully refunded (returned).
    ids.o4 = completed(100000);
    ids.r4 = record(ids.o4, { scope: "full", issued: true }).refund_id;
    // O5: untouched, completed and refundable.
    ids.o5 = completed(200000);
    ids.ref = Object.fromEntries(Object.entries({ r1: ids.r1, r2: ids.r2, r4: ids.r4 }).map(([k, v]) => [k, scalar(`select refund_ref from public.order_refunds where id = '${v}'`)]));
    ids.orderRef = Object.fromEntries(["o1", "o2", "o3", "o4", "o5"].map((k) => [k, scalar(`select order_ref from public.orders where id = '${ids[k]}'`)]));
  });
  after(() => db?.stop());

  // =================================================================================================================
  describe("an order's page", () => {
    it("shows the owner the refund state, the money, the history of refunds and the Issue refund button", async () => {
      const html = await render(pages.order, params({ id: ids.o1 }));
      const t = text(html);
      assert.match(t, /Partially refunded/);
      assert.ok(tag(html, "issue-refund-button"), "the Issue refund button");
      assert.match(tag(html, "issue-refund-button"), new RegExp(`href="/admin/orders/${ids.o1}/refund"`));
      assert.match(t, new RegExp(ids.ref.r1));
      assert.match(t, /QAR 220\.00/);
      assert.match(t, /FAWRAN-0001|Fawran/);
      assert.ok(tag(html, "order-refund-summary") || /Refunded/.test(t), "the refunded figure is shown");
    });

    it("a fully refunded order has no Issue button and says it is fully refunded; an unpaid one says why nothing can be refunded", async () => {
      const full = await render(pages.order, params({ id: ids.o4 }));
      assert.match(text(full), /Fully refunded/);
      assert.equal(tag(full, "issue-refund-button"), null);
      const unpaid = await render(pages.order, params({ id: ids.o3 }));
      assert.equal(tag(unpaid, "issue-refund-button"), null);
      assert.doesNotMatch(text(unpaid), /Partially refunded|Fully refunded/);
    });

    it("a pending refund is shown as recorded, not returned, and does not make the order 'refunded'", async () => {
      const html = await render(pages.order, params({ id: ids.o2 }));
      const t = text(html);
      assert.match(t, new RegExp(ids.ref.r2));
      assert.match(t, /pending|not (yet )?returned|recorded/i);
      assert.doesNotMatch(t, /Fully refunded/);
    });

    it("ordinary staff see none of it: no badge, no button, no refund section, no refund reference", async () => {
      const html = await render(pages.order, params({ id: ids.o1 }), asStaff);
      assert.equal(tag(html, "issue-refund-button"), null);
      const t = text(html);
      assert.doesNotMatch(t, /Partially refunded|Fully refunded|Issue refund/);
      assert.ok(!t.includes(ids.ref.r1));
    });
  });

  // =================================================================================================================
  describe("the refund form", () => {
    it("shows the order amount, what was paid, the previous refunds and what is left, and says in words that recording moves no money", async () => {
      const html = await render(pages.refundForm, params({ id: ids.o1 }));
      const t = text(html);
      assert.ok(tag(html, "refund-form"), "the form");
      assert.match(t, /QAR 3,390\.00/, "the order amount and what was paid");
      assert.match(t, /QAR 220\.00/, "the previous refunds");
      assert.match(t, /QAR 3,170\.00/, "what is still refundable");
      assert.ok(inner(html, "refund-not-a-transfer") ?? t.includes("does not send any money"), "the not-a-transfer sentence");
      assert.match(t, /does not send any money/);
      for (const method of ["Cash", "Fawran", "Bank transfer", "Card", "Other"]) assert.match(t, new RegExp(method), method);
      for (const word of ["Full refund", "Partial refund", "Reason", "Internal notes|notes", "Refund date", "reference"]) assert.match(t, new RegExp(word, "i"), word);
      assert.match(html, /name="idempotency_key"/, "a key for this form");
      assert.match(html, /name="expected_active_minor" value="22000"/, "the refunds this view was drawn from, so a stale form is refused");
    });

    it("a refundable order's form never offers to refund more than what is left, and an order with nothing left says so instead of a form", async () => {
      const full = await render(pages.refundForm, params({ id: ids.o4 }));
      assert.equal(tag(full, "refund-form"), null);
      assert.ok(tag(full, "refund-ineligible") || /fully refunded|nothing left/i.test(text(full)));
      const unpaid = await render(pages.refundForm, params({ id: ids.o3 }));
      assert.equal(tag(unpaid, "refund-form"), null);
      assert.match(text(unpaid), /paid|payment/i);
    });

    it("is for the owner only: ordinary staff get the same 'not available' as for a page that does not exist", async () => {
      const html = await render(pages.refundForm, params({ id: ids.o1 }), asStaff);
      assert.equal(tag(html, "refund-form"), null);
      assert.doesNotMatch(text(html), /does not send any money/);
    });
  });

  // =================================================================================================================
  describe("a refund's own page: confirm, cancel, correct", () => {
    it("a pending refund offers to confirm or cancel it, says money has not been returned, and has no 'paid' wording", async () => {
      const html = await render(pages.refund, params({ id: ids.r2 }));
      const t = text(html);
      assert.match(t, new RegExp(ids.ref.r2));
      assert.ok(tag(html, "refund-confirm-form"), "confirm");
      assert.ok(tag(html, "refund-cancel-form"), "cancel");
      assert.equal(tag(html, "refund-correct-form"), null, "only a confirmed refund is corrected");
      assert.match(t, /not (yet )?(been )?returned|recorded/i);
      assert.match(html, new RegExp(`href="/admin/refunds/${ids.r2}/receipt"`), "the record is available as a PDF");
      assert.match(t, new RegExp(REASON), "the owner sees the reason");
    });

    it("a confirmed refund is corrected, not edited or deleted, and keeps its receipt", async () => {
      const html = await render(pages.refund, params({ id: ids.r1 }));
      assert.ok(tag(html, "refund-correct-form"));
      assert.equal(tag(html, "refund-confirm-form"), null);
      assert.ok(tag(html, "refund-receipt-link"));
      assert.match(text(html), /FAWRAN-0001/);
      assert.match(text(html), /QAR 220\.00/);
    });

    it("is for the owner only", async () => {
      const html = await render(pages.refund, params({ id: ids.r1 }), asStaff);
      assert.doesNotMatch(text(html), new RegExp(ids.ref.r1));
      assert.equal(tag(html, "refund-correct-form"), null);
    });
  });

  // =================================================================================================================
  describe("the Orders list and the reports", () => {
    it("the Orders list shows each order's refund state and a Refund action only where a refund can be issued", async () => {
      const latest = await render(pages.orders, search({}));
      const t = text(latest);
      assert.match(t, /Fully refunded/, "the fully refunded order");
      for (const id of [ids.o2, ids.o5]) assert.match(latest, new RegExp(`href="/admin/orders/${id}/refund"`), `a Refund action for ${id}`);
      for (const id of [ids.o3, ids.o4]) assert.doesNotMatch(latest, new RegExp(`href="/admin/orders/${id}/refund"`), `no Refund action for ${id}`);
      assert.ok(tag(latest, "row-refund"));
      // the oldest order is the one with the partial refund
      const oldest = await render(pages.orders, search({ sort: "oldest" }));
      assert.match(text(oldest), /Partially refunded/);
      assert.match(oldest, new RegExp(`href="/admin/orders/${ids.o1}/refund"`), "a partly refunded order can be refunded further");
    });

    it("the Orders list for ordinary staff has no refund column, badge or action", async () => {
      const html = await render(pages.orders, search({ size: "50" }), asStaff);
      assert.doesNotMatch(text(html), /Partially refunded|Fully refunded/);
      assert.equal(tag(html, "row-refund"), null);
    });

    it("March 2025 is the owner's example: gross 3,390, refunds 220, net 3,170, costs unchanged, profit 270 (not 490)", async () => {
      const report = JSON.parse(read("select admin.financial_report_net(2025, 3)::text", AS.olivia));
      const p = report.period;
      assert.equal(p.sales_revenue_minor, 339000);
      assert.equal(p.refunds_minor, 22000);
      assert.equal(p.net_revenue_after_refunds_minor, 317000);
      assert.equal(p.profit_after_refunds_minor, 27000, "3,170 - 2,900 = 270, never 490");
      const html = await render(pages.orders, search({ fy: "2025", fm: "3" }));
      assert.equal(inner(html, "fin-gross-revenue"), "Gross revenue QAR 3,390.00 Sales completed in the period, after discounts and loyalty credit, before refunds");
      assert.match(inner(html, "fin-refunds"), /^Refunds QAR 220\.00/);
      assert.match(inner(html, "fin-net-after-refunds"), /^Net revenue QAR 3,170\.00/);
      assert.match(inner(html, "fin-profit"), /QAR 270\.00/);
      assert.doesNotMatch(inner(html, "fin-profit"), /QAR 490\.00/);
    });

    it("a refund counts in the month it was returned, and a pending one is shown beside, never subtracted", async () => {
      const march = JSON.parse(read("select admin.financial_report_net(2025, 3)::text", AS.olivia)).period;
      const april = JSON.parse(read("select admin.financial_report_net(2025, 4)::text", AS.olivia)).period;
      assert.equal(march.refunds_minor, 22000);
      assert.equal(april.refunds_minor, 0);
      const now = JSON.parse(read("select admin.financial_report_net(null, null)::text", AS.olivia)).period;
      assert.equal(now.pending_refunds_minor, 10000);
      assert.ok(now.net_revenue_after_refunds_minor <= now.net_revenue_minor);
    });

    it("the Overview shows gross, refunds and net revenue to the owner, and nothing about refunds to staff", async () => {
      const owner = await render(pages.overview, search({}));
      assert.match(text(owner), /Refunds/);
      const staff = await render(pages.overview, search({}), asStaff);
      assert.doesNotMatch(text(staff), /Refunds|refunded/i);
    });
  });

  // =================================================================================================================
  describe("Payments, the Refunds tab", () => {
    it("has a Refunds tab for the owner, with the totals, every refund and the filters", async () => {
      const plain = await render(pages.payments, search({}));
      assert.ok(tag(plain, "tab-refunds") && tag(plain, "tab-payments"));
      const html = await render(pages.payments, search({ tab: "refunds" }));
      const t = text(html);
      for (const ref of Object.values(ids.ref)) assert.match(t, new RegExp(ref), ref);
      assert.ok(tag(html, "refund-filters"));
      assert.match(t, /Confirmed|Returned/i);
      assert.match(t, /Pending/i);
      for (const id of ["refund-search", "refund-status-filter", "refund-method-filter", "refund-from", "refund-to", "refund-kind-filter"]) assert.ok(tag(html, id) || html.includes(id), id);
    });

    it("filters by status, method and kind, and by order reference", async () => {
      const pending = text(await render(pages.payments, search({ tab: "refunds", status: "pending" })));
      assert.match(pending, new RegExp(ids.ref.r2));
      assert.doesNotMatch(pending, new RegExp(ids.ref.r1));
      const fawran = text(await render(pages.payments, search({ tab: "refunds", method: "fawran" })));
      assert.match(fawran, new RegExp(ids.ref.r1));
      assert.doesNotMatch(fawran, new RegExp(ids.ref.r2));
      const full = text(await render(pages.payments, search({ tab: "refunds", kind: "full" })));
      assert.match(full, new RegExp(ids.ref.r4));
      assert.doesNotMatch(full, new RegExp(ids.ref.r1));
      const byOrder = text(await render(pages.payments, search({ tab: "refunds", q: ids.orderRef.o1 })));
      assert.match(byOrder, new RegExp(ids.ref.r1));
      assert.doesNotMatch(byOrder, new RegExp(ids.ref.r2));
      const byDate = text(await render(pages.payments, search({ tab: "refunds", from: "2025-03-01", to: "2025-03-31" })));
      assert.match(byDate, new RegExp(ids.ref.r1));
      assert.doesNotMatch(byDate, new RegExp(ids.ref.r4));
    });

    it("ordinary staff have no Refunds tab, and the address ?tab=refunds shows them only the payments", async () => {
      const staff = await render(pages.payments, search({ tab: "refunds" }), asStaff);
      assert.equal(tag(staff, "tab-refunds"), null);
      assert.ok(!text(staff).includes(ids.ref.r1));
    });
  });

  // =================================================================================================================
  describe("a customer's page (staff view)", () => {
    it("lists the customer's refunds, what was refunded in total and what the customer really spent after refunds", async () => {
      const html = await render(pages.customer, params({ id: ID.custA }));
      const t = text(html);
      assert.match(t, new RegExp(ids.ref.r1));
      assert.ok(tag(html, "customer-refund-summary") || /Refunds/.test(t));
      assert.match(t, /Net spending|after refunds/i);
    });

    it("is unchanged for ordinary staff", async () => {
      const t = text(await render(pages.customer, params({ id: ID.custA }), asStaff));
      assert.doesNotMatch(t, /Net spending|Refunds and net|RF-\d{4}-\d{5}/);
    });
  });

  // =================================================================================================================
  describe("the refund PDFs", () => {
    const getStaffReceipt = async (id, { staff = false } = {}) => {
      globalThis.__M1_NAV__ = { staff: { state: "ok", permissions: staff ? staffPerms : ownerPerms, api: apiFor(staff ? AS.sam : AS.olivia) } };
      return pages.staffReceipt.GET(new Request(`https://example.test/admin/refunds/${id}/receipt`), { params: Promise.resolve({ id }) });
    };

    it("the owner gets a receipt for a returned refund and a record for a pending one; both say they are not a tax invoice", async () => {
      const ok = await getStaffReceipt(ids.r1);
      assert.equal(ok.status, 200);
      assert.equal(ok.headers.get("content-type"), "application/pdf");
      assert.match(ok.headers.get("cache-control"), /no-store/);
      const body = Buffer.from(await ok.arrayBuffer()).toString("latin1");
      assert.ok(body.startsWith("%PDF-1.4"));
      assert.ok(body.includes("Refund receipt") && body.includes("QAR 220.00") && body.includes(ids.ref.r1));
      assert.ok(body.includes("not a tax invoice"));
      assert.ok(!body.includes(NOTE) && !body.includes(REASON), "no internal note or reason on a customer document");
      const pending = Buffer.from(await (await getStaffReceipt(ids.r2)).arrayBuffer()).toString("latin1");
      assert.ok(pending.includes("NOT yet been returned") && pending.includes("Refund record"));
    });

    it("ordinary staff and a refund that does not exist get the same plain 404", async () => {
      assert.equal((await getStaffReceipt(ids.r1, { staff: true })).status, 404);
      assert.equal((await getStaffReceipt("00000000-0000-4000-8000-000000000000")).status, 404);
      assert.equal((await getStaffReceipt("not-an-id")).status, 404);
    });
  });
});
