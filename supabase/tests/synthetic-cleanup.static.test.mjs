// SYNTHETIC TEST-DATA CLEANUP: the facts about the SOURCE that keep it out of Production, checked against the files themselves (no database, no browser).
//   * no migration can carry it, no script or workflow runs it, and the folder holds exactly what is documented
//   * the DEV-only SQL has its guards: the attestation first, installed disabled, privileged functions pinned, previews STABLE, no replica role, no TRUNCATE, only named guards switched off
//   * the website: five fixed gateway statements, the deletes are write calls, every action asks requireStaff first, then the gate, then the permission; the pages answer 404 when the gate is closed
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

const DEVONLY = "supabase/dev-only/synthetic-cleanup";
const INSTALL = read(`${DEVONLY}/install.sql`);
const INSTALL_CODE = stripSql(INSTALL);
const UNINSTALL = stripSql(read(`${DEVONLY}/uninstall.sql`));
const gateway = read("src/lib/staff/gateway.ts");
const api = read("src/lib/staff/api.ts");
const actions = read("src/lib/staff/synthetic-actions.ts");
const actionsCode = strip(actions);

describe("it can never ride along with a release", () => {
  it("no migration mentions the cleanup: not a function, not the permission, not the marker table, not the attestation", () => {
    const migrations = walk("supabase/migrations", (p) => p.endsWith(".sql"));
    assert.ok(migrations.length > 25, "the scan found the migrations");
    for (const m of migrations) {
      assert.doesNotMatch(read(m), /synthetic[._]cleanup|synthetic_(customer|batch|scope|plan|execute|registry|environment|selection|run|remainder)|install_synthetic_cleanup|supabase\/dev-only/i, m);
    }
  });

  it("the folder holds exactly the documented files: a README, the rehearsed rollback of the cost-recovery release, install / enable / disable / uninstall of the synthetic cleanup, and the same four of the test-record deletion", () => {
    const files = walk("supabase/dev-only", () => true).sort();
    assert.deepEqual(files, [
      "supabase/dev-only/README.md",
      "supabase/dev-only/refund-recovery/rollback.sql",
      `${DEVONLY}/disable.sql`,
      `${DEVONLY}/enable.sql`,
      `${DEVONLY}/install.sql`,
      `${DEVONLY}/uninstall.sql`,
      "supabase/dev-only/test-record-deletion/disable.sql",
      "supabase/dev-only/test-record-deletion/enable.sql",
      "supabase/dev-only/test-record-deletion/install.sql",
      "supabase/dev-only/test-record-deletion/uninstall.sql",
    ]);
  });

  it("nothing automated runs it: no package script, no workflow, no deployment setting, no migration listing mentions the dev-only folder", () => {
    for (const f of ["package.json", "vercel.json", "supabase/config.toml", ...walk(".github", () => true)]) {
      assert.doesNotMatch(read(f), /dev-only|synthetic-cleanup\/(install|enable)/, f);
    }
    const releaseGuide = read("supabase/release/README.md");
    assert.match(releaseGuide, /dev-only/, "the release guide documents it...");
    assert.match(releaseGuide, /never (a )?migration|not a migration/i, "...and says plainly that it is not a migration");
  });

  it("the standard SQL tooling would not pick it up: nothing under supabase/dev-only has a timestamped migration name", () => {
    for (const f of walk("supabase/dev-only", (p) => p.endsWith(".sql"))) assert.doesNotMatch(f.split("/").pop(), /^\d{12,}_/, f);
  });
});

describe("the DEV-only SQL has its guards", () => {
  it("refuses to install without the attestation, and the attestation check is the first statement", () => {
    const first = INSTALL_CODE.trim().split(/;\s*\n/)[0];
    assert.match(INSTALL_CODE.trim(), /^do \$guard\$/);
    assert.match(first, /current_setting\('m1\.install_synthetic_cleanup', true\) is distinct from 'this-is-the-synthetic-dev-database'/);
    assert.match(first, /raise exception 'Refusing to install/);
  });

  it("installs DISABLED: the marker defaults to off, is forced off on every install, has row level security and no API privilege", () => {
    assert.match(INSTALL_CODE, /create table if not exists private\.synthetic_environment[\s\S]*?enabled boolean not null default false/);
    assert.match(INSTALL_CODE, /kind text not null check \(kind = 'synthetic_dev'\)/);
    assert.match(INSTALL_CODE, /alter table private\.synthetic_environment enable row level security;/);
    assert.match(INSTALL_CODE, /revoke all on table private\.synthetic_environment from public, anon, authenticated, service_role;/);
    assert.match(INSTALL_CODE, /update private\.synthetic_environment set enabled = false/);
    assert.match(stripSql(read(`${DEVONLY}/enable.sql`)), /update private\.synthetic_environment set enabled = true/);
    assert.match(stripSql(read(`${DEVONLY}/disable.sql`)), /update private\.synthetic_environment set enabled = false/);
  });

  it("the permission is owner only", () => {
    assert.match(INSTALL_CODE, /insert into private\.role_permissions \(role_code, permission_code\) values \('owner', 'synthetic\.cleanup'\)/);
    assert.equal((INSTALL_CODE.match(/insert into private\.role_permissions/g) ?? []).length, 1, "one grant, to one role");
  });

  it("every function pins its search path; every staff-facing and executing function is security definer; previews and the plan helpers are STABLE; only the executor and the three wrappers are volatile", () => {
    const blocks = [...INSTALL_CODE.matchAll(/create or replace function ((?:admin|private)\.[a-z_]+)\(([\s\S]*?)\)\s*returns ([\s\S]*?)\$\$/g)];
    assert.ok(blocks.length >= 20, `found ${blocks.length} functions`);
    const volatile = new Set(["private.synthetic_execute", "private.synthetic_run", "admin.synthetic_customer_delete", "admin.synthetic_batch_delete", "admin.synthetic_selection_delete"]);
    for (const [head, name] of blocks) {
      assert.match(head, /set search_path = ''/, `${name} pins its search path`);
      if (name.startsWith("admin.")) assert.match(head, /security definer/, `${name} is security definer`);
      if (volatile.has(name)) assert.match(head, /\bvolatile\b/, `${name} is volatile`);
      else if (/preview|plan_|scope|financials|digest|orphan|trigger_state|status|coverage|guard\b/.test(name)) assert.match(head, /\b(stable|immutable)\b/, `${name} is read only`);
    }
    for (const preview of ["admin.synthetic_cleanup_status", "admin.synthetic_customer_preview", "admin.synthetic_batch_preview", "admin.synthetic_selection_preview"]) {
      const head = blocks.find((b) => b[1] === preview)[0];
      assert.match(head, /\bstable\b/, `${preview} is STABLE: PostgreSQL itself refuses a write inside it`);
    }
  });

  it("every function that does work starts by asking for the permission and the enabled marker", () => {
    assert.match(INSTALL_CODE, /create or replace function private\.synthetic_cleanup_guard\(\)[\s\S]*?perform private\.require_permission\('synthetic\.cleanup'\);[\s\S]*?where singleton and kind = 'synthetic_dev' and enabled/);
    for (const name of ["admin.synthetic_customer_preview", "admin.synthetic_batch_preview", "admin.synthetic_selection_preview"]) {
      const m = new RegExp(`function ${name.replace(".", "\\.")}\\([\\s\\S]*?begin\\s+perform private\\.synthetic_cleanup_guard\\(\\);`).exec(INSTALL_CODE);
      assert.ok(m, `${name} starts with the guard`);
    }
    assert.match(INSTALL_CODE, /create or replace function private\.synthetic_execute\([\s\S]*?begin\s+perform private\.synthetic_cleanup_guard\(\);/);
    assert.match(INSTALL_CODE, /create or replace function private\.synthetic_run\([\s\S]*?begin\s+perform private\.synthetic_cleanup_guard\(\);/, "the shared executor asks for the guard itself, whoever calls it");
    assert.match(INSTALL_CODE, /create or replace function admin\.synthetic_selection_delete\([\s\S]*?return private\.synthetic_run\('selection'/, "the selection delete goes through the shared executor and nothing else");
    assert.match(INSTALL_CODE, /create or replace function admin\.synthetic_cleanup_status\(\)[\s\S]*?begin\s+perform private\.require_permission\('synthetic\.cleanup'\);/);
  });

  it("the privileges: never public, never anon, never the service role; the staff functions only to the signed-in role and the gateway; the helpers to nobody", () => {
    assert.match(INSTALL_CODE, /execute format\('revoke all on function %s from public, anon, service_role', f\);\s*execute format\('grant execute on function %s to authenticated, m1_staff_gateway', f\);/);
    assert.doesNotMatch(INSTALL_CODE, /grant [^;]*\bto\b[^;]*\b(anon|public|service_role)\b/i);
    const helpers = [...INSTALL_CODE.matchAll(/create or replace function (private\.[a-z_]+)\(/g)].map((m) => m[1]);
    for (const helper of helpers) assert.match(INSTALL_CODE, new RegExp(`revoke all on function ${helper.replace(".", "\\.")}\\([^)]*\\) from public;`), `${helper} is closed to everyone`);
  });

  it("the tool never uses the replica role (it is unavailable on the hosted database and would switch off the foreign keys), never truncates, never switches off ALL triggers", () => {
    assert.doesNotMatch(INSTALL_CODE, /session_replication_role/i);
    assert.doesNotMatch(INSTALL_CODE, /\btruncate\b/i);
    assert.doesNotMatch(INSTALL_CODE, /disable trigger (all|user)/i);
    assert.doesNotMatch(INSTALL_CODE, /disable row level security|no force|bypassrls/i);
    // the only ALTER TABLE statements: the installation's own capability probe (switch ONE named guard off and on again, in the install transaction), and the executor's two
    // per-trigger statements (each by name, restored to the recorded state)
    const alters = [...INSTALL_CODE.matchAll(/\balter table\b[^;]*;/gi)].map((m) => m[0].replace(/\s+/g, " "));
    const real = alters.filter((a) => !/^alter table private\.synthetic_environment enable row level security;$/.test(a));
    assert.deepEqual(real.sort(), [
      "alter table public.payments disable trigger payments_append_only;",
      "alter table public.payments enable trigger payments_append_only;",
      "alter table %s disable trigger %I', trg.tbl, trg.name);",
      "alter table %s %s trigger %I', trg.tbl, case trg.state when 'O' then 'enable' when 'R' then 'enable replica' else 'enable always' end, trg.name);",
    ].sort());
    assert.match(INSTALL_CODE, /execute format\('alter table %s disable trigger %I', trg\.tbl, trg\.name\)/);
  });

  it("the only deletes are the registry's, one dynamic statement, and the sign-in accounts of the plan (with the database's own cascades)", () => {
    const deletes = [...INSTALL_CODE.matchAll(/\bdelete from [^;]*;/gi)].map((m) => m[0].replace(/\s+/g, " "));
    assert.deepEqual(deletes, ["delete from %s t where %s', reg.tbl, reg.pred) using v_customers, v_orders, v_users, v_batch, v_ledger;", "delete from auth.users where id = any(v_users);"]);
    assert.doesNotMatch(INSTALL_CODE, /\bdrop (table|function|schema|trigger|policy)\b/i, "installing never drops anything");
    assert.deepEqual([...INSTALL_CODE.matchAll(/\bupdate [a-z_.]+/gi)].map((m) => m[0].toLowerCase()), ["update private.synthetic_environment"], "installing updates nothing but its own marker");
  });

  it("the executor locks, rechecks and verifies: one cleanup at a time, tables locked against writers, impact recomputed under the lock, fingerprint and confirmation checked, rows counted against the preview, guards restored and proven, orphans and unrelated records compared", () => {
    const body = /create or replace function private\.synthetic_run\([\s\S]*?\n\$\$;/.exec(INSTALL_CODE)[0];
    const order = [
      "synthetic_cleanup_guard", "pg_try_advisory_xact_lock", "lock_timeout", "lock table", "synthetic_plan_customer", "synthetic_plan_selection", "the cleanup is blocked|this cleanup is blocked",
      "the impact has changed", "does not look like synthetic data", "the confirmation does not match", "synthetic_trigger_state", "synthetic_orphan_counts", "synthetic_unrelated_digest", "synthetic_remainder_digest",
      "disable trigger", "delete from %s t where %s", "enable", "a guard trigger was not restored", "delete from auth.users", "the cleanup would leave orphaned rows",
      "an unrelated record changed", "does not add up", "private.audit",
    ];
    let at = -1;
    for (const needle of order) {
      const m = new RegExp(needle).exec(body.slice(at + 1));
      assert.ok(m, `the executor contains: ${needle}`);
      at += 1 + m.index;
    }
    assert.match(body, /pg_try_advisory_xact_lock\(hashtextextended\('m1\.synthetic_cleanup', 0\)\)/, "a global, non-queueing lock");
    assert.match(body, /share row exclusive mode/, "writers are locked out of the affected tables");
    assert.match(body, /exception when lock_not_available then[\s\S]*?using errcode = '55000'/, "a busy database is a clear refusal, not a hang");
    assert.match(body, /private\.audit\('synthetic_cleanup\.' \|\| p_kind \|\| '_deleted'/, "one audit entry, written last");
  });

  it("the audit entry carries identifiers and counts only", () => {
    const summary = /summary := jsonb_build_object\(([\s\S]*?)\);\s*perform private\.audit/.exec(INSTALL_CODE)[1];
    for (const word of ["name", "phone", "email", "full_name", "address"]) assert.doesNotMatch(summary, new RegExp(`'${word}'`), word);
  });

  it("uninstalling drops only what the install created (every dropped name is a synthetic_* object) and deletes no business data", () => {
    const drops = [...UNINSTALL.matchAll(/\bdrop (function|table) if exists ([a-z_.]+)/gi)].map((m) => m[2]);
    assert.ok(drops.length >= 20);
    for (const name of drops) assert.match(name, /^(admin|private)\.synthetic_/, name);
    assert.deepEqual([...UNINSTALL.matchAll(/\bdelete from ([a-z_.]+)/gi)].map((m) => m[1]).sort(), ["private.permissions", "private.role_permissions"]);
  });
});

describe("the website's side", () => {
  const stmt = (name) => new RegExp(`^\\s*${name}: "([^"]+)",$`, "m").exec(gateway)?.[1];
  it("five fixed gateway statements, exactly as documented, each defined once", () => {
    assert.equal(stmt("synthetic_status"), "select admin.synthetic_cleanup_status() as r");
    assert.equal(stmt("synthetic_customer_preview"), "select admin.synthetic_customer_preview($1::uuid) as r");
    assert.equal(stmt("synthetic_batch_preview"), "select admin.synthetic_batch_preview($1::uuid) as r");
    assert.equal(stmt("synthetic_customer_delete"), "select admin.synthetic_customer_delete($1::uuid, $2::text, $3::text, $4::boolean) as r");
    assert.equal(stmt("synthetic_batch_delete"), "select admin.synthetic_batch_delete($1::uuid, $2::text, $3::text, $4::boolean) as r");
    for (const name of ["synthetic_status", "synthetic_customer_preview", "synthetic_batch_preview", "synthetic_customer_delete", "synthetic_batch_delete"]) {
      assert.equal((gateway.match(new RegExp(`^\\s*${name}:`, "gm")) ?? []).length, 1, name);
    }
  });

  it("the two deletes are WRITE calls (so 'nothing was changed' is only said where it is true); the previews are not; none is a keyed (replayable) call", () => {
    const writes = /const WRITE_CALLS[\s\S]*?\]\);/.exec(gateway)[0];
    const keyed = /const KEYED_CALLS[\s\S]*?\]\);/.exec(gateway)[0];
    assert.match(writes, /"synthetic_customer_delete", "synthetic_batch_delete"/);
    assert.doesNotMatch(writes, /synthetic_(status|customer_preview|batch_preview)/);
    assert.doesNotMatch(keyed, /synthetic/, "a repeat finds nothing left and is refused: it is never replayed");
  });

  it("the typed wrappers call exactly those statements with the arguments in the documented order", () => {
    assert.match(api, /syntheticStatus: \(\) => call<CleanupStatus>\("synthetic_status"\)/);
    assert.match(api, /syntheticCustomerPreview: \(customerId: string\) => call<CleanupPreview>\("synthetic_customer_preview", \[customerId\]\)/);
    assert.match(api, /syntheticBatchPreview: \(batchId: string\) => call<CleanupPreview>\("synthetic_batch_preview", \[batchId\]\)/);
    assert.match(api, /syntheticCustomerDelete: \(customerId: string, fingerprint: string, confirmation: string, acknowledgeNonSynthetic: boolean\) =>\s*call<CleanupResult>\("synthetic_customer_delete", \[customerId, fingerprint, confirmation, acknowledgeNonSynthetic\]\)/);
    assert.match(api, /syntheticBatchDelete: \(batchId: string, fingerprint: string, confirmation: string, acknowledgeNonSynthetic: boolean\) =>\s*call<CleanupResult>\("synthetic_batch_delete", \[batchId, fingerprint, confirmation, acknowledgeNonSynthetic\]\)/);
  });

  it("only the cleanup's own files call the deletion wrappers", () => {
    const users = walk("src", (p) => /\.(ts|tsx)$/.test(p)).filter((p) => /syntheticCustomerDelete|syntheticBatchDelete|synthetic_customer_delete|synthetic_batch_delete/.test(strip(read(p))));
    assert.deepEqual(users.sort(), ["src/lib/staff/api.ts", "src/lib/staff/gateway.ts", "src/lib/staff/synthetic-actions.ts"]);
  });

  it("the actions file is a server-actions module that exports only async actions", () => {
    assert.match(actions.trimStart(), /^"use server";\s*import "server-only";/);
    const exported = [...actionsCode.matchAll(/^export (async function|const|function|class|let|var|type|interface|\{)([^\n]*)/gm)].map((m) => `${m[1]}${m[2]}`.trim());
    assert.deepEqual(
      exported.map((e) => e.replace(/\(.*$/, "").replace(/ =.*$/, "")),
      ["async function deleteTestCustomerAction", "async function deleteImportBatchAction", "type SelectionPreviewState", "type ResolveMatchingState", "async function previewSelectionAction", "async function resolveMatchingAction", "async function deleteSelectionAction"],
      "async actions only, plus two type declarations (erased at build time)",
    );
  });

  it("every action goes through run(): requireStaff first, then the environment gate, then the permission, and only then the database", () => {
    const run = /async function run\([\s\S]*?\n}\n/.exec(actionsCode)[0];
    const at = (needle) => run.search(needle);
    assert.ok(at(/await requireStaff\(nextPath\)/) >= 0);
    assert.ok(at(/await requireStaff\(nextPath\)/) < at(/syntheticCleanupGate\(process\.env\)/), "the person is verified before the gate is consulted");
    assert.ok(at(/syntheticCleanupGate\(process\.env\)/) < at(/ctx\.can\(SYNTHETIC_CLEANUP_PERMISSION\)/), "the gate comes before the permission");
    assert.ok(at(/ctx\.can\(SYNTHETIC_CLEANUP_PERMISSION\)/) < at(/await work\(ctx\)/), "the permission comes before any work");
    assert.match(run, /if \(!gate\.available\) return failed\(\{ status: "error", message: GATE_MESSAGE\[gate\.reason\] \}\)/);
    assert.match(run, /return failed\(failureState\(error\)\)/, "a failure is a fixed or business-rule sentence, never a raw database error");
    for (const name of ["deleteTestCustomerAction", "deleteImportBatchAction"]) {
      const body = new RegExp(`export async function ${name}[\\s\\S]*?\\n}\\n`).exec(actionsCode)[0];
      assert.match(body, /return run\(/, `${name} goes through run()`);
      assert.match(body, /readDeletionForm\(formData, "(customer_id|batch_id)"\)/, `${name} reads its form with the one reader`);
      assert.match(body, /if \(!form\) return BAD_FORM/);
    }
  });

  it("the actions never take an identity, a table, a total or a phrase from the browser, and never build SQL", () => {
    assert.doesNotMatch(actionsCode, /\bpg\b|Pool|\.query\(|select |delete from/i);
    assert.doesNotMatch(actionsCode, /formData\.get\("(user|staff|role|permission|table|ids|where|total|phrase)/);
  });

  it("the pages and the navigation answer 404 or stay hidden unless the website's gate is open; the customer page's link needs the gate AND the permission", () => {
    for (const page of ["src/app/admin/test-data/page.tsx", "src/app/admin/test-data/customers/[id]/page.tsx", "src/app/admin/test-data/batches/[id]/page.tsx"]) {
      const code = strip(read(page));
      const requireAt = code.search(/await requireStaff\(/);
      const gateAt = code.search(/if \(!isSyntheticCleanupAvailable\(process\.env\)\) notFound\(\);/);
      const permAt = code.search(/can\(SYNTHETIC_CLEANUP_PERMISSION\)/);
      assert.ok(requireAt >= 0 && gateAt > requireAt, `${page}: the person is verified, then the gate answers 404`);
      assert.ok(permAt > gateAt, `${page}: then the permission`);
      assert.ok(code.search(/api\.synthetic/) > permAt, `${page}: and only then the database`);
    }
    const nav = strip(read("src/components/admin/AdminShell.tsx"));
    assert.match(nav, /key: "test-data"[\s\S]*?permission: "synthetic\.cleanup"[\s\S]*?when: \(\) => isSyntheticCleanupAvailable\(process\.env\)/);
    assert.match(nav, /\(item\.permission === null \|\| can\(item\.permission\)\) && \(item\.when \? item\.when\(\) : true\)/);
    const customer = strip(read("src/app/admin/customers/[id]/page.tsx"));
    assert.match(customer, /const deletable = can\(SYNTHETIC_CLEANUP_PERMISSION\) && isSyntheticCleanupAvailable\(process\.env\);/);
  });

  it("the forms are a client module that reaches the server only through the server actions: no gateway, no session, no database, no environment", () => {
    const forms = read("src/components/admin/synthetic-forms.tsx");
    assert.match(forms.trimStart(), /^"use client";/);
    const imports = [...forms.matchAll(/^import [^\n]*from "([^"]+)"/gm)].map((m) => m[1]);
    assert.ok(imports.includes("@/lib/staff/synthetic-actions"));
    for (const bad of ["@/lib/staff/gateway", "@/lib/staff/session", "@/lib/staff/api", "pg", "server-only"]) assert.ok(!imports.includes(bad), bad);
    assert.doesNotMatch(strip(forms), /process\.env/);
  });

  it("the one pure module the client form imports (the delete button's rule) is safe to ship to the browser: no server-only, no driver, no gateway, no environment read of its own, only the money formatter, the id check and the selection rules (themselves pure)", () => {
    const form = read("src/components/admin/synthetic-forms.tsx");
    assert.match(form, /import \{ isDeletionReady \} from "@\/lib\/staff\/synthetic-cleanup";/);
    const pure = strip(read("src/lib/staff/synthetic-cleanup.ts"));
    assert.doesNotMatch(pure, /server-only|from\s+["']pg["']|staff\/(?:gateway|session)|process\.env|STAFF_GATEWAY|SERVICE_ROLE|\bfetch\(/);
    assert.deepEqual([...pure.matchAll(/from\s+["']([^"']+)["']/g)].map((m) => m[1]).sort(), ["./selection", "./validation", "@/lib/platform/deployment-mode", "@/lib/platform/money"]);
    // and the existing rule that keeps staff code out of client components names exactly these three modules (the server actions, this pure module and the selection rules) as the additions
    assert.match(read("supabase/tests/static.test.mjs"), /\(\?:synthetic-\(\?:actions\|cleanup\)\|selection\)\(\?=\["'\]\)/);
  });

  it("the new environment variables are SERVER variables, documented by name only, and appear in the source only in the gate", () => {
    const example = read(".env.example");
    assert.match(example, /^# SYNTHETIC_CLEANUP_ENABLED=$/m);
    assert.match(example, /^# SYNTHETIC_CLEANUP_PROJECT_REF=$/m);
    assert.doesNotMatch(example, /NEXT_PUBLIC_SYNTHETIC/);
    const users = walk("src", (p) => /\.(ts|tsx)$/.test(p)).filter((p) => /SYNTHETIC_CLEANUP_(ENABLED|PROJECT_REF)/.test(strip(read(p))));
    assert.deepEqual(users, ["src/lib/platform/deployment-mode.ts", "src/lib/staff/synthetic-cleanup.ts"]);
    assert.doesNotMatch(read("src/lib/staff/synthetic-cleanup.ts"), /NEXT_PUBLIC_SYNTHETIC/);
  });

  it("the page-render test loader knows the new actions module (so a page with its forms renders in the tests)", () => {
    assert.match(read("supabase/tests/support/page-render-loader.mjs"), /"@\/lib\/staff\/synthetic-actions"/);
  });
});
