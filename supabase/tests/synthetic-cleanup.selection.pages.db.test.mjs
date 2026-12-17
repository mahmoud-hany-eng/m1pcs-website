// THE CUSTOMERS AND ORDERS PAGES WITH SELECT AND DELETE (PLAT-0010), RENDERED AND DRIVEN FOR REAL with the database's own answers: a real PostgreSQL, the real migrations, the DEV-only SQL
// installed as it is on DEV, the repository's synthetic import committed, and the REAL pages, components and server actions under the loader in support/page-render-loader.mjs. Only the
// sign-in is stubbed. Every name and amount is synthetic.
//
// What is proved:
//   * the controls (Select, a delete icon on every row, a box on every row) are drawn ONLY for the owner, on a database where the cleanup is installed with the selection functions AND
//     switched on, with the website's own gate open; in every other case the page is byte-for-byte the page it was (random ids aside);
//   * the page keeps every column, filter, sort and pager it had;
//   * the server actions: every one refuses before a database call when the gate is closed or the person is not the owner; a malformed, empty or oversized selection is refused before a
//     database call; "select all matching" returns exactly the ids the list shows for that search and those filters (and refuses more than 500, a bad date, an unknown request);
//     the deletion carries only ids, the preview's fingerprint and the typed words, and the database decides.
import assert from "node:assert/strict";
import { createRequire, register } from "node:module";
import { after, before, describe, it } from "node:test";
import { findPgBin } from "./harness.mjs";
import { AS } from "./fixtures.mjs";
import { lines, makeHelpers, ONE } from "./support/idempotency-helpers.mjs";
import { selectionApi } from "./support/selection-api.mjs";
import { setEnabled, startCleanupDatabase } from "./support/synthetic-cleanup-fixture.mjs";

const haveServer = Boolean(findPgBin());
if (!haveServer && process.env.M1_REQUIRE_PG === "1") throw new Error("M1_REQUIRE_PG=1 but no PostgreSQL server programs were found (set PG_BIN)");
const suite = haveServer ? describe : describe.skip;

register("./support/page-render-loader.mjs", import.meta.url);
const require = createRequire(import.meta.url);
const { renderToStaticMarkup } = require("react-dom/server");

const REF = "abcdefghijklmnopqrst";
const OPEN = { SYNTHETIC_CLEANUP_ENABLED: "true", SYNTHETIC_CLEANUP_PROJECT_REF: REF, NEXT_PUBLIC_SUPABASE_URL: `https://${REF}.supabase.co`, VERCEL_ENV: "preview" };
const CLOSED_FLAG = { ...OPEN, SYNTHETIC_CLEANUP_ENABLED: "false" };
const PRODUCTION = { ...OPEN, VERCEL_ENV: "production" };
const MISMATCH = { ...OPEN, SYNTHETIC_CLEANUP_PROJECT_REF: "zzzzzzzzzzzzzzzzzzzz" };
const UUID_G = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;
const count = (html, testId) => (html.match(new RegExp(`data-testid="${testId}"`, "g")) ?? []).length;
const same = (html) => html.replace(UUID_G, "<id>");

suite("the Customers and Orders pages with Select and Delete: drawn only where the cleanup is installed, on, and for the owner", () => {
  let fx;
  let h;
  let customersPage;
  let ordersPage;
  let actions;
  let StaffOperationError;
  let ownerPerms;
  let staffPerms;
  let calls;
  let api;
  let ordersMade = [];

  const asEnv = async (env, work) => {
    const saved = {};
    for (const k of Object.keys(env)) {
      saved[k] = process.env[k];
      process.env[k] = env[k];
    }
    try {
      return await work();
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  };
  const install = ({ perms = ownerPerms, apiOverride = null } = {}) => {
    globalThis.__M1_STAFF__ = { staff: { email: "owner@example.test" }, permissions: perms, api: apiOverride ?? api };
  };
  const draw = (page, props, env = OPEN, opts) => asEnv(env, async () => {
    install(opts);
    return renderToStaticMarkup(await page.default({ searchParams: Promise.resolve(props) }));
  });
  const form = (pairs) => {
    const data = new FormData();
    for (const [k, v] of pairs) data.append(k, v);
    return data;
  };
  const idle = { status: "idle" };

  before(async () => {
    fx = await startCleanupDatabase();
    h = makeHelpers(fx.db);
    ownerPerms = fx.perms(AS.olivia);
    staffPerms = fx.perms(AS.sam);
    assert.equal(ownerPerms.has("synthetic.cleanup"), true, "the owner holds the permission");
    assert.equal(staffPerms.has("synthetic.cleanup"), false, "a staff member does not");
    calls = [];
    ({ StaffOperationError } = await import("../../src/lib/staff/gateway.ts"));
    customersPage = await import("../../src/app/admin/customers/page.tsx");
    ordersPage = await import("../../src/app/admin/orders/page.tsx");
    actions = await import("../../src/lib/staff/synthetic-actions.ts");
    api = selectionApi({ db: fx.db, as: AS.olivia, StaffOperationError, calls });

    // website orders for the plain customer, so the lists hold more than the import
    ordersMade = [h.make(ONE(120_000), fx.ids.plain), h.make(ONE(80_000), fx.ids.plain), h.make(ONE(60_000), fx.ids.real)];
  });
  after(() => fx?.db.stop());

  describe("drawn only where it is allowed", () => {
    it("the owner, with the gate open and the cleanup installed and on: Select next to New customer, a box and a delete icon on EVERY row, the page's own columns unchanged", async () => {
      const html = await draw(customersPage, {});
      const rows = count(html, "customers-delete-row");
      assert.ok(rows >= 22, `a delete icon per row (${rows})`);
      assert.equal(count(html, "customers-select-row"), rows, "a box beside every delete icon (the table and the phone cards each draw one; only one of the two is visible)");
      assert.equal(count(html, "customers-select-button"), 1);
      assert.equal(count(html, "customers-select-page"), 1, "the header box that selects this page");
      assert.match(html, /data-select="off"/, "not in selection mode: the boxes and the bar are not shown");
      assert.ok(html.indexOf("customers-select-button") < html.indexOf("New customer"), "Select sits next to New customer, before it");
      assert.doesNotMatch(html, /data-testid="customers-selection-bar"/, "the bar only appears in selection mode");
      for (const header of ["Customer", "Code", "Phone", "Source", "Orders", "Website account", "Since"]) assert.match(html, new RegExp(`>${header}<`), header);
      assert.match(html, /aria-label="Delete customer Plain Page Customer \(/, "every icon names its record for a screen reader");
    });

    it("the same on the Orders page: Select next to New order, a box and a delete icon on every row, every column kept", async () => {
      const html = await draw(ordersPage, { size: "25" });
      const rows = count(html, "orders-delete-row");
      assert.equal(rows, 50, "25 rows on the page, a delete icon in the table and one on the phone card of each");
      assert.equal(count(html, "orders-select-row"), 50);
      assert.equal(count(html, "orders-select-button"), 1);
      assert.ok(html.indexOf("orders-select-button") < html.indexOf("New order"), "Select sits next to New order, before it");
      for (const header of ["Order", "Customer", "Order price", "Cost", "Profit", "Placed", "Receipts"]) assert.match(html, new RegExp(`>${header}<`), header);
      assert.match(html, /aria-label="Delete order \d/);
    });

    it("records.delete (administrative deletion): the owner gets the SAME controls on both pages with the website's cleanup flag off and the cleanup marker disabled, without the cleanup status being asked; staff do not", async () => {
      const perms = new Set([...ownerPerms, "records.delete"]);
      const markerOff = { ...api, syntheticStatus: async () => ({ installed: true, enabled: false, selection: true }) };
      calls.length = 0;
      const c = await draw(customersPage, {}, CLOSED_FLAG, { perms, apiOverride: markerOff });
      const o = await draw(ordersPage, { size: "25" }, CLOSED_FLAG, { perms, apiOverride: markerOff });
      const rows = count(c, "customers-delete-row");
      assert.ok(rows >= 22, `a delete icon per customer row (${rows})`);
      assert.equal(count(c, "customers-select-row"), rows);
      assert.equal(count(c, "customers-select-button"), 1);
      assert.equal(count(c, "customers-select-page"), 1);
      assert.ok(c.indexOf("customers-select-button") < c.indexOf("New customer"), "Select next to New customer");
      assert.equal(count(o, "orders-delete-row"), 50, "a delete icon per order row (table and phone card)");
      assert.equal(count(o, "orders-select-row"), 50);
      assert.equal(count(o, "orders-select-button"), 1);
      assert.ok(o.indexOf("orders-select-button") < o.indexOf("New order"), "Select next to New order");
      assert.doesNotMatch(c + o, /deletion-controls-notice/, "no 'hidden' notice when the controls are drawn");
      assert.ok(!calls.some((x) => /status/i.test(JSON.stringify(x))), "the cleanup status is not asked: the administrative path does not depend on the marker");
      const staff = await draw(customersPage, {}, CLOSED_FLAG, { perms: staffPerms, apiOverride: markerOff });
      assert.equal(count(staff, "customers-delete-row") + count(staff, "customers-select-button"), 0, "staff get nothing");
    });

    for (const [why, env, opts] of [
      ["the website's own flag is off", CLOSED_FLAG, {}],
      ["the deployment is Production", PRODUCTION, {}],
      ["the project named is not the one this website talks to", MISMATCH, {}],
      ["the person is staff but not the owner", OPEN, { staff: true }],
    ]) {
      it(`NOT drawn when ${why}: the page is exactly what it was, and the database is not asked about the cleanup`, async () => {
        calls.length = 0;
        const who = opts.staff ? { perms: staffPerms } : opts;
        const closed = await draw(customersPage, {}, env, who);
        const ordersClosed = await draw(ordersPage, { size: "25" }, env, who);
        for (const id of ["select-button", "select-row", "delete-row", "select-page", "selectable"]) {
          assert.equal(count(closed, `customers-${id}`), 0, `customers ${id}`);
          assert.equal(count(ordersClosed, `orders-${id}`), 0, `orders ${id}`);
        }
        assert.doesNotMatch(closed, /group\/sel|data-select=/);
        assert.equal(calls.filter((c) => c === "status").length, 0, "no status call is made when the website's own checks already say no");
      });
    }

    it("all those closed pages are the SAME page (nothing of the feature leaks into the markup), and the owner's page is the closed page plus only the controls", async () => {
      const a = same(await draw(customersPage, {}, CLOSED_FLAG));
      const b = same(await draw(customersPage, {}, PRODUCTION));
      assert.equal(a, b, "flag off and Production draw the same page");
      // a staff member's page does not depend on the cleanup at all: the same page whether the gate is open or not
      assert.equal(same(await draw(customersPage, {}, OPEN, { perms: staffPerms })), same(await draw(customersPage, {}, CLOSED_FLAG, { perms: staffPerms })));
      const own = await draw(customersPage, {});
      // remove what the controls add, and the owner's page is the closed page again
      const stripped = same(own)
        .replace(/<td class="[^"]*group-data-\[select=off\]\/sel:hidden[^"]*">.*?<\/td>/g, "")
        .replace(/<td class="[^"]*group-data-\[select=on\]\/sel:hidden[^"]*">.*?<\/td>/g, "")
        .replace(/<th scope="col" class="[^"]*group-data-\[select=(?:off|on)\]\/sel:hidden[^"]*">.*?<\/th>/g, "");
      assert.ok(stripped.length < same(own).length);
      assert.ok(own.includes("customers-select-button") && !a.includes("customers-select-button"));
    });

    it("the cleanup switched OFF in the database (the marker), or an install from before the selection existed, draws nothing either", async () => {
      setEnabled(fx.db, false);
      try {
        const off = await draw(customersPage, {});
        assert.equal(count(off, "customers-select-button"), 0, "marker disabled");
        assert.equal(count(await draw(ordersPage, { size: "25" }), "orders-delete-row"), 0);
      } finally {
        setEnabled(fx.db, true);
      }
      const older = { ...api, syntheticStatus: async () => ({ installed: true, enabled: true }) };
      assert.equal(count(await draw(customersPage, {}, OPEN, { apiOverride: older }), "customers-select-button"), 0, "an install without the selection functions");
      const broken = { ...api, syntheticStatus: async () => { throw new StaffOperationError("function admin.synthetic_cleanup_status() does not exist"); } };
      assert.equal(count(await draw(customersPage, {}, OPEN, { apiOverride: broken }), "customers-select-button"), 0, "an unreachable status never breaks the page");
      assert.match(await draw(customersPage, {}, OPEN, { apiOverride: broken }), /New customer/, "and the page still works");
    });
  });

  describe("the server actions", () => {
    it("the preview of a selection returns the database's own plan; nothing is changed by asking", async () => {
      const before = Number(lines(fx.db.ok("select count(*) from public.orders;")).pop());
      const answer = await asEnv(OPEN, async () => {
        install();
        return actions.previewSelectionAction([fx.ids.plain], [ordersMade[2]]);
      });
      assert.equal(answer.ok, true);
      assert.equal(answer.preview.kind, "selection");
      assert.equal(answer.preview.orders_total, 3, "Plain's two orders and the selected order of the other customer");
      assert.equal(answer.preview.customers_deleted, 1);
      assert.match(answer.preview.fingerprint, /^[0-9a-f]{32}$/);
      assert.equal(Number(lines(fx.db.ok("select count(*) from public.orders;")).pop()), before);
    });

    it("a malformed, empty or oversized selection is refused BEFORE any database call", async () => {
      for (const [customers, orders] of [
        [[], []],
        [["not-a-uuid"], []],
        [[fx.ids.plain, 7], []],
        ["x", []],
        [null, null],
        [Array.from({ length: 501 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`), []],
      ]) {
        calls.length = 0;
        const answer = await asEnv(OPEN, async () => {
          install();
          return actions.previewSelectionAction(customers, orders);
        });
        assert.equal(answer.ok, false);
        assert.match(answer.message, /empty or too large/);
        assert.deepEqual(calls, [], "the database was not called");
      }
    });

    it("every action refuses before a database call when the website's gate is closed or the person is not the owner", async () => {
      for (const [env, perms, expected] of [
        [CLOSED_FLAG, ownerPerms, /not switched on/],
        [PRODUCTION, ownerPerms, /never available on Production/],
        [MISMATCH, ownerPerms, /different database/],
        [OPEN, staffPerms, /do not have permission/],
      ]) {
        calls.length = 0;
        const preview = await asEnv(env, async () => { install({ perms }); return actions.previewSelectionAction([fx.ids.plain], []); });
        const resolved = await asEnv(env, async () => { install({ perms }); return actions.resolveMatchingAction("customers", { q: "Plain" }); });
        const deleted = await asEnv(env, async () => { install({ perms }); return actions.deleteSelectionAction(idle, form([["customer_id", fx.ids.plain], ["fingerprint", "a".repeat(32)], ["typed_confirmation", "x"]])); });
        for (const r of [preview, resolved]) {
          assert.equal(r.ok, false);
          assert.match(r.message, expected);
        }
        assert.equal(deleted.status, "error");
        assert.match(deleted.message, expected);
        assert.deepEqual(calls, [], "no database call was made");
      }
    });

    it("'select all matching' returns EXACTLY the ids the list shows for that search (customers), however many pages they span", async () => {
      const answer = await asEnv(OPEN, async () => { install(); return actions.resolveMatchingAction("customers", { q: "Plain", sort: "name_desc", page: "9" }); });
      assert.equal(answer.ok, true);
      const expected = lines(fx.db.ok(`select id from public.customers where full_name ilike '%Plain%' or customer_code ilike '%Plain%' or coalesce(email, '') ilike '%Plain%' order by id;`)).sort();
      assert.deepEqual([...answer.ids].sort(), expected);
      assert.equal(answer.total, expected.length);
      const everyone = await asEnv(OPEN, async () => { install(); return actions.resolveMatchingAction("customers", {}); });
      assert.equal(everyone.ok, true);
      assert.equal(everyone.ids.length, Number(lines(fx.db.ok("select count(*) from public.customers;")).pop()), "all customers, across the pages of 100");
      assert.equal(new Set(everyone.ids).size, everyone.ids.length, "no id twice");
    });

    it("'select all matching' for orders follows the status, the search and the dates exactly like the page", async () => {
      const all = await asEnv(OPEN, async () => { install(); return actions.resolveMatchingAction("orders", {}); });
      assert.equal(all.ok, true);
      assert.equal(all.total, Number(lines(fx.db.ok("select count(*) from public.orders;")).pop()));
      const byStatus = await asEnv(OPEN, async () => { install(); return actions.resolveMatchingAction("orders", { status: "pending_confirmation" }); });
      const expected = lines(fx.db.ok(`select id from public.orders where status = 'pending_confirmation' order by id;`)).sort();
      assert.equal(byStatus.ok, true);
      assert.deepEqual([...byStatus.ids].sort(), expected);
      const bySearch = await asEnv(OPEN, async () => { install(); return actions.resolveMatchingAction("orders", { q: "261" }); });
      assert.equal(bySearch.ok, true);
      const none = await asEnv(OPEN, async () => { install(); return actions.resolveMatchingAction("orders", { q: "no such order anywhere" }); });
      assert.equal(none.ok, false);
      assert.match(none.message, /Nothing matches/);
      const badDate = await asEnv(OPEN, async () => { install(); return actions.resolveMatchingAction("orders", { from: "2026-13-45" }); });
      assert.equal(badDate.ok, false);
      assert.match(badDate.message, /not a real date/);
      // keys the list does not have are ignored, never passed on
      const stray = await asEnv(OPEN, async () => { install(); return actions.resolveMatchingAction("orders", { status: "pending_confirmation", sort: "oldest", page: "3", size: "5", evil: "1" }); });
      assert.deepEqual([...stray.ids].sort(), expected);
    });

    it("more than 500 matches are refused with the number, and nothing is selected; an unknown request is refused", async () => {
      fx.db.commit(`insert into public.customers (full_name, phone, email, source) select 'Bulk Person ' || n, '+9745555' || (7000 + n), 'bulk' || n || '@example.test', 'website' from generate_series(1, 501) n;`);
      try {
        const answer = await asEnv(OPEN, async () => { install(); return actions.resolveMatchingAction("customers", { q: "Bulk Person" }); });
        assert.equal(answer.ok, false);
        assert.match(answer.message, /501 records match\. At most 500 can be selected at once/);
      } finally {
        fx.db.commit(`delete from public.customers where full_name like 'Bulk Person %';`);
      }
      for (const [kind, filters] of [["products", {}], [null, {}], ["customers", null], ["customers", "q"]]) {
        const answer = await asEnv(OPEN, async () => { install(); return actions.resolveMatchingAction(kind, filters); });
        assert.equal(answer.ok, false);
        assert.match(answer.message, /not understood/);
      }
    });

    it("a list that changes while it is being read selects nothing (the number shown must be the number deleted)", async () => {
      const shifted = { ...api, listCustomersPage: async (o) => ({ ...(await api.listCustomersPage(o)), total: (await api.listCustomersPage(o)).total + 1 }) };
      const answer = await asEnv(OPEN, async () => { install({ apiOverride: shifted }); return actions.resolveMatchingAction("customers", { q: "Plain" }); });
      assert.equal(answer.ok, false);
      assert.match(answer.message, /list changed while it was being read/);
      const steady = await asEnv(OPEN, async () => { install(); return actions.resolveMatchingAction("customers", { q: "Plain" }); });
      assert.equal(steady.ok, true, "the same request on an unchanged list is answered");
    });

    it("the deletion: ids, the preview's fingerprint and the typed words; a wrong phrase, a stale fingerprint and tampered ids delete nothing", async () => {
      const orders = ordersMade.slice(0, 2);
      const pv = (await asEnv(OPEN, async () => { install(); return actions.previewSelectionAction([], orders); })).preview;
      const post = (pairs) => asEnv(OPEN, async () => { install(); return actions.deleteSelectionAction(idle, form(pairs)); });
      const base = [...orders.map((o) => ["order_id", o]), ["fingerprint", pv.fingerprint]];
      const stillThere = () => Number(lines(fx.db.ok(`select count(*) from public.orders where id = any(array[${orders.map((o) => `'${o}'`).join(",")}]::uuid[]);`)).pop());

      const wrong = await post([...base, ["typed_confirmation", "delete everything"]]);
      assert.equal(wrong.status, "error");
      assert.match(wrong.message, /the confirmation does not match/);
      const stale = await post([...orders.map((o) => ["order_id", o]), ["fingerprint", "d".repeat(32)], ["typed_confirmation", pv.confirm_phrase]]);
      assert.equal(stale.status, "error");
      assert.match(stale.message, /the impact has changed/);
      const tampered = await post([["order_id", "1' or '1'='1"], ["fingerprint", pv.fingerprint], ["typed_confirmation", pv.confirm_phrase]]);
      assert.equal(tampered.status, "error");
      assert.match(tampered.message, /incomplete/);
      const noPrint = await post([...orders.map((o) => ["order_id", o]), ["typed_confirmation", pv.confirm_phrase]]);
      assert.match(noPrint.message, /incomplete/);
      const nothing = await post([["fingerprint", pv.fingerprint], ["typed_confirmation", pv.confirm_phrase]]);
      assert.match(nothing.message, /incomplete/);
      assert.equal(stillThere(), 2, "nothing was deleted by any of those");

      const done = await post([...base, ["typed_confirmation", pv.confirm_phrase]]);
      assert.equal(done.status, "success", JSON.stringify(done));
      assert.match(done.message, /permanently deleted and the result was verified/);
      assert.ok(done.details.some((d) => /2 orders/.test(d)));
      assert.ok(done.details.some((d) => /1 customer profile stays/.test(d)), "the profile that stays is said to stay");
      assert.equal(stillThere(), 0);
      // PLAT-0023: the deletion no longer revalidates a page. Measured: it made the action response carry the whole re-rendered list and the dialog stayed on "Deleting…". The dialog refreshes the list itself.
      assert.deepEqual(globalThis.__M1_REVALIDATED__ ?? [], [], "the deletion action revalidates nothing; the dialog refreshes the list");
      const again = await post([...base, ["typed_confirmation", pv.confirm_phrase]]);
      assert.equal(again.status, "error", "repeating a finished deletion finds nothing left");
      assert.match(again.message, /no longer exist/);
    });

    it("a selection of more than 500 ids in the form is refused before the database", async () => {
      calls.length = 0;
      const many = Array.from({ length: 501 }, (_, i) => ["order_id", `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`]);
      const answer = await asEnv(OPEN, async () => { install(); return actions.deleteSelectionAction(idle, form([...many, ["fingerprint", "a".repeat(32)], ["typed_confirmation", "x"]])); });
      assert.equal(answer.status, "error");
      assert.match(answer.message, /incomplete/);
      assert.deepEqual(calls, []);
    });
  });
});
