// THE RECOVERABLE PRODUCT COST ON THE SCREENS (PLAT-0011 cost recovery), rendered for real with data from the REAL database functions. Real PostgreSQL, the real
// migrations, the real staff functions and the REAL pages and components rendered with React's server renderer under support/page-render-loader.mjs. Only the sign-in
// is stubbed. Every name is synthetic.
//
// What is proved: the refund form carries the "Recoverable product cost (QAR)" field (empty, never filled in), with the sentence about zero, the order's recorded cost
// and what is still recoverable, and the no-restock sentence; the refund page shows the recovery (Not stated is never QAR 0.00), the figures of the order and the forms to
// confirm or correct it; the order, the customer, the Refunds tab and the reports show the same figures; the import review shows each refund row's decision and the
// totals; ordinary staff see none of it; and a customer's own page and receipt never carry a cost or a recovery.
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
/** The text of a whole block (a tag and everything nested in it), found by its test id. */
const block = (html, testId) => {
  const start = new RegExp(`<([a-z0-9]+)[^>]*data-testid="${testId}"[^>]*>`).exec(html);
  if (!start) return null;
  const name = start[1];
  const open = new RegExp(`<${name}[\\s>]`, "g");
  const close = new RegExp(`</${name}>`, "g");
  let depth = 1;
  let pos = start.index + start[0].length;
  while (depth > 0) {
    open.lastIndex = pos;
    close.lastIndex = pos;
    const o = open.exec(html);
    const c = close.exec(html);
    if (!c) return text(html.slice(start.index));
    if (o && o.index < c.index) {
      depth += 1;
      pos = o.index + o[0].length;
    } else {
      depth -= 1;
      pos = c.index + c[0].length;
    }
  }
  return text(html.slice(start.index, pos)).trim();
};
const q = (v) => (v === null || v === undefined ? "null" : `'${String(v).replaceAll("'", "''")}'`);
const lit = q;
const num = (v) => (v === null || v === undefined ? "null" : String(Number(v)));
const params = (p) => ({ params: Promise.resolve(p) });
const search = (s) => ({ searchParams: Promise.resolve(s) });
const NOTE = "InternalNoteSentinelRF";
const REASON = "ReasonSentinelRF";

suite("the recoverable product cost on the screens, rendered with the database's own answers (real functions, real components)", () => {
  let db;
  let ownerPerms;
  let staffPerms;
  let pages = {};
  let StaffOperationError;
  let lib;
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
    customerAccounts: async () => [],
    customerMergeOverview: async () => ({ duplicates: [], merges: [] }),
    getCustomer: async (cid) => qj(`select admin.get_customer(${lit(cid)})::text`, who),
    customerOrders: async (cid, limit = 25, offset = 0) => qj(`select admin.customer_orders(${lit(cid)}, ${limit}, ${offset})::text`, who),
    listPayments: async (limit, offset) => qj(`select admin.list_payments(${limit}, ${offset})::text`, who),
    listOrders: async (o = {}) => qj(`select admin.list_orders(${lit(o.status ?? null)}, ${lit(o.search ?? null)}, ${o.limit ?? 50}, ${o.offset ?? 0})::text`, who),
    listOrdersOverview: async (o) =>
      qj(`select admin.list_orders_overview(${lit(o.search)}, ${lit(o.status)}, ${num(o.year)}, ${num(o.month)}, ${lit(o.from)}::date, ${lit(o.to)}::date, ${lit(o.sort)}, ${o.page}, ${o.pageSize})::text`, who),
    financialReport: async (year = null, month = null) => qj(`select admin.financial_report(${num(year)}, ${num(month)})::text`, who),
    overview: async (year = null) => qj(`select admin.overview_summary(${num(year)})::text`, who),
    expenseTotal: async () => 0,
    orderCosts: async (id) => qj(`select admin.order_costs(${lit(id)})::text`, who),
    orderCompletion: async (id) => qj(`select admin.order_completion(${lit(id)})::text`, who),
    orderOrigin: async (id) => qj(`select admin.order_origin(${lit(id)})::text`, who),
    orderPackages: async (id) => qj(`select admin.order_packages(${lit(id)})::text`, who),
    orderCostVendors: async (id) => qj(`select admin.order_cost_vendors(${lit(id)})::text`, who),
    orderCashback: async (id) => qj(`select admin.order_cashback(${lit(id)})::text`, who),
    orderPaidNow: async (id) => qj(`select admin.order_paid_now(${lit(id)})::text`, who),
    orderPackageLabels: async (id) => qj(`select admin.order_package_labels(${lit(id)})::text`, who),
    orderTestMark: async () => ({ available: false, marked: false }),
    orderPayLater: async (id) => qj(`select admin.order_paylater(${lit(id)})::text`, who),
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
  const record2 = (id, o = {}) => {
    const a = { scope: "partial", amount: null, method: "bank_transfer", date: null, reason: REASON, notes: NOTE, reference: null, issued: false, loyalty: "leave", recovery: null, ...o };
    return JC(
      `select admin.create_refund('${id}', ${q(a.scope)}, null::jsonb, ${a.amount ?? "null"}::bigint, ${q(a.method)}, ${a.date ? `${q(a.date)}::date` : "null::date"}, ${q(a.reason)}, ${q(a.notes)}, ${q(a.reference)}, ${a.issued}, ${q(a.loyalty)}, ${q(newKey("rf"))}, ${expected(id)}::bigint, ${a.recovery === null ? "null" : a.recovery}::bigint)`,
    );
  };

  before(async () => {
    ({ StaffOperationError } = await import("../../src/lib/staff/gateway.ts"));
    db = startDatabase({ schedule: "confirmed" });
    seedIdempotencyFixtures(db);
    ownerPerms = new Set(JSON.parse(read("select coalesce(jsonb_agg(p), '[]'::jsonb)::text from admin.my_permissions() p", AS.olivia)));
    staffPerms = new Set(JSON.parse(read("select coalesce(jsonb_agg(p), '[]'::jsonb)::text from admin.my_permissions() p", AS.sam)));
    pages = {
      order: await import("../../src/app/admin/orders/[id]/page.tsx"),
      refundForm: await import("../../src/app/admin/orders/[id]/refund/page.tsx"),
      refund: await import("../../src/app/admin/refunds/[id]/page.tsx"),
      payments: await import("../../src/app/admin/payments/page.tsx"),
      customer: await import("../../src/app/admin/customers/[id]/page.tsx"),
      overview: await import("../../src/app/admin/page.tsx"),
      importReview: await import("../../src/app/admin/import/[id]/page.tsx"),
      accountOrder: await import("../../src/app/account/orders/[ref]/page.tsx"),
      customerReceipt: await import("../../src/app/account/orders/[ref]/refunds/[refundRef]/receipt/route.ts"),
      staffReceipt: await import("../../src/app/admin/refunds/[id]/receipt/route.ts"),
    };
    lib = {
      p: await import("../../src/lib/staff/historical/parse.ts"),
      pl: await import("../../src/lib/staff/historical/payload.ts"),
    };
    // A: the owner's example A on a customer of its own: 3,390 completed in 2024, cost 2,900, a refund of 220 returned on 20 March with 170 recovered.
    ids.a = completed(339000, ID.custB);
    place(ids.a, "2024-03-10T09:00:00+03:00");
    addCost(ids.a, 290000);
    ids.ra = record2(ids.a, { amount: 22000, issued: true, date: "2024-03-20", reference: "FAWRAN-0001", method: "fawran", recovery: 17000 }).refund_id;
    // B: a pending refund of 100 with 60 proposed, and one with nothing stated
    ids.b = completed(100000, ID.custB);
    place(ids.b, "2024-04-10T09:00:00+03:00");
    addCost(ids.b, 70000);
    ids.rb = record2(ids.b, { amount: 10000, recovery: 6000 }).refund_id;
    ids.rn = record2(ids.b, { amount: 5000 }).refund_id;
    // C: untouched and refundable, with a recorded cost
    ids.c = completed(200000, ID.custB);
    place(ids.c, "2024-05-10T09:00:00+03:00");
    addCost(ids.c, 120000);
    ids.refs = Object.fromEntries(Object.entries({ ra: ids.ra, rb: ids.rb, rn: ids.rn }).map(([k, v]) => [k, scalar(`select refund_ref from public.order_refunds where id = '${v}'`)]));
  });
  after(() => db?.stop());

  // =================================================================================================================
  describe("the refund form", () => {
    it("carries the Recoverable product cost (QAR) field: empty, with the sentence about zero, the recorded cost, what is still recoverable and the no-restock sentence", async () => {
      const html = await render(pages.refundForm, params({ id: ids.c }));
      assert.ok(tag(html, "recovery-field"), "the field is on the form");
      const field = block(html, "recovery-field");
      assert.match(field, /Recoverable product cost \(QAR\)/);
      assert.match(field, /Enter 0 when nothing is recovered/);
      assert.match(field, /Leave the field empty if you have not decided yet/);
      assert.match(field, /Recorded direct cost of this order: QAR 1,200\.00/);
      assert.match(field, /still recoverable: QAR 1,200\.00/);
      assert.match(field, /Nothing is restocked/);
      const input = tag(html, "refund-recovery");
      assert.ok(input && /name="recovery"/.test(input));
      assert.equal(/value="[^"]+"/.test(input), false, "nothing is filled in for the owner: the field starts empty");
    });

    it("an order that already has recoveries says how much is still recoverable, counting the pending proposals", async () => {
      const html = await render(pages.refundForm, params({ id: ids.b }));
      assert.match(block(html, "recovery-field"), /Recorded direct cost of this order: QAR 700\.00 · still recoverable: QAR 640\.00/);
    });

    it("an unpaid or ineligible order has no refund form, so no recovery field", async () => {
      const unpaid = mkOrder(50000);
      commit(`select admin.transition_order('${unpaid}', 'awaiting_deposit');`);
      const html = await render(pages.refundForm, params({ id: unpaid }));
      assert.equal(tag(html, "recovery-field"), null);
    });
  });

  // =================================================================================================================
  describe("the refund page", () => {
    it("shows the recovery, the order's figures after it (3,170 / 2,730 / 440 / 50) and the form to correct it", async () => {
      const html = await render(pages.refund, params({ id: ids.ra }));
      const t = text(html);
      assert.match(t, /Recoverable product cost \(private\)/);
      assert.equal(inner(html, "refund-recovery-amount"), "QAR 170.00");
      assert.match(inner(html, "refund-recovery-state"), /Recovered cost recognised/);
      const fin = block(html, "refund-order-financials");
      assert.match(fin, /Net revenue of the order QAR 3,170\.00/);
      assert.match(fin, /Recorded direct costs QAR 2,900\.00/);
      assert.match(fin, /Recovered costs QAR 170\.00/);
      assert.equal(inner(html, "refund-adjusted-costs"), "QAR 2,730.00");
      assert.equal(inner(html, "refund-adjusted-profit"), "QAR 440.00");
      assert.equal(inner(html, "refund-profit-reduction"), "QAR 50.00");
      assert.ok(tag(html, "refund-recovery-form"), "the owner can correct it");
      assert.match(t, /Recoverable product cost recorded: QAR 170\.00/, "and the history says what was recorded");
    });

    it("a refund with nothing stated says 'Not stated', never QAR 0.00; a proposal on a pending refund is labelled as one and counts for nothing yet", async () => {
      const none = await render(pages.refund, params({ id: ids.rn }));
      assert.equal(inner(none, "refund-recovery-amount"), "Not stated");
      assert.match(inner(none, "refund-recovery-state"), /Not stated/);
      const pending = await render(pages.refund, params({ id: ids.rb }));
      assert.equal(inner(pending, "refund-recovery-amount"), "QAR 60.00");
      assert.match(inner(pending, "refund-recovery-state"), /Proposed \(counts once confirmed\)/);
      assert.ok(tag(pending, "refund-confirm-form"));
      assert.match(block(pending, "recovery-field"), /Recorded direct cost of this order: QAR 700\.00/);
      assert.match(pending.match(/name="recovery_initial"[^>]*>/)?.[0] ?? "", /value="60\.00"/, "the confirm form remembers what was proposed");
    });

    it("ordinary staff see neither the refund nor the recovery", async () => {
      const html = await render(pages.refund, params({ id: ids.ra }), asStaff);
      assert.doesNotMatch(text(html), /Recoverable product cost|Recovered costs|2,730\.00/);
      assert.equal(tag(html, "refund-recovery-form"), null);
    });
  });

  // =================================================================================================================
  describe("the order, the customer, the Refunds tab and the reports", () => {
    it("the order's refund panel shows its figures after refunds, and each refund's recovered cost ('Not stated' where none)", async () => {
      const html = await render(pages.order, params({ id: ids.a }));
      assert.equal(inner(html, "order-net-revenue"), "QAR 3,170.00");
      assert.equal(inner(html, "order-original-costs"), "QAR 2,900.00");
      assert.equal(inner(html, "order-recovered-costs"), "QAR 170.00");
      assert.equal(inner(html, "order-adjusted-costs"), "QAR 2,730.00");
      assert.equal(inner(html, "order-adjusted-profit"), "QAR 440.00");
      assert.equal(inner(html, "order-profit-reduction"), "QAR 50.00");
      const b = await render(pages.order, params({ id: ids.b }));
      assert.match(block(b, "order-recovery-pending-note") ?? "", /QAR 60\.00 of recovered cost is proposed on pending refunds/);
      assert.match(text(b), /Not stated/);
    });

    it("the customer page shows the staff-only recovered total and each refund's recovery; the Refunds tab shows the recovered total and a column", async () => {
      const html = await render(pages.customer, params({ id: ID.custB }));
      assert.equal(inner(html, "customer-recovered"), "QAR 170.00");
      assert.match(text(html), /Product cost recovered \(staff only\)/);
      const tab = await render(pages.payments, search({ tab: "refunds" }));
      assert.match(text(tab), /Product cost recovered/);
      assert.match(text(tab), /QAR 170\.00/);
      assert.ok(tag(tab, "refund-row-recovery"), "the recovered cost column");
    });

    it("the report of 2024 shows the recovered cost, the adjusted direct cost and the profit reduction, in the month of the refund", async () => {
      const march = JSON.parse(read("select admin.financial_report_net(2024, 3)::text", AS.olivia)).period;
      assert.deepEqual([march.refunds_minor, march.recovered_costs_minor, march.adjusted_direct_costs_minor, march.profit_reduction_minor], [22000, 17000, 273000, 5000]);
      const overview = await render(pages.overview, search({ fy: "2024" }));
      assert.match(text(overview), /Recovered product cost/);
    });
  });

  // =================================================================================================================
  describe("the import review", () => {
    const HEADER = "Customer,Phone Number,Date,Revenue,Cost,Profit,Month,Receipt,Refund,Recoverable Product Cost\n";
    const CSV =
      HEADER +
      "Recpage Alpha Test,+97455550291,2025-04-10,3390,2900,490,,,,\n" +
      "Recpage Alpha Test,+97455550291,2025-04-20,,,,,,370,\n";
    const qatarToday = () => {
      const d = new Date(Date.now() + 3 * 3_600_000);
      return { y: d.getUTCFullYear(), m: d.getUTCMonth() + 1, d: d.getUTCDate() };
    };
    const batch = () => JSON.parse(read(`select admin.hist_get_batch('${ids.batch}')::text`, AS.olivia));
    const reviewPage = (who = AS.olivia, permissions = ownerPerms) => render(pages.importReview, params({ id: ids.batch }), { who, permissions });

    before(() => {
      const analysis = lib.p.analyzeHistoricalCsv(CSV, { today: qatarToday(), ratePerPointMinor: 1000 });
      assert.equal(analysis.ok, true, analysis.message);
      ids.batch = JSON.parse(lines(db.commit(`${AS.olivia}select admin.hist_stage_batch($j$${JSON.stringify(lib.pl.stagePayload(analysis, "synthetic-recovery.csv"))}$j$::jsonb)::text;`)).pop()).batch_id;
      const rows = batch().rows;
      commit(`select admin.hist_set_refund_link('${ids.batch}', '${rows[1].id}', 'row', 2, null)::text;`);
    });

    it("asks the owner to decide each refund row (no figure is invented), and the commit form says what it is waiting for", async () => {
      const html = await reviewPage();
      assert.match(block(html, "refund-row-recovery-3") ?? "", /Needs your decision/);
      assert.ok(tag(html, "refund-recovery-import-form") || /Recoverable product cost/.test(text(html)));
      assert.match(text(html), /Say what product cost was recovered with this refund/);
    });

    it("after the owner states 170: the totals show the recorded cost, the recovery, the adjusted cost and an adjusted profit of QAR 290.00 (not 490), and the commit form carries the recovered figure", async () => {
      const row = batch().rows.find((r) => r.row_number === 3);
      commit(`select admin.hist_set_refund_recovery('${ids.batch}', '${row.id}', 'amount', 17000)::text;`);
      const html = await reviewPage();
      const totals = block(html, "import-recovery-totals");
      assert.match(totals, /Recorded direct costs QAR 2,900\.00/);
      assert.match(totals, /Recovered product cost QAR 170\.00/);
      assert.match(totals, /Adjusted direct costs QAR 2,730\.00/);
      assert.match(totals, /Profit reduction from refunds QAR 200\.00/);
      assert.match(block(html, "import-refund-totals"), /Adjusted profit QAR 290\.00/);
      assert.match(html, /name="expected_recovered_minor" value="17000"/);
    });

    it("ordinary staff cannot open the review", async () => {
      const html = await reviewPage(AS.sam, staffPerms);
      assert.doesNotMatch(text(html), /Recoverable product cost|Recovered product cost|Adjusted direct costs/);
    });
  });

  // =================================================================================================================
  describe("what a customer is shown", () => {
    const BOB = ID.bob; // owns the customer the fixtures above belong to
    const rows = (sql) => JSON.parse(read(`select coalesce(jsonb_agg(to_jsonb(t)), '[]'::jsonb)::text from (${sql}) t`, AS.bob));
    const client = (who) => ({
      from: (table) => {
        const filters = [];
        const builder = {
          select: () => builder,
          eq: (col, val) => {
            filters.push([col, val]);
            return builder;
          },
          async maybeSingle() {
            const where = filters.map(([c, v]) => `${c} = ${lit(v)}`).join(" and ");
            try {
              return { data: JSON.parse(read(`select coalesce((select to_jsonb(t) from public.${table} t where ${where} limit 1)::text, 'null')`, who)), error: null };
            } catch {
              return { data: null, error: { code: "XX000" } };
            }
          },
        };
        return builder;
      },
    });
    const context = () => {
      const orders = rows("select * from public.orders order by created_at desc");
      const detail = {};
      for (const o of orders) {
        detail[o.order_ref] = {
          order: o,
          items: rows(`select * from public.order_items where order_id = '${o.id}'`),
          events: rows(`select * from public.order_tracking_events where order_id = '${o.id}'`),
          packages: [],
          payments: rows(`select * from public.payments where order_id = '${o.id}'`),
          refunds: rows(`select * from public.order_refunds where order_id = '${o.id}' order by refund_date, created_at`),
        };
      }
      return { orders, statuses: rows("select * from public.order_statuses"), stages: rows("select * from public.order_workflow_stages"), detail, payments: rows("select * from public.payments") };
    };

    it("the customer's own order page shows the refund and the order after refunds, and no cost, no recovery and no profit", async () => {
      const ref = scalar(`select order_ref from public.orders where id = '${ids.a}'`);
      globalThis.__M1_NAV__ = { account: context(), customerContext: { user: { id: BOB, email: "bob.login@example.test" }, supabase: {}, customer: {}, customers: [] } };
      const t = text(renderToStaticMarkup(await pages.accountOrder.default(params({ ref }))));
      assert.match(t, new RegExp(ids.refs.ra));
      assert.match(t, /Your order after refunds QAR 3,170\.00/);
      assert.doesNotMatch(t, /recover|direct cost|supplier|profit|margin|(?<![\d,.])2,900\.00|2,730\.00|(?<![\d,.])170\.00/i, "the customer reads the refund of 220, never what it cost or what came back");
    });

    it("the customer's refund receipt (a PDF from their own session) says nothing about cost or recovery", async () => {
      const previous = process.env.CUSTOMER_ACCOUNTS_ENABLED;
      process.env.CUSTOMER_ACCOUNTS_ENABLED = "true";
      try {
        const ref = scalar(`select order_ref from public.orders where id = '${ids.a}'`);
        globalThis.__M1_NAV__ = { session: { state: "signed_in", user: { id: BOB, email: "bob.login@example.test" }, supabase: client(AS.bob) } };
        const res = await pages.customerReceipt.GET(new Request(`https://example.test/account/orders/${ref}/refunds/${ids.refs.ra}/receipt`), { params: Promise.resolve({ ref, refundRef: ids.refs.ra }) });
        assert.equal(res.status, 200);
        const body = Buffer.from(await res.arrayBuffer()).toString("latin1");
        assert.ok(body.includes("Refund receipt") && body.includes("QAR 220.00"));
        assert.doesNotMatch(body, /recover|direct cost|supplier|profit|margin|QAR 170\.00|QAR 2,900\.00|QAR 2,730\.00/i);
      } finally {
        if (previous === undefined) delete process.env.CUSTOMER_ACCOUNTS_ENABLED;
        else process.env.CUSTOMER_ACCOUNTS_ENABLED = previous;
      }
    });

    it("the customer's own session reads their refund row without any cost column, and cannot read the recovery ledger or the cost entries", () => {
      const row = rows(`select * from public.order_refunds where order_id = '${ids.a}'`);
      assert.equal(row.length, 1);
      assert.deepEqual(Object.keys(row[0]).filter((k) => /recover|cost/i.test(k)), [], "no cost or recovery column on what a customer can select");
      for (const role of ["anon", "authenticated", "service_role"]) {
        assert.equal(scalar(`select has_table_privilege('${role}', 'private.refund_cost_recoveries', 'select')`), "f", `${role} cannot read the recovery ledger`);
        assert.equal(scalar(`select has_table_privilege('${role}', 'private.order_costs', 'select')`), "f", `${role} cannot read the cost entries`);
      }
    });
  });
});
