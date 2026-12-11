// THE TEST-DATA PAGES, RENDERED FOR REAL with the database's own answers: a real PostgreSQL 16, the real migrations, the DEV-only SQL installed as it is on DEV, the real import
// of the repository's synthetic CSV, and the REAL pages and components rendered with React's server renderer under the loader in support/page-render-loader.mjs. Only the
// sign-in is stubbed: the pages run as they do for a signed-in owner and for an ordinary staff member. Every name and amount is synthetic.
//
// What is proved:
//   * with the website's gate CLOSED (any of its four reasons) every Test data address answers the site's ordinary 404 and the database is never called;
//   * with the gate open, a staff member who is not the owner sees "Not available", never a preview;
//   * the overview shows the warning, the import batches and a customer search, and NO deletion form;
//   * the batch preview shows exactly what the database reported (rows, orders, profiles, money, loyalty points) and a confirmation form that carries only the id and the
//     preview's fingerprint, whose button is disabled until the phrase is typed; a blocker closes the form;
//   * the customer preview masks contact details; a record that does not look synthetic shows the acknowledgement; an import customer shows why it cannot be deleted alone;
//   * the customer page offers the link only with the gate open AND the permission; the navigation shows "Test data" only then.
import assert from "node:assert/strict";
import { createRequire, register } from "node:module";
import { after, before, describe, it } from "node:test";
import { findPgBin } from "./harness.mjs";
import { AS, ID } from "./fixtures.mjs";
import { lines } from "./support/idempotency-helpers.mjs";
import { CLEANUP_IDS, lit, setEnabled, startCleanupDatabase } from "./support/synthetic-cleanup-fixture.mjs";
import { refundApi } from "./support/refund-api.mjs";

const haveServer = Boolean(findPgBin());
if (!haveServer && process.env.M1_REQUIRE_PG === "1") throw new Error("M1_REQUIRE_PG=1 but no PostgreSQL server programs were found (set PG_BIN)");
const suite = haveServer ? describe : describe.skip;

register("./support/page-render-loader.mjs", import.meta.url);
const require = createRequire(import.meta.url);
const { renderToStaticMarkup } = require("react-dom/server");

const text = (html) => html.replace(/<[^>]+>/g, " ").replace(/&amp;/g, "&").replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&gt;/g, ">").replace(/&lt;/g, "<").replace(/\s+/g, " ").trim();
const has = (html, testId) => new RegExp(`data-testid="${testId}"`).test(html);
const tag = (html, testId) => new RegExp(`<[a-z0-9]+ [^>]*data-testid="${testId}"[^>]*>`).exec(html)?.[0] ?? null;
const REF = "abcdefghijklmnopqrst";
const OPEN = { SYNTHETIC_CLEANUP_ENABLED: "true", SYNTHETIC_CLEANUP_PROJECT_REF: REF, NEXT_PUBLIC_SUPABASE_URL: `https://${REF}.supabase.co`, VERCEL_ENV: "preview" };

suite("the Test data pages: drawn with the database's own answers, closed unless the gate is open", () => {
  let db;
  let pages;
  let StaffOperationError;
  let perms;
  let batch;
  let ownerPerms;
  let staffPerms;
  let calls;
  const ids = CLEANUP_IDS;

  let read;
  let q;
  /** As the real gateway: the database's own "not found" reaches the page as a StaffOperationError with the message written for staff. */
  const preview = async (sql, as) => {
    const r = db.cluster.psql(`begin;\n${as}${sql};\ncommit;`);
    if (!r.ok) throw new StaffOperationError(/(import batch|customer) not found/.test(r.err) ? /(import batch|customer) not found/.exec(r.err)[0] : r.err);
    return JSON.parse(lines(r.out).pop());
  };
  const apiFor = (as) => {
    const track = (name, fn) => async (...args) => {
      calls.push(name);
      return fn(...args);
    };
    return {
      syntheticStatus: track("status", async () => q(`select admin.synthetic_cleanup_status()::text`, as)),
      syntheticBatchPreview: track("batchPreview", async (id) => preview(`select admin.synthetic_batch_preview(${lit(id)})::text`, as)),
      syntheticCustomerPreview: track("customerPreview", async (id) => preview(`select admin.synthetic_customer_preview(${lit(id)})::text`, as)),
      histListBatches: track("batches", async () => q(`select admin.hist_list_batches()::text`, as)),
      searchCustomers: track("customers", async (query, limit) => q(`select coalesce(jsonb_agg(row_to_json(t)::jsonb), '[]'::jsonb)::text from admin.search_customers(${lit(query)}, ${limit}) t`, as)),
      getCustomer: track("getCustomer", async (id) => q(`select admin.get_customer(${lit(id)})::text`, as)),
      claimCodes: async () => [],
      customerAccounts: async () => [],
      customerMergeOverview: async () => ({ duplicates: [], merges: [] }),
      customerOrders: async (id) => q(`select admin.customer_orders(${lit(id)}, 25, 0)::text`, as),
      ...refundApi((sql) => q(sql, as)),
    };
  };
  /** Renders a page with the website's environment set to `env` for the length of the render only. */
  async function render(page, props, { env = OPEN, as = AS.olivia, permissions = ownerPerms } = {}) {
    const saved = {};
    for (const k of ["SYNTHETIC_CLEANUP_ENABLED", "SYNTHETIC_CLEANUP_PROJECT_REF", "NEXT_PUBLIC_SUPABASE_URL", "VERCEL_ENV"]) {
      saved[k] = process.env[k];
      if (env[k] === undefined) delete process.env[k];
      else process.env[k] = env[k];
    }
    globalThis.__M1_STAFF__ = { staff: { email: "owner@example.test" }, permissions, api: apiFor(as) };
    calls = [];
    try {
      return renderToStaticMarkup(await page.default(props));
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  }
  const overview = (search = {}, opts) => render(pages.overview, { searchParams: Promise.resolve(search) }, opts);
  const customerPage = (id, opts) => render(pages.customer, { params: Promise.resolve({ id }) }, opts);
  const batchPage = (id, opts) => render(pages.batch, { params: Promise.resolve({ id }) }, opts);
  const notFound = async (fn) => {
    try {
      await fn();
    } catch (error) {
      return error.message === "NEXT_NOT_FOUND";
    }
    return false;
  };

  before(async () => {
    ({ StaffOperationError } = await import("../../src/lib/staff/gateway.ts")); // loaded after the loader is registered: the SAME module instance the pages import
    ({ db, batch, read, q, perms: perms } = await startCleanupDatabase());
    ownerPerms = perms(AS.olivia);
    staffPerms = perms(AS.sam);
    pages = {
      overview: await import("../../src/app/admin/test-data/page.tsx"),
      customer: await import("../../src/app/admin/test-data/customers/[id]/page.tsx"),
      batch: await import("../../src/app/admin/test-data/batches/[id]/page.tsx"),
      customerDetail: await import("../../src/app/admin/customers/[id]/page.tsx"),
    };
  });
  after(() => db?.stop());

  describe("closed unless the website's gate is open", () => {
    const CLOSED = [
      ["the switch is off", {}],
      ["the switch is anything but exactly true", { ...OPEN, SYNTHETIC_CLEANUP_ENABLED: "TRUE" }],
      ["the deployment is Production (even with everything else set)", { ...OPEN, VERCEL_ENV: "production" }],
      ["no project is named", { ...OPEN, SYNTHETIC_CLEANUP_PROJECT_REF: undefined }],
      ["the named project is not the one the website is connected to", { ...OPEN, SYNTHETIC_CLEANUP_PROJECT_REF: "zzzzzzzzzzzzzzzzzzzz" }],
    ];
    for (const [label, env] of CLOSED) {
      it(`${label}: every Test data address answers the ordinary 404, and no preview or deletion is ever asked of the database`, async () => {
        for (const [what, run] of [["overview", () => overview({}, { env })], ["customer page", () => customerPage(ids.plain, { env })], ["batch page", () => batchPage(batch, { env })]]) {
          assert.equal(await notFound(run), true, `${what}: 404`);
          assert.deepEqual(calls.filter((c) => /preview|status|batches|customers/.test(c)), [], `${what}: the database was not asked anything`);
        }
      });
    }

    it("a signed-in staff member who is not the owner sees 'Not available' and never a preview, even with the gate open", async () => {
      for (const run of [() => overview({}, { as: AS.sam, permissions: staffPerms }), () => customerPage(ids.plain, { as: AS.sam, permissions: staffPerms }), () => batchPage(batch, { as: AS.sam, permissions: staffPerms })]) {
        const html = await run();
        assert.match(text(html), /Not available/);
        assert.doesNotMatch(html, /data-testid="cleanup-/);
        assert.deepEqual(calls.filter((c) => /preview|status|batches/.test(c)), []);
      }
    });

    it("an address that is not an id is 'Not available', not an error", async () => {
      assert.match(text(await customerPage("not-an-id")), /Not available/);
      assert.match(text(await batchPage("not-an-id")), /Not available/);
    });
  });

  describe("the overview", () => {
    it("explains permanence, lists the import batches with a link to preview its removal, and holds NO deletion form", async () => {
      const html = await overview();
      const t = text(html);
      assert.match(t, /This tool exists only in the synthetic development database\. Deleting is permanent: there is no recycle bin\./);
      assert.match(t, /Database rows[\s\S]*Sign-in accounts[\s\S]*Stored files[\s\S]*Audit records/);
      assert.match(t, /this project keeps no file outside the database/);
      assert.match(t, /Imported/);
      const previewLink = tag(html, "preview-batch");
      assert.ok(previewLink && previewLink.includes(`href="/admin/test-data/batches/${batch}"`), "the committed import links to its preview");
      assert.equal(has(html, "cleanup-form"), false, "no deletion form on the overview");
      assert.equal(/typed_confirmation/.test(html), false);
      assert.equal(has(html, "preview-customer"), false, "no customer is listed until a search is made");
    });

    it("a search lists matching customers, each with a link to its OWN preview", async () => {
      const html = await overview({ q: "Plain Page" });
      assert.match(text(html), /Plain Page Customer/);
      assert.ok(tag(html, "preview-customer").includes(`href="/admin/test-data/customers/${ids.plain}"`));
    });

    it("says so, and offers no link, when the tool is installed but switched off in the database", async () => {
      setEnabled(db, false);
      try {
        const html = await overview({ q: "Plain Page" });
        assert.match(text(html), /installed but switched off in the database/);
        assert.equal(has(html, "preview-batch"), false);
        assert.equal(has(html, "preview-customer"), false);
      } finally {
        setEnabled(db, true);
      }
    });
  });

  describe("the batch preview", () => {
    it("shows exactly what the database reported: rows, orders, profiles, money and points, and nothing is claimed that the database did not say", async () => {
      const html = await batchPage(batch);
      const t = text(html);
      assert.ok(has(html, "cleanup-preview"));
      assert.match(t, /Orders\s*25/);
      assert.match(t, /Customer profiles deleted\s*19/);
      assert.match(t, /Customer profiles that stay\s*0/);
      assert.match(t, /QAR 106,334\.00/);
      assert.match(t, /QAR 91,346\.00/);
      assert.match(t, /QAR 14,988\.00/);
      assert.match(t, /Points awarded\s*10,632/);
      assert.match(t, /Import attachments \(files stored in the database\) private\.historical_import_attachments 21/);
      assert.match(t, /The database found nothing that makes this unsafe\. This is only a preview: nothing has been changed\./);
      assert.equal(has(html, "cleanup-blockers"), false);
      // every one of the 19 profiles is listed as deleted, by code and name
      assert.equal((html.match(/>Deleted</g) ?? []).length >= 19, true);
      // the delete protections that are switched off for the transaction are listed, collapsed
      assert.match(t, /delete protections that are switched off for the length of the deletion, then back on/);
    });

    it("the confirmation form carries ONLY the batch id and the preview's fingerprint, asks for the database's own phrase, and its button is disabled until it is typed", async () => {
      const html = await batchPage(batch);
      const fingerprint = q(`select admin.synthetic_batch_preview('${batch}') ->> 'fingerprint'`.replace(/^select (.*)$/, "select to_json($1)::text"));
      const form = /<form[^>]*data-testid="cleanup-form"[\s\S]*?<\/form>/.exec(html)[0];
      assert.deepEqual([...form.matchAll(/<input[^>]*type="hidden"[^>]*name="([^"]+)"[^>]*value="([^"]*)"/g)].map((m) => [m[1], m[2]]).sort(), [["batch_id", batch], ["fingerprint", fingerprint]].sort());
      assert.match(text(form), /Type DELETE IMPORT 25 ORDERS 19 CUSTOMERS to confirm/);
      assert.match(form, /name="typed_confirmation"[^>]*autoComplete="off"|autoComplete="off"[^>]*name="typed_confirmation"/);
      assert.match(form, /<button[^>]*type="submit"[^>]*disabled=""[^>]*>[\s\S]*?Permanently delete this import/);
      assert.doesNotMatch(form, /name="acknowledge"/, "a synthetic import does not ask for the extra acknowledgement");
      assert.doesNotMatch(form, /name="(table|ids|where|all|total|phrase)"/);
    });

    it("a blocker closes the form: the reason is on screen, the input and the button are disabled, and nothing can be typed to get past it", async () => {
      const z = read(`select customer_id from private.historical_customers where batch_id = '${batch}' order by customer_id limit 1`);
      db.commit(`insert into public.customer_accounts (user_id, customer_id, linked_via) values ('${ID.sam}', '${z}', 'admin');`);
      try {
        const html = await batchPage(batch);
        assert.ok(has(html, "cleanup-blockers"));
        assert.match(text(html), /Blocked: nothing can be deleted yet/);
        assert.match(text(html), /staff account or is also linked to another profile\. It must not be affected\./);
        const form = /<form[^>]*data-testid="cleanup-form"[\s\S]*?<\/form>/.exec(html)[0];
        assert.match(form, /name="typed_confirmation"[^>]*disabled=""|disabled=""[^>]*name="typed_confirmation"/);
        assert.match(form, /<button[^>]*disabled=""/);
        assert.match(text(form), /Blocked: resolve the items above first\. Nothing can be deleted\./);
      } finally {
        db.commit(`delete from public.customer_accounts where user_id = '${ID.sam}' and customer_id = '${z}';`);
      }
    });

    it("an import that no longer exists is said plainly, with nothing changed", async () => {
      assert.match(text(await batchPage("00000000-0000-4000-8000-000000000099")), /That import could not be found\. It may already have been removed\. Nothing was changed\./);
    });
  });

  describe("the customer preview", () => {
    it("shows the profile with masked contact details, what is deleted, and a form that carries only the customer's id and the fingerprint", async () => {
      const html = await customerPage(ids.plain);
      const t = text(html);
      assert.match(t, /Delete a test customer/);
      assert.match(t, /C\d{2}\d{5,} · Plain Page Customer/);
      assert.doesNotMatch(html, /plain\.page@example\.test|\+97455558801/, "the full address and phone number are never on the page");
      assert.match(t, /Customer profiles deleted\s*1/);
      const form = /<form[^>]*data-testid="cleanup-form"[\s\S]*?<\/form>/.exec(html)[0];
      assert.deepEqual([...form.matchAll(/<input[^>]*type="hidden"[^>]*name="([^"]+)"/g)].map((m) => m[1]).sort(), ["customer_id", "fingerprint"]);
      assert.match(text(form), /Type DELETE TEST CUSTOMER C\d{2}\d{5,} to confirm/);
      assert.doesNotMatch(form, /name="acknowledge"/);
    });

    it("a record that does NOT look synthetic shows the extra acknowledgement and asks for a different phrase", async () => {
      const html = await customerPage(ids.real);
      const form = /<form[^>]*data-testid="cleanup-form"[\s\S]*?<\/form>/.exec(html)[0];
      assert.match(text(form), /This does not look like synthetic test data/);
      assert.match(form, /type="checkbox"[^>]*name="acknowledge"[^>]*value="yes"/);
      assert.match(text(form), /Type DELETE NON-SYNTHETIC CUSTOMER C\d{2}\d{5,} to confirm/);
      assert.match(text(html), /Looks synthetic/);
    });

    it("a staff-linked account is shown as KEPT, with the reason", async () => {
      const t = text(await customerPage(ids.linked));
      assert.match(t, /Staff account: it is NEVER deleted\. Only its link to this customer is removed\./);
      assert.match(t, /Staff accounts and accounts that belong to another profile are never deleted/);
    });

    it("a customer the import created cannot be deleted alone: the page says why and the form is closed", async () => {
      const z = read(`select customer_id from private.historical_customers where batch_id = '${batch}' order by customer_id limit 1`);
      const html = await customerPage(z);
      assert.match(text(html), /created by, or took part in, a historical import\. Remove it together with its import batch, not on its own\./);
      const form = /<form[^>]*data-testid="cleanup-form"[\s\S]*?<\/form>/.exec(html)[0];
      assert.match(form, /<button[^>]*disabled=""/);
    });

    it("a customer who no longer exists is said plainly", async () => {
      assert.match(text(await customerPage("00000000-0000-4000-8000-000000000098")), /That customer could not be found\. It may already have been deleted\. Nothing was changed\./);
    });
  });

  describe("the entry points", () => {
    it("the customer page offers 'Delete test customer…' only with the gate open AND the permission; the navigation likewise", async () => {
      const link = `href="/admin/test-data/customers/${ids.plain}"`;
      const open = await render(pages.customerDetail, { params: Promise.resolve({ id: ids.plain }) });
      assert.ok(open.includes(link), "the owner, gate open: the link");
      assert.match(open, /href="\/admin\/test-data"[^>]*>[\s\S]*?Test data/, "and the navigation entry");
      const closed = await render(pages.customerDetail, { params: Promise.resolve({ id: ids.plain }) }, { env: {} });
      assert.equal(closed.includes(link), false, "gate closed: no link");
      assert.equal(/href="\/admin\/test-data"/.test(closed), false, "gate closed: no navigation entry");
      const production = await render(pages.customerDetail, { params: Promise.resolve({ id: ids.plain }) }, { env: { ...OPEN, VERCEL_ENV: "production" } });
      assert.equal(production.includes(link), false, "Production: no link, whatever is set");
      assert.equal(/href="\/admin\/test-data"/.test(production), false);
      const staff = await render(pages.customerDetail, { params: Promise.resolve({ id: ids.plain }) }, { as: AS.sam, permissions: staffPerms });
      assert.equal(staff.includes(link), false, "an ordinary staff member: no link");
      assert.equal(/href="\/admin\/test-data"/.test(staff), false, "an ordinary staff member: no navigation entry");
    });

    it("the owner holds the permission and ordinary staff do not (what the pages read from the database)", () => {
      assert.equal(ownerPerms.has("synthetic.cleanup"), true);
      assert.equal(staffPerms.has("synthetic.cleanup"), false);
    });
  });
});
