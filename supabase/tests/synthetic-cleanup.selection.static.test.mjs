// SELECT AND DELETE ON THE CUSTOMERS AND ORDERS PAGES (PLAT-0010): the facts about the SOURCE, checked against the files themselves (no database, no browser).
//   * the new database functions are DEV-only like the rest, and no migration can carry them
//   * the website's side: fixed gateway statements, write calls, typed wrappers, three server actions that ask requireStaff, the gate and the permission first
//   * the pages draw the controls only when the website AND the database say the cleanup is on; the client components can reach nothing on the server but the actions
//   * what the owner reads in the dialog is what the database answered (no figure is computed in the browser)
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { ROOT } from "./support/browser.mjs";

const read = (rel) => readFileSync(join(ROOT, rel), "utf8");
const strip = (text) => text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/[^\n]*/g, "$1");
const stripSql = (text) => text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/--[^\n]*/g, "");
const walk = (dir, accept) => {
  const out = [];
  for (const e of readdirSync(join(ROOT, dir), { withFileTypes: true })) {
    const rel = `${dir}/${e.name}`;
    if (e.isDirectory()) {
      if (!["node_modules", ".next", ".git"].includes(e.name)) out.push(...walk(rel, accept));
    } else if (accept(rel)) out.push(rel);
  }
  return out;
};

const gateway = read("src/lib/staff/gateway.ts");
const api = read("src/lib/staff/api.ts");
const actions = strip(read("src/lib/staff/synthetic-actions.ts"));
const install = stripSql(read("supabase/dev-only/synthetic-cleanup/install.sql"));
const stmt = (name) => new RegExp(`^\\s*${name}: "([^"]+)",$`, "m").exec(gateway)?.[1];

describe("the new database functions are DEV-only like the rest", () => {
  it("no migration mentions them, and the dev-only folder still holds exactly the four scripts", () => {
    for (const m of walk("supabase/migrations", (p) => p.endsWith(".sql"))) {
      assert.doesNotMatch(read(m), /synthetic_(selection|run|remainder)|plan_selection/i, m);
    }
    assert.deepEqual(
      readdirSync(join(ROOT, "supabase/dev-only/synthetic-cleanup")).sort(),
      ["disable.sql", "enable.sql", "install.sql", "uninstall.sql"],
    );
  });

  it("the two staff functions are granted exactly like the others (never public, anon or the service role) and the uninstaller removes every new function", () => {
    assert.match(install, /'admin\.synthetic_selection_preview\(uuid\[\], uuid\[\]\)', 'admin\.synthetic_selection_delete\(uuid\[\], uuid\[\], text, text, boolean\)'\] loop/);
    const uninstall = stripSql(read("supabase/dev-only/synthetic-cleanup/uninstall.sql"));
    for (const name of ["admin.synthetic_selection_delete(uuid[], uuid[], text, text, boolean)", "admin.synthetic_selection_preview(uuid[], uuid[])", "private.synthetic_run(text, uuid, uuid[], uuid[], text, text, boolean)", "private.synthetic_plan_selection(uuid[], uuid[])", "private.synthetic_remainder_digest(uuid[], uuid[], uuid[], uuid, uuid[])"]) {
      assert.ok(uninstall.includes(`drop function if exists ${name};`), name);
    }
  });

  it("the registry is the original 36 tables plus the seven REFUND tables (PLAT-0011, with the recoverable product cost) and nothing else; the import tables learned only a partial removal (by orders and by customers)", () => {
    const registry = /create or replace function private\.synthetic_registry\(\)[\s\S]*?\n\$\$;/.exec(install)[0];
    const tables = [...registry.matchAll(/\(\d+, '((?:public|private)\.[a-z_]+)'/g)].map((m) => m[1]);
    assert.equal(tables.length, 51);
    assert.equal(new Set(tables).size, 51);
    // the seven additions are exactly the refund tables; every other table is one of the original 36
    const REFUND_TABLES = ["public.order_refund_items", "private.refund_loyalty", "private.order_refund_events", "private.order_refund_details", "private.refund_import_provenance", "private.refund_cost_recoveries", "public.order_refunds"];
    for (const t of REFUND_TABLES) assert.ok(tables.includes(t), t);
    // PLAT-0013 added three more (packages, package updates, their authors, PayLater approvals); they are registered so a deletion counts and removes them
    const SIMPLIFY_TABLES = ["public.order_packages", "public.order_package_events", "private.order_package_event_authors", "private.order_paylater", "private.order_cashback"];
    for (const t of SIMPLIFY_TABLES) assert.ok(tables.includes(t), t);
    // PLAT-0025 registered three more private tables (Amount paid now, package labels, archived packages)
    const PLAT25_TABLES = ["private.order_amount_paid_now", "private.order_package_labels", "private.order_package_archive"];
    for (const t of PLAT25_TABLES) assert.ok(tables.includes(t), t);
    assert.equal(tables.filter((t) => !REFUND_TABLES.includes(t) && !SIMPLIFY_TABLES.includes(t) && !PLAT25_TABLES.includes(t)).length, 36);
    for (const name of ["historical_orders", "historical_import_attachments", "historical_import_rows", "historical_import_groups", "historical_customers"]) {
      const row = new RegExp(`'private\\.${name}'[^\\n]*(?:\\n[^\\n]*)?`).exec(registry)[0];
      assert.match(row, /batch_id = \$4 or /, `${name}: the whole-import rule is unchanged and still first`);
    }
    // the import's own record, its decisions and every other table keep their original predicates
    assert.match(registry, /'private\.historical_import_resolutions',  'Import decisions', 'batch_id = \$4'\)/);
    assert.match(registry, /'private\.historical_import_batches',      'Import batch record', 'id = \$4'\)/);
  });

  it("the plan refuses what it cannot do safely: a negative balance for a profile that stays, a selection over 500, a record that no longer exists", () => {
    const plan = /create or replace function private\.synthetic_plan_selection\([\s\S]*?\n\$\$;/.exec(install)[0];
    assert.match(plan, /c_max constant integer := 500;/);
    assert.match(plan, /'kept_balance_negative'/);
    assert.match(plan, /no longer exist \(someone may already have deleted them\)/);
    assert.match(plan, /errcode = 'P0002'/);
    assert.doesNotMatch(plan, /\bdelete from\b|\binsert into\b|\bupdate [a-z_.]+ set\b|execute format/i, "a plan reads and writes nothing");
  });
});

describe("the website's side", () => {
  it("two fixed gateway statements with bound uuid[] parameters, each defined once; the delete is a WRITE call and not keyed; the preview is neither", () => {
    assert.equal(stmt("synthetic_selection_preview"), "select admin.synthetic_selection_preview($1::uuid[], $2::uuid[]) as r");
    assert.equal(stmt("synthetic_selection_delete"), "select admin.synthetic_selection_delete($1::uuid[], $2::uuid[], $3::text, $4::text, $5::boolean) as r");
    for (const name of ["synthetic_selection_preview", "synthetic_selection_delete"]) assert.equal((gateway.match(new RegExp(`^\\s*${name}:`, "gm")) ?? []).length, 1, name);
    const writes = /const WRITE_CALLS[\s\S]*?\]\);/.exec(gateway)[0];
    const keyed = /const KEYED_CALLS[\s\S]*?\]\);/.exec(gateway)[0];
    assert.match(writes, /"synthetic_selection_delete"/);
    assert.doesNotMatch(writes, /synthetic_selection_preview/);
    assert.doesNotMatch(keyed, /synthetic/);
  });

  it("the typed wrappers call exactly those statements", () => {
    assert.match(api, /syntheticSelectionPreview: \(customerIds: readonly string\[\], orderIds: readonly string\[\]\) => call<CleanupPreview>\("synthetic_selection_preview", \[customerIds, orderIds\]\)/);
    assert.match(api, /syntheticSelectionDelete: \(customerIds: readonly string\[\], orderIds: readonly string\[\], fingerprint: string, confirmation: string, acknowledgeNonSynthetic: boolean\) =>\s*call<CleanupResult>\("synthetic_selection_delete", \[customerIds, orderIds, fingerprint, confirmation, acknowledgeNonSynthetic\]\)/);
  });

  it("only the cleanup's own files call the selection wrappers", () => {
    const users = walk("src", (p) => /\.(ts|tsx)$/.test(p)).filter((p) => /syntheticSelectionDelete|syntheticSelectionPreview|synthetic_selection_(delete|preview)/.test(strip(read(p))));
    assert.deepEqual(users.sort(), ["src/lib/staff/api.ts", "src/lib/staff/gateway.ts", "src/lib/staff/synthetic-actions.ts"]);
  });

  it("the three new actions: the delete goes through run() (requireStaff, gate, permission, then the database); the two read-only ones through guarded() with the same three steps", () => {
    const guarded = /async function guarded[\s\S]*?\n}\n/.exec(actions)[0];
    const at = (code, needle) => code.search(needle);
    assert.ok(at(guarded, /await requireStaff\(nextPath\)/) >= 0);
    assert.ok(at(guarded, /await requireStaff\(nextPath\)/) < at(guarded, /syntheticCleanupGate\(process\.env\)/));
    assert.ok(at(guarded, /syntheticCleanupGate\(process\.env\)/) < at(guarded, /ctx\.can\(SYNTHETIC_CLEANUP_PERMISSION\)/));
    assert.ok(at(guarded, /ctx\.can\(SYNTHETIC_CLEANUP_PERMISSION\)/) < at(guarded, /await work\(ctx\)/));
    assert.match(guarded, /failureState\(error\)/, "a failure is a fixed or business-rule sentence");
    const del = /export async function deleteSelectionAction[\s\S]*?\n}\n/.exec(actions)[0];
    assert.match(del, /return run\(/);
    assert.match(del, /readSelectionDeletionForm\(formData\)/);
    assert.match(del, /if \(!form\) return BAD_FORM/);
    assert.match(del, /api\.syntheticSelectionDelete\(form\.customers, form\.orders, form\.fingerprint, form\.typed, form\.acknowledge\)/);
    for (const name of ["previewSelectionAction", "resolveMatchingAction"]) {
      const body = new RegExp(`export async function ${name}[\\s\\S]*?\\n}\\n`).exec(actions)[0];
      assert.match(body, /return guarded\(/, `${name} goes through guarded()`);
    }
    assert.match(/export async function previewSelectionAction[\s\S]*?\n}\n/.exec(actions)[0], /cleanSelection\(customerIds, orderIds\)/, "the ids are cleaned before the database is called");
  });

  it("'select all matching' reads the list through the page's own database functions with the page's own parsers, and never builds SQL", () => {
    const resolve = /export async function resolveMatchingAction[\s\S]*?\n}\n/.exec(actions)[0];
    assert.match(resolve, /api\.listCustomersPage\(/);
    assert.match(resolve, /api\.listOrdersOverview\(/);
    assert.match(resolve, /parseCustomersListQuery\(raw/);
    assert.match(resolve, /parseOrdersListQuery\(raw/);
    assert.match(resolve, /first\.total > MAX_SELECTION/);
    assert.match(resolve, /ids\.size !== first\.total/, "a list that changed while it was read selects nothing");
    assert.doesNotMatch(actions, /\bpg\b|Pool|\.query\(|delete from/i);
  });
});

describe("the pages and the client components", () => {
  for (const page of ["src/app/admin/customers/page.tsx", "src/app/admin/orders/page.tsx"]) {
    it(`${page}: every control is drawn only when deletionControlsAvailable said yes, and the page keeps its own columns`, () => {
      const code = strip(read(page));
      assert.match(code, /const deletable = await deletionControlsAvailable\(\{ api, can \}\);/);
      for (const name of ["SelectModeButton", "SelectionBar", "ScopeGuard", "DeletionHost", "SelectableRegion"]) {
        const rows = code.split("\n");
        const uses = rows.map((l, i) => (new RegExp(`<${name}\\b`).test(l) ? i : -1)).filter((i) => i >= 0);
        assert.ok(uses.length >= 1, `${page} uses ${name}`);
        for (const i of uses) assert.match(rows.slice(Math.max(0, i - 2), i + 1).join("\n"), /deletable \?/, `${name} is only drawn when deletable: ${rows[i].trim()}`);
      }
      for (const prop of ["rowSelect", "selectHeader"]) assert.match(code, new RegExp(`${prop}=\\{deletable \\?`), `${prop} is only given when deletable`);
      if (page.includes("customers")) assert.match(code, /rowActions=\{deletable \?/, "rowActions is only given when deletable");
      else {
        // the Orders page's action column also holds the owner's Refund link (PLAT-0011): it exists for the owner's refund permission, but the DELETE icon in it is still drawn only when deletable
        assert.match(code, /rowActions=\{\s*deletable \|\| canIssueRefunds\s*\?/, "rowActions exists only when deletion or refunds are available");
        assert.match(code, /\{deletable \? <RowDelete kind="orders"/, "the delete icon is only drawn when deletable");
      }
    });
  }

  it("deletion-controls.ts asks the website's gate first, the permission second and the database last; anything unknown is 'no'", () => {
    const code = strip(read("src/lib/staff/deletion-controls.ts"));
    assert.match(code, /^import "server-only";/);
    const gate = code.search(/syntheticCleanupGate\(process\.env\)\.available/);
    const permission = code.search(/can\(SYNTHETIC_CLEANUP_PERMISSION\)/);
    const status = code.search(/api\.syntheticStatus\(\)/);
    assert.ok(gate >= 0 && gate < permission && permission < status);
    assert.match(code, /status\.value\.installed === true && status\.value\.enabled === true && status\.value\.selection === true/);
  });

  it("the client components reach nothing on the server except the server actions: no gateway, no api, no session, no database, no environment", () => {
    for (const file of walk("src/components/admin/selection", (p) => /\.(ts|tsx)$/.test(p))) {
      const code = strip(read(file));
      assert.doesNotMatch(code, /from "@\/lib\/staff\/(gateway|api|session|deletion-controls)"|from "server-only"|process\.env|\bpg\b/, file);
      for (const m of code.matchAll(/from "(@\/lib\/[^"]+)"/g)) {
        assert.ok(["@/lib/staff/selection", "@/lib/staff/synthetic-actions", "@/lib/staff/synthetic-cleanup", "@/lib/platform/money", "@/components/account/ui"].includes(m[1]), `${file} imports ${m[1]}`);
      }
    }
    for (const file of ["store.ts", "controls.tsx", "delete-dialog.tsx"]) assert.match(read(`src/components/admin/selection/${file}`).trimStart(), /^"use client";/, file);
  });

  it("what the dialog shows is the database's answer: no money or points are computed in the browser", () => {
    const impact = strip(read("src/components/admin/selection/impact.tsx"));
    assert.doesNotMatch(impact, /reduce\(\(sum, [a-z]+\) => sum \+ [a-z.]*(minor|payment|point)/i, "no figure is summed from rows");
    for (const field of ["f.payments_minor", "f.recognised_revenue_minor", "f.direct_cost_minor", "f.profit_minor", "f.loyalty_points_net", "f.loyalty_entries"]) assert.ok(impact.includes(field), field);
  });

  it("the delete is never sent from a row click or a checkbox: only the dialog's own form submits (the database's confirmation words go with the button, not typed)", () => {
    const controls = strip(read("src/components/admin/selection/controls.tsx"));
    assert.doesNotMatch(controls, /deleteSelectionAction|previewSelectionAction/, "the boxes, icons and bar only open the dialog");
    const dialog = strip(read("src/components/admin/selection/delete-dialog.tsx"));
    assert.match(dialog, /isDeletionReady\(\{ blocked, typed: preview\.confirm_phrase, phrase: preview\.confirm_phrase, needsAck: preview\.needs_ack, acknowledged \}\)/);
    assert.match(dialog, /<Submit pending=\{pending\} tone="danger" pendingLabel="Deleting…" disabled=\{!ready\}>/);
    assert.match(dialog, /<input type="hidden" name="typed_confirmation" value=\{preview\.confirm_phrase\} \/>/, "no sentence is typed: the database's words are sent by the button");
    assert.doesNotMatch(dialog, /Type .* to confirm/, "the owner does not type a sentence");
  });
});
