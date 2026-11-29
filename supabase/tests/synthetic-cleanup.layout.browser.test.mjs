// THE TEST DATA PAGES IN A REAL BROWSER, at a desktop (1280), a laptop (1024), a tablet (768) and a phone (390 and 360) width. The pages are the real pages, drawn with the
// answers of the real database functions (support/synthetic-cleanup-fixture.mjs: the DEV-only SQL installed, the synthetic import committed) and styled with the website's own
// compiled stylesheet from a real production build. The staff area needs a real second factor, so the pages are not reached through a login; their markup and CSS are what
// is measured here. (What typing the phrase does is the rule `isDeletionReady`, proved exhaustively in synthetic-cleanup-lib.test.mjs; the SERVER refuses a wrong phrase
// whatever the button does, proved in synthetic-cleanup.db.test.mjs.)
//
// What it proves, at every width: nothing scrolls sideways (with every "details" list opened too: the long table and guard names must wrap); the warning, the totals and the
// rows-per-table table come BEFORE the permanent-deletion form, and the form is the last thing on the page; the danger button and the phrase box are on screen, never cut,
// and tall enough to tap; the button is DISABLED (nothing typed); a blocker is shown above the form and the form is closed (box and button disabled); the extra
// acknowledgement for a record that does not look synthetic comes before the phrase box; the overview has no deletion form at all.
// When M1_SCREENSHOT_DIR is set, screenshots are written for the owner's review.
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, readdirSync } from "node:fs";
import { createRequire, register } from "node:module";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { findPgBin } from "./harness.mjs";
import { AS, ID } from "./fixtures.mjs";
import { ensureBuild, loadPlaywright, ROOT } from "./support/browser.mjs";
import { CLEANUP_IDS, startCleanupDatabase } from "./support/synthetic-cleanup-fixture.mjs";

const playwright = loadPlaywright();
const haveServer = Boolean(findPgBin());
if (!haveServer && process.env.M1_REQUIRE_PG === "1") throw new Error("M1_REQUIRE_PG=1 but no PostgreSQL server programs were found (set PG_BIN)");
const skip = !playwright ? "Playwright is not installed (it is not a project dependency); CI installs a pinned copy" : !haveServer ? "no PostgreSQL server programs" : false;
const suite = skip ? describe.skip : describe;

register("./support/page-render-loader.mjs", import.meta.url);
const require = createRequire(import.meta.url);
const { renderToStaticMarkup } = require("react-dom/server");

const SHOTS = process.env.M1_SCREENSHOT_DIR || null;
const REF = "abcdefghijklmnopqrst";
const OPEN = { SYNTHETIC_CLEANUP_ENABLED: "true", SYNTHETIC_CLEANUP_PROJECT_REF: REF, NEXT_PUBLIC_SUPABASE_URL: `https://${REF}.supabase.co`, VERCEL_ENV: "preview" };
const T = (id) => `[data-testid="${id}"]`;
const FORM = `${T("cleanup-form")}`;
const WIDTHS = [
  ["desktop", { width: 1280, height: 900 }],
  ["laptop", { width: 1024, height: 768 }],
  ["tablet", { width: 768, height: 1024 }],
  ["phone", { width: 390, height: 844 }],
  ["small-phone", { width: 360, height: 740 }],
];

suite("the Test data pages in a real browser: desktop, laptop, tablet and phone widths", { skip }, () => {
  let fx;
  let browser;
  let css = "";
  let ownerPerms;
  const pages = {};
  const html = {};
  const ids = CLEANUP_IDS;

  const apiFor = (as) => ({
    syntheticStatus: async () => fx.q("select admin.synthetic_cleanup_status()::text", as),
    syntheticBatchPreview: async (id) => fx.q(`select admin.synthetic_batch_preview('${id}')::text`, as),
    syntheticCustomerPreview: async (id) => fx.q(`select admin.synthetic_customer_preview('${id}')::text`, as),
    histListBatches: async () => fx.q("select admin.hist_list_batches()::text", as),
    searchCustomers: async (query, limit) => fx.q(`select coalesce(jsonb_agg(row_to_json(t)::jsonb), '[]'::jsonb)::text from admin.search_customers('${query.replaceAll("'", "''")}', ${limit}) t`, as),
  });
  async function draw(page, props) {
    const saved = {};
    for (const k of Object.keys(OPEN)) {
      saved[k] = process.env[k];
      process.env[k] = OPEN[k];
    }
    globalThis.__M1_STAFF__ = { staff: { email: "owner@example.test" }, permissions: ownerPerms, api: apiFor(AS.olivia) };
    try {
      return renderToStaticMarkup(await page.default(props));
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  }
  const document = (body) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style></head><body>${body}</body></html>`;

  before(async () => {
    ensureBuild();
    const cssDir = join(ROOT, ".next", "static", "css");
    css = readdirSync(cssDir).filter((f) => f.endsWith(".css")).map((f) => readFileSync(join(cssDir, f), "utf8")).join("\n");
    assert.ok(css.length > 10_000, "the compiled stylesheet was found");
    fx = await startCleanupDatabase();
    ownerPerms = fx.perms(AS.olivia);
    pages.overview = await import("../../src/app/admin/test-data/page.tsx");
    pages.customer = await import("../../src/app/admin/test-data/customers/[id]/page.tsx");
    pages.batch = await import("../../src/app/admin/test-data/batches/[id]/page.tsx");

    html.overview = document(await draw(pages.overview, { searchParams: Promise.resolve({ q: "Plain Page" }) }));
    html.batch = document(await draw(pages.batch, { params: Promise.resolve({ id: fx.batch }) }));
    html.customer = document(await draw(pages.customer, { params: Promise.resolve({ id: ids.plain }) }));
    html.customerAck = document(await draw(pages.customer, { params: Promise.resolve({ id: ids.real }) }));
    html.customerLinked = document(await draw(pages.customer, { params: Promise.resolve({ id: ids.linked }) }));
    // a customer the import created cannot be deleted alone; and a staff account linked to an imported profile blocks the whole batch
    const imported = fx.read(`select customer_id from private.historical_customers where batch_id = '${fx.batch}' order by customer_id limit 1`);
    html.customerImported = document(await draw(pages.customer, { params: Promise.resolve({ id: imported }) }));
    fx.db.commit(`insert into public.customer_accounts (user_id, customer_id, linked_via) values ('${ID.sam}', '${imported}', 'admin');`);
    html.batchBlocked = document(await draw(pages.batch, { params: Promise.resolve({ id: fx.batch }) }));
    fx.db.commit(`delete from public.customer_accounts where user_id = '${ID.sam}' and customer_id = '${imported}';`);

    browser = await playwright.chromium.launch({ args: ["--no-sandbox"] });
    if (SHOTS) mkdirSync(SHOTS, { recursive: true });
  });
  after(async () => {
    await browser?.close();
    fx?.db.stop();
  });

  async function open(name, viewport) {
    const context = await browser.newContext({ viewport, deviceScaleFactor: SHOTS ? 2 : 1 });
    const p = await context.newPage();
    await p.setContent(html[name], { waitUntil: "load" });
    return { page: p, close: () => context.close() };
  }
  // The VISIBLE element: a table that turns into cards on a phone is in the page twice, and only one of the two is shown.
  const box = async (p, selector) => {
    const b = await p.locator(`${selector}:visible`).first().boundingBox();
    assert.ok(b, `${selector} is on the page and visible`);
    return b;
  };
  const sideways = (p) =>
    p.evaluate(() => ({ page: document.documentElement.scrollWidth - window.innerWidth, shell: Math.max(0, ...[...document.querySelectorAll(".admin-root")].map((el) => el.scrollWidth - el.clientWidth)) }));
  const openEverything = (p) => p.evaluate(() => document.querySelectorAll("details").forEach((d) => (d.open = true)));
  const shot = async (p, label, viewportName) => {
    if (SHOTS) await p.screenshot({ path: join(SHOTS, `test-data-${label}-${viewportName}.png`), fullPage: true });
  };

  for (const [label, viewport] of WIDTHS) {
    describe(`${label} (${viewport.width}px)`, () => {
      it("no page scrolls sideways, even with every collapsed list opened (long table and guard names wrap)", async () => {
        for (const name of ["overview", "batch", "batchBlocked", "customer", "customerAck", "customerLinked", "customerImported"]) {
          const { page, close } = await open(name, viewport);
          try {
            const closed = await sideways(page);
            assert.ok(closed.page <= 1 && closed.shell <= 1, `${name}: nothing sideways (${JSON.stringify(closed)})`);
            await openEverything(page);
            const opened = await sideways(page);
            assert.ok(opened.page <= 1 && opened.shell <= 1, `${name}, lists opened: nothing sideways (${JSON.stringify(opened)})`);
            await shot(page, name, label);
          } finally {
            await close();
          }
        }
      });

      it("the batch page: warning and totals first, the rows-per-table table next, and the deletion form LAST; the danger button and phrase box are whole, on screen and tall enough to tap; the button is disabled", async () => {
        const { page, close } = await open("batch", viewport);
        try {
          const preview = await box(page, T("cleanup-preview"));
          const form = await box(page, FORM);
          assert.ok(preview.y < form.y, "the preview is above the form");
          const heading = await page.getByText("What will be permanently deleted").first().boundingBox();
          assert.ok(heading && heading.y < form.y, "what will be deleted is shown before the form");
          const orders = await page.getByRole("heading", { name: /^Orders$/ }).first().boundingBox();
          assert.ok(orders && orders.y < form.y, "the list of orders is shown before the form");
          const lastBlock = await page.evaluate(() => {
            const form = document.querySelector('[data-testid="cleanup-form"]');
            const main = form.closest("main") ?? document.body;
            const after = [...main.querySelectorAll("section, table, form")].filter((el) => el !== form && !form.contains(el) && !el.contains(form) && el.getBoundingClientRect().top > form.getBoundingClientRect().bottom);
            return after.length;
          });
          assert.equal(lastBlock, 0, "nothing but the form's own section follows the form");

          const input = await box(page, `${FORM} input[name="typed_confirmation"]`);
          const button = await box(page, `${FORM} button[type="submit"]`);
          for (const [what, b] of [["phrase box", input], ["danger button", button]]) {
            assert.ok(b.x >= 0 && b.x + b.width <= viewport.width + 1, `${what} is inside the screen`);
            assert.ok(b.height >= 40, `${what} is tall enough to tap (${b.height}px)`);
          }
          assert.ok(input.y < button.y, "the phrase box is above the button");
          assert.ok(input.width >= Math.min(320, viewport.width - 80), `the phrase box uses the width of the screen (${input.width}px)`);
          assert.equal(await page.locator(`${FORM} button[type="submit"]`).first().isDisabled(), true, "nothing typed: the button is disabled");
          const clipped = await page.locator(`${FORM} button[type="submit"]`).first().evaluate((el) => el.scrollWidth - el.clientWidth);
          assert.ok(clipped <= 1, `the button's words are not cut (${clipped}px)`);
          const phrase = await page.locator(`${FORM} label[for="cleanup-phrase"]`).first().innerText();
          assert.match(phrase, /DELETE IMPORT 25 ORDERS 19 CUSTOMERS/, "the exact phrase is printed on the label");
          const labelBox = await box(page, `${FORM} label[for="cleanup-phrase"]`);
          assert.ok(labelBox.x >= 0 && labelBox.x + labelBox.width <= viewport.width + 1, "the phrase label is whole");
        } finally {
          await close();
        }
      });

      it("a blocker is shown ABOVE the form, and the form is closed: the box and the button are disabled", async () => {
        const { page, close } = await open("batchBlocked", viewport);
        try {
          const blockers = await box(page, T("cleanup-blockers"));
          const form = await box(page, FORM);
          assert.ok(blockers.y + blockers.height <= form.y + 1, "the blockers come before the form");
          assert.ok(blockers.x >= 0 && blockers.x + blockers.width <= viewport.width + 1, "the blockers are inside the screen");
          assert.match(await page.locator("body").innerText(), /Blocked: nothing can be deleted yet/, "the heading says nothing can be deleted");
          assert.match(await page.locator(T("cleanup-blockers")).first().innerText(), /staff account or is also linked to another profile\. It must not be affected\./, "and the blocker says why");
          assert.equal(await page.locator(`${FORM} input[name="typed_confirmation"]`).first().isDisabled(), true);
          assert.equal(await page.locator(`${FORM} button[type="submit"]`).first().isDisabled(), true);
          assert.match(await page.locator(FORM).first().innerText(), /Blocked: resolve the items above first\. Nothing can be deleted\./);
          await shot(page, "batchBlocked-top", label);
        } finally {
          await close();
        }
      });

      it("a record that does not look synthetic: the extra acknowledgement is shown before the phrase box, whole, and tappable; nothing is pre-ticked", async () => {
        const { page, close } = await open("customerAck", viewport);
        try {
          const fieldset = await box(page, `${FORM} fieldset`);
          const input = await box(page, `${FORM} input[name="typed_confirmation"]`);
          assert.ok(fieldset.y + fieldset.height <= input.y + 1, "the acknowledgement comes before the phrase box");
          assert.ok(fieldset.x >= 0 && fieldset.x + fieldset.width <= viewport.width + 1, "the acknowledgement is inside the screen");
          const checkbox = page.locator(`${FORM} input[type="checkbox"][name="acknowledge"]`).first();
          assert.equal(await checkbox.isChecked(), false, "nothing is pre-ticked");
          const label = await box(page, `${FORM} label[for="cleanup-ack"]`);
          if (viewport.width <= 400) assert.ok(label.height >= 40, `on a phone the acknowledgement's text is a large tap target (${label.height}px)`);
          assert.equal(await page.locator(`${FORM} button[type="submit"]`).first().isDisabled(), true);
        } finally {
          await close();
        }
      });

      it("a customer the import created: the page says to remove it with its import, and the form is closed", async () => {
        const { page, close } = await open("customerImported", viewport);
        try {
          assert.match(await page.locator("body").innerText(), /Remove it together with its import batch, not on its own\./);
          assert.equal(await page.locator(`${FORM} button[type="submit"]`).first().isDisabled(), true);
          assert.equal(await page.locator(`${FORM} input[name="typed_confirmation"]`).first().isDisabled(), true);
        } finally {
          await close();
        }
      });

      it("the overview: the warning and the import batches are shown, a link to each preview can be tapped, and there is NO deletion form", async () => {
        const { page, close } = await open("overview", viewport);
        try {
          assert.equal(await page.locator(FORM).count(), 0, "no deletion form on the overview");
          assert.equal(await page.locator('input[name="typed_confirmation"]').count(), 0);
          const link = await box(page, T("preview-batch"));
          assert.ok(link.x >= 0 && link.x + link.width <= viewport.width + 1, "the link is inside the screen");
          assert.ok(link.height >= 40, `the link is tall enough to tap (${link.height}px)`);
          const customer = await box(page, T("preview-customer"));
          assert.ok(customer.x >= 0 && customer.x + customer.width <= viewport.width + 1, "the customer link is inside the screen");
          assert.ok(customer.height >= 40, `the customer link is tall enough to tap (${customer.height}px)`);
          assert.match(await page.locator("body").innerText(), /Deleting is permanent: there is no recycle bin\./);
        } finally {
          await close();
        }
      });
    });
  }
});
