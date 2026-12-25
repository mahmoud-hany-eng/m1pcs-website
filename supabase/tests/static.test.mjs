// Static checks on the Supabase foundation. No database, no network: they read the files and fail on a pattern that
// must never be committed (a credential, a customer address, a wide API surface) or a convention that keeps the
// migrations safe to run on a real project. The behaviour of the SQL itself is tested in db.test.mjs.
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const SELF = "supabase/tests/static.test.mjs";
const read = (rel) => readFileSync(join(ROOT, rel), "utf8");

function walk(rel, keep = () => true) {
  const out = [];
  const dir = join(ROOT, rel);
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir)) {
    const child = `${rel}/${name}`;
    const full = join(ROOT, child);
    if (statSync(full).isDirectory()) out.push(...walk(child, keep));
    else if (keep(child)) out.push(child);
  }
  return out;
}

const migrations = walk("supabase/migrations", (p) => p.endsWith(".sql")).sort();
// Everything that holds the Supabase foundation, except this file (whose patterns would match themselves).
const scanned = [
  ...walk("supabase", (p) => p !== SELF && !p.endsWith(".png")),
  ...walk("src/lib/platform"),
  ...walk("src/lib/accounts"),
  ...walk("src/components/account"),
  ...walk("src/components/admin"),
  ...walk("src/lib/staff"),
  ...walk("src/app/admin"),
  ...walk("src/app/account"),
  ...walk("src/app/auth"),
  "src/middleware.ts",
  ".env.example",
  ...walk("docs/project-memory/architecture", (p) => /SUPABASE|DEPOSIT_POLICY|ADMIN_ACCESS|CUSTOMER_ACCOUNTS|STAFF_GATEWAY/i.test(p)),
  ...walk("docs/project-memory/runs/PLAT-0001"),
  ...walk("docs/project-memory/runs/PLAT-0002"),
  ...walk("docs/project-memory/runs/PLAT-0003"),
].filter((p) => existsSync(join(ROOT, p)));

describe("migrations are well formed", () => {
  it("there are migrations, named <14-digit timestamp>_<snake_case>.sql, in strictly increasing order", () => {
    assert.ok(migrations.length >= 10);
    const names = migrations.map((p) => p.split("/").pop());
    for (const name of names) assert.match(name, /^\d{14}_[a-z0-9_]+\.sql$/, name);
    const stamps = names.map((n) => n.slice(0, 14));
    assert.deepEqual(stamps, [...stamps].sort(), "migration timestamps must sort in file order");
    assert.equal(new Set(stamps).size, stamps.length, "duplicate migration timestamp");
  });

  it("no migration creates roles or extensions, drops anything, or deletes data", () => {
    for (const p of migrations) {
      const sql = read(p).replace(/--.*$/gm, "");
      // Exactly one role may be created here: the staff gateway's, which has no login, no privilege and no table access
      // until its owner deliberately gives it a password outside the repository.
      const roles = [...sql.matchAll(/^\s*(?:create|alter)\s+role\s+("?)([a-z_0-9]+)\1/gim)].map((m) => m[2]);
      for (const role of roles) assert.equal(role, "m1_staff_gateway", `${p}: roles belong to the platform, not a migration (found ${role})`);
      for (const [stmt] of sql.matchAll(/^\s*create\s+role\b[^;]*;/gim)) {
        assert.match(stmt, /\bnologin\b/i, `${p}: the gateway role must be created without login`);
        for (const word of ["nosuperuser", "nocreatedb", "nocreaterole", "noreplication", "nobypassrls"]) assert.match(stmt, new RegExp(`\\b${word}\\b`, "i"), `${p}: ${word} missing`);
        assert.doesNotMatch(stmt, /\bpassword\b/i, `${p}: a password must never be committed`);
      }
      assert.doesNotMatch(sql, /^\s*create\s+extension\b/im, `${p}: an extension is a deliberate, reviewed change`);
      // A statement of the migration itself. Rows a FUNCTION deletes when it later runs are a different matter: they are listed one by one in the
      // next test, so each is a reviewed decision and a new one cannot slip in unnoticed.
      const outsideFunctionBodies = sql.replace(/\$\$[\s\S]*?\$\$/g, "$$$$");
      assert.doesNotMatch(outsideFunctionBodies, /^\s*(drop\s+(table|schema|view|function)|truncate|delete\s+from)\b/im, `${p}: destructive statement`);
    }
  });

  it("the only rows a function of a migration deletes are the staging rows of a DISCARDED historical import and the placeholder item lines of a historical order (kept in a revision first)", () => {
    const found = [];
    for (const p of migrations) {
      const sql = read(p).replace(/--.*$/gm, "");
      for (const [, body] of sql.matchAll(/\$\$([\s\S]*?)\$\$/g)) {
        for (const [, target] of body.matchAll(/\bdelete\s+from\s+([a-z_.]+)/gi)) found.push(`${p.split("/").pop()}: ${target}`);
      }
    }
    assert.deepEqual(found.sort(), [
      "20261128120100_historical_import_functions.sql: private.historical_import_attachments",
      "20261128120100_historical_import_functions.sql: private.historical_import_groups",
      "20261128120100_historical_import_functions.sql: private.historical_import_resolutions",
      "20261128120100_historical_import_functions.sql: private.historical_import_rows",
      "20261128120100_historical_import_functions.sql: public.order_items",
      // PLAT-0012: the owner-only administrative deletion (records.delete) removes the sign-in account of a customer it deletes together with them
      "20261203130000_admin_record_deletion.sql: auth.users",
      // PLAT-0016: the owner's "Unlink account" removes exactly one account-to-customer link (nothing else), audited
      "20261211120000_account_unlink_and_tracking_visibility.sql: public.customer_accounts",
      // PLAT-0017: reversing a merge restores the one link the merge dropped (recorded), and nothing else
      "20261212120000_customer_unification_and_receipts.sql: public.customer_accounts",
      // PLAT-0017 fix: reversing a merge removes a claim-based link to the restored profile (never the customer's own self-signup link)
      "20261213120000_fix_merge_reversal.sql: public.customer_accounts",
      // PLAT-0019: once an order holds a number the owner was holding, that number's reservation is consumed
      "20261215120000_flexible_order_numbering.sql: private.order_ref_reservations",
      // PLAT-0023: deleting ONE unlinked website login removes the sign-in bookkeeping that refers to it without a foreign key (nothing else), then the login itself; owner only, audited
      "20261221120000_delete_choices_unlinked_accounts_handoff.sql: auth.users",
      "20261221120000_delete_choices_unlinked_accounts_handoff.sql: private.auth_attempts",
      "20261221120000_delete_choices_unlinked_accounts_handoff.sql: private.auth_reauth",
      "20261221120000_delete_choices_unlinked_accounts_handoff.sql: private.claim_attempts",
      "20261221120000_delete_choices_unlinked_accounts_handoff.sql: private.customer_factors",
      "20261221120000_delete_choices_unlinked_accounts_handoff.sql: private.customer_sessions",
      "20261221120000_delete_choices_unlinked_accounts_handoff.sql: private.login_challenges",
      "20261221120000_delete_choices_unlinked_accounts_handoff.sql: private.signup_continuations",
      "20261221120000_delete_choices_unlinked_accounts_handoff.sql: private.totp_challenges",
      // PLAT-0025: deleting a package removes its label and the package itself, after its whole record was copied to private.order_package_archive
      "20261223120000_admin_order_improvements.sql: private.order_package_labels",
      "20261223120000_admin_order_improvements.sql: public.order_packages",
      // PLAT-0030: a claim keeps the existing record; reversing it takes that link away again (the sign-up link is put back)
      "20261225120000_permanent_customer_numbers.sql: public.customer_accounts",
      "20261225120000_permanent_customer_numbers.sql: public.customer_accounts",
      // PLAT-0031: the owner removes a disposable test website account (only a login flagged as test, linked to nothing)
      "20261226120000_services_test_accounts_numbering.sql: auth.users",
    ]);
  });

  it("the test-only shim is not a migration", () => {
    assert.ok(existsSync(join(ROOT, "supabase/tests/support/supabase_shim.sql")));
    assert.ok(!migrations.some((p) => /shim/i.test(p)));
    assert.ok(!migrations.some((p) => /auth\.users\s*\(/i.test(read(p)) && /create\s+table\s+auth\.users/i.test(read(p))), "a migration must not create auth.users");
  });

  it("every table in the public schema enables row level security in the migrations", () => {
    const all = migrations.map(read).join("\n");
    const created = [...all.matchAll(/create\s+table\s+(?:if\s+not\s+exists\s+)?(public|private)\.([a-z_]+)/gi)].map((m) => `${m[1]}.${m[2]}`);
    assert.ok(created.length >= 25, `expected the full table set, found ${created.length}`);
    for (const table of created) {
      assert.match(all, new RegExp(`alter\\s+table\\s+${table.replace(".", "\\.")}\\s+enable\\s+row\\s+level\\s+security`, "i"), `${table} must enable row level security`);
    }
  });

  it("every SECURITY DEFINER function pins its search_path", () => {
    let seen = 0;
    for (const p of migrations) {
      for (const [header] of read(p).matchAll(/create\s+(?:or\s+replace\s+)?function[\s\S]*?\bas\s+\$\$/gi)) {
        if (!/security\s+definer/i.test(header)) continue;
        seen += 1;
        assert.match(header, /set\s+search_path\s*=\s*''/i, `${p}: a definer function without search_path = ''\n${header.slice(0, 160)}`);
      }
    }
    assert.ok(seen >= 20, `expected many definer functions, saw ${seen}`);
  });

  it("no function body trusts JWT metadata for authorization", () => {
    for (const p of migrations) {
      const sql = read(p).replace(/--.*$/gm, "");
      assert.doesNotMatch(sql, /user_metadata|raw_user_meta_data/i, `${p}: user-editable metadata must never decide access`);
      assert.doesNotMatch(sql, /app_metadata/i, `${p}: authorization comes from the staff tables, not from claims`);
    }
  });
});

describe("nothing secret or personal is committed", () => {
  const patterns = [
    ["a JWT or Supabase key", /eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/],
    ["a Supabase secret key", /sb_secret_[A-Za-z0-9_-]{8,}/],
    ["a Supabase access token", /sbp_[0-9a-f]{20,}/],
    ["a connection string with a password", /postgres(?:ql)?:\/\/[^\s:@/]+:[^\s@/]+@/i],
    ["a private key", /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
    ["an assigned service-role key", /SUPABASE_SERVICE_ROLE_KEY[ \t]*=[ \t]*\S/],
    ["an assigned database password", /(?:DB_PASSWORD|POSTGRES_PASSWORD)[ \t]*=[ \t]*\S/i],
  ];
  it("no file holds a credential", () => {
    assert.ok(scanned.length > 15, "the scan found too few files to be meaningful");
    for (const p of scanned) {
      const text = read(p);
      for (const [label, re] of patterns) assert.doesNotMatch(text, re, `${p}: looks like ${label}`);
    }
  });

  it("every email address is on a reserved example domain, and every phone number is a synthetic test number", () => {
    for (const p of scanned) {
      const text = read(p);
      for (const [email] of text.matchAll(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g)) {
        assert.match(email, /@(?:[a-z0-9-]+\.)*example\.(?:test|com)$/i, `${p}: ${email} is not a reserved example address`);
      }
      for (const [phone] of text.matchAll(/\+974\d{8}/g)) {
        assert.match(phone, /^\+9745555\d{4}$/, `${p}: ${phone} is not a synthetic number`);
      }
    }
  });

  it(".env.example lists names only: every assignment is empty, and the service key is never public", () => {
    const names = [];
    for (const line of read(".env.example").split("\n")) {
      const m = line.match(/^\s*#?\s*([A-Z][A-Z0-9_]+)=(.*)$/);
      if (!m) continue;
      names.push(m[1]);
      assert.equal(m[2].trim(), "", `${m[1]} must have no value`);
    }
    assert.ok(names.includes("NEXT_PUBLIC_SUPABASE_URL") && names.includes("NEXT_PUBLIC_SUPABASE_ANON_KEY") && names.includes("SUPABASE_SERVICE_ROLE_KEY"));
    for (const name of ["CUSTOMER_ACCOUNTS_ENABLED", "CUSTOMER_ACCOUNTS_SITE_URL", "CUSTOMER_ACCOUNTS_PREVIEW_LABEL"]) assert.ok(names.includes(name), `${name} must be documented`);
    assert.ok(!names.includes("NEXT_PUBLIC_CUSTOMER_ACCOUNTS_ENABLED"), "the feature flag is a server variable, never a public one");
    assert.ok(!names.some((n) => n.startsWith("NEXT_PUBLIC_") && /SERVICE|SECRET|PRIVATE/.test(n)), "a secret must not carry a public prefix");
  });

  it("the names in src/lib/platform/env.ts are documented in .env.example", () => {
    const code = read("src/lib/platform/env.ts");
    const documented = read(".env.example");
    for (const [, name] of code.matchAll(/"((?:NEXT_PUBLIC_)?SUPABASE_[A-Z_]+)"/g)) assert.ok(documented.includes(name), `${name} missing from .env.example`);
  });

  it("the repository ignores real environment files", () => {
    const ignore = read(".gitignore");
    assert.match(ignore, /^\.env\*\.local$/m);
    assert.match(ignore, /^\.env$/m);
    assert.match(read("supabase/.gitignore"), /^\.env$/m);
  });
});

describe("configuration exposes as little as possible", () => {
  it("config.toml exposes only the public schema through the API and holds no secret or remote reference", () => {
    const toml = read("supabase/config.toml").replace(/^\s*#.*$/gm, "");
    assert.match(toml, /^\s*schemas\s*=\s*\["public"\]\s*$/m, "only `public` may be exposed");
    assert.doesNotMatch(toml, /["']private["']|["']admin["']/, "private and admin must never be exposed");
    assert.match(toml, /^\s*project_id\s*=\s*"m1pcs-platform-local"\s*$/m);
    assert.doesNotMatch(toml, /\b(secret|password|api_key|token)\s*=\s*"(?!env\()/i, "a secret must come from env(...), never be written here");
    assert.match(toml, /enable_anonymous_sign_ins\s*=\s*false/);
  });
});

describe("customer-facing TypeScript carries no private concept", () => {
  it("the customer-facing interfaces never mention costs, margins, suppliers or internal fields", () => {
    const code = read("src/lib/platform/database.types.ts").replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
    const customerPart = code.slice(0, code.indexOf("export interface AdminOrderFinancials"));
    assert.ok(customerPart.length > 1000, "the marker for the staff-only shapes moved");
    for (const word of ["supplier", "cost", "margin", "internal", "staff_note", "admin_note", "password", "token"]) {
      assert.ok(!new RegExp(word, "i").test(customerPart), `customer-facing types mention "${word}"`);
    }
  });
});

const ACCOUNT_AREAS = [
  "src/lib/accounts/",
  "src/lib/platform/",
  "src/lib/staff/",
  "src/app/account/",
  "src/app/auth/",
  "src/app/admin/",
  "src/components/account/",
  "src/components/admin/",
  "src/middleware.ts",
];
const inAccountArea = (p) => ACCOUNT_AREAS.some((area) => p === area || p.startsWith(area));
const sourceFiles = () => walk("src", (p) => /\.(ts|tsx|js|jsx|mjs)$/.test(p));
const strip = (text) => text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");

describe("the public website does not depend on the customer-account code (Phase 2 isolation)", () => {
  it("no website file outside the account areas imports the account code, the platform code or a Supabase package", () => {
    const files = sourceFiles().filter((p) => !inAccountArea(p));
    assert.ok(files.length > 50, "the scan found too few website files");
    for (const p of files) {
      let text = read(p);
      // The ONE exception: the root layout hands the header the account links that exist in this deployment (see the next test, which pins it).
      if (p === "src/app/layout.tsx") text = text.replace(/import \{ headerAccountLinks \} from "@\/lib\/accounts\/shared\/header-nav";\n/, "");
      assert.doesNotMatch(text, /lib\/(accounts|platform)/, `${p} must not import the account or platform code`);
      assert.doesNotMatch(text, /@supabase\//, `${p} must not import a Supabase package`);
      assert.doesNotMatch(text, /CUSTOMER_ACCOUNTS/, `${p} must not read the account feature flag`);
    }
  });

  it("the header's account menu: the layout passes it links from ONE pure module that follows the route switches, and the public header knows nothing of accounts", () => {
    const layout = read("src/app/layout.tsx");
    assert.equal((layout.match(/lib\/accounts/g) ?? []).length, 1, "the root layout imports exactly one account module");
    assert.match(layout, /import \{ headerAccountLinks \} from "@\/lib\/accounts\/shared\/header-nav";/);
    assert.match(layout, /<Header accountLinks=\{headerAccountLinks\(process\.env\)\} \/>/, "the links come from the environment of THIS deployment");
    // The layout stays static: no cookie, no request header, no forced dynamic rendering (the public pages are cached, not rendered per visitor).
    assert.doesNotMatch(strip(layout), /next\/headers|cookies\(|headers\(|force-dynamic|connection\(|noStore/, "the root layout must not make the public pages dynamic");
    // The module is plain: it imports only the customer switch and the link type, reads nothing of its own, and returns data.
    const nav = read("src/lib/accounts/shared/header-nav.ts");
    const code = strip(nav);
    assert.deepEqual([...code.matchAll(/from\s+["']([^"']+)["']/g)].map((m) => m[1]).sort(), ["./flag", "@/lib/account-nav"].sort());
    assert.doesNotMatch(code, /process\.env|next\/|cookies|supabase|server-only|fetch\(/i, "header-nav.ts reads only the environment it is handed");
    assert.match(code, /customerAccountsGate\(env\)\.enabled\) return \[\]/, "no links at all unless the customer switch is on (and never on production, by the gate)");
    // Exactly two entries, in this order, with these names and addresses: Log in, Create account. No staff, admin, "My account" or "Track my order" entry.
    assert.deepEqual([...code.matchAll(/\{ href: "([^"]+)", label: "([^"]+)"/g)].map((m) => [m[1], m[2]]), [["/auth/sign-in", "Log in"], ["/auth/sign-up", "Create account"]]);
    assert.doesNotMatch(code, /staffAdminGate|"\/admin|Staff Dashboard|Admin Login|Staff Login|My account|Track my order/i, "no staff entry and no extra entry in the public menu");
    // The header, the menu, the identity control and the shared link rule import NOTHING from the account code, the platform code, Supabase, or the server.
    for (const p of ["src/components/layout/Header.tsx", "src/components/layout/AccountMenu.tsx", "src/components/layout/HeaderAccount.tsx", "src/components/layout/HideOnAdmin.tsx", "src/lib/account-nav.ts"]) {
      const text = strip(read(p));
      assert.doesNotMatch(text, /lib\/(accounts|platform|staff)|@supabase\/|next\/headers|process\.env|CUSTOMER_ACCOUNTS|STAFF_ADMIN/, `${p} must stay free of account, staff and environment code`);
    }
    for (const p of ["AccountMenu", "HeaderAccount", "HideOnAdmin"]) assert.match(read(`src/components/layout/${p}.tsx`), /^\s*["']use client["']/, p);
  });

  it("a Supabase package is imported only by the server-side account modules, the middleware and the confirm route", () => {
    const allowed = ["src/lib/accounts/server/", "src/middleware.ts", "src/app/auth/confirm/route.ts"];
    const importers = sourceFiles().filter((p) => /from\s+["']@supabase\//.test(read(p)));
    assert.ok(importers.length >= 3, "expected the client, the middleware and the confirm route");
    for (const p of importers) assert.ok(allowed.some((a) => p === a || p.startsWith(a)), `${p} imports a Supabase package outside the allowed server modules`);
  });

  it("no Supabase client exists in the browser: no createBrowserClient and no plain createClient anywhere in src", () => {
    for (const p of sourceFiles()) {
      const text = strip(read(p));
      assert.doesNotMatch(text, /createBrowserClient/, p);
      assert.doesNotMatch(text, /\bcreateClient\s*\(/, p);
    }
  });

  it("a client component never imports a Supabase package, next/headers or a server module other than the server actions", () => {
    let seen = 0;
    for (const p of sourceFiles()) {
      const text = read(p);
      if (!/^\s*["']use client["']/.test(text)) continue;
      seen += 1;
      assert.doesNotMatch(text, /from\s+["']@supabase\//, `${p}: a client component must not import Supabase`);
      assert.doesNotMatch(text, /from\s+["']next\/headers["']/, `${p}: a client component must not read request headers`);
      for (const [, target] of text.matchAll(/from\s+["']@\/lib\/accounts\/server\/([a-z-]+)["']/g)) {
        assert.equal(target, "actions", `${p}: a client component may import only the server actions, not ${target}`);
      }
    }
    assert.ok(seen >= 8, "expected the existing client components and the account forms");
  });

  it("the service-role key is not referenced anywhere in the account code", () => {
    for (const p of sourceFiles().filter(inAccountArea).filter((f) => !f.startsWith("src/lib/platform/"))) {
      assert.doesNotMatch(strip(read(p)), /SERVICE_ROLE|service_role|SUPABASE_SECRET|sb_secret/i, `${p} must not touch a privileged key`);
    }
  });

  it("the feature flag is a server variable: no NEXT_PUBLIC name for it, and no process.env read of a public key in the account code", () => {
    for (const p of sourceFiles().filter(inAccountArea).filter((f) => !f.startsWith("src/lib/platform/"))) {
      const text = strip(read(p));
      assert.doesNotMatch(text, /NEXT_PUBLIC_CUSTOMER/, p);
      assert.doesNotMatch(text, /process\.env\.NEXT_PUBLIC_SUPABASE/, `${p}: pass process.env to the env contract instead, so nothing is inlined into a bundle`);
    }
  });

  it("package.json holds exactly two Supabase packages, both pinned to an exact version, as runtime dependencies", () => {
    const pkg = JSON.parse(read("package.json"));
    const all = { ...pkg.devDependencies, ...pkg.optionalDependencies, ...pkg.dependencies };
    assert.deepEqual(Object.keys(all).filter((n) => n.startsWith("@supabase/") || n === "supabase").sort(), ["@supabase/ssr", "@supabase/supabase-js"]);
    for (const name of ["@supabase/ssr", "@supabase/supabase-js"]) {
      assert.ok(pkg.dependencies[name], `${name} must be a runtime dependency`);
      assert.match(pkg.dependencies[name], /^\d+\.\d+\.\d+$/, `${name} must be pinned to an exact version, not a range`);
    }
    for (const script of ["db:test", "db:test:static", "accounts:e2e"]) assert.ok(pkg.scripts[script], script);
  });

  it("the quote form and the WhatsApp message builder do not mention the platform or the accounts at all", () => {
    for (const p of ["src/components/forms/QuoteForm.tsx", "src/lib/whatsapp.ts", "src/lib/quote-schema.ts", "src/types/quote.ts"]) {
      assert.ok(existsSync(join(ROOT, p)), `${p} must still exist`);
      assert.doesNotMatch(read(p), /supabase|lib\/platform|lib\/accounts|CUSTOMER_ACCOUNTS/i, p);
    }
  });
});

describe("the staff gateway keeps its privileged path narrow", () => {
  const staffFiles = () => sourceFiles().filter((p) => p.startsWith("src/lib/staff/") || p.startsWith("src/app/admin/") || p.startsWith("src/components/admin/"));

  it("the database driver is imported by one server file only, and every server module is marked server-only", () => {
    const importers = sourceFiles().filter((p) => /from\s+["']pg["']/.test(read(p)));
    assert.deepEqual(importers, ["src/lib/staff/gateway.ts"]);
    for (const p of sourceFiles().filter((f) => f.startsWith("src/lib/staff/") && /\/(gateway|api|session|actions)\.ts$/.test(f))) assert.match(read(p), /import\s+["']server-only["']/, `${p} must be server-only`);
  });

  it("no client component imports the staff code, the driver or the gateway", () => {
    let seen = 0;
    for (const p of sourceFiles()) {
      const text = read(p);
      if (!/^\s*["']use client["']/.test(text)) continue;
      seen += 1;
      assert.doesNotMatch(text, /from\s+["']@\/lib\/staff\/(?!form-state|validation|format|simplify|actions|mfa-actions|idempotency-client|pricing-form|finance|receipts|types|refund-actions|reference-actions|refund-types|expense-actions|expenses(?=["'])|refunds(?=["'])|(?:synthetic-(?:actions|cleanup)|selection)(?=["'])|account-actions(?=["'])|test-actions(?=["'])|historical\/(?:actions|choices|types))/, `${p}: a client component may import only the staff form helpers and server actions`);
      assert.doesNotMatch(text, /from\s+["']pg["']/, p);
    }
    assert.ok(seen >= 8);
  });

  it("the gateway runs only fixed SQL: every query text is a constant in one table, called by name", () => {
    const code = strip(read("src/lib/staff/gateway.ts"));
    assert.match(code, /const CALLS\s*=/);
    // The only place a query is sent is the helper that looks the text up by name.
    const queries = [...code.matchAll(/\.query\(([^)]*)\)/g)].map((m) => m[1].trim());
    for (const q of queries) assert.ok(/^(CALLS\[name\]|"[^"$`]*"|'[^'$`]*'|sql|call\.sql|statement)/.test(q) || /^"/.test(q), `unexpected query source: ${q}`);
    assert.doesNotMatch(code, /`[^`]*\$\{[^}]*\}[^`]*`\s*,?\s*\[/, "no template string may build SQL");
    // Everything it can call is an admin function; nothing touches a table.
    for (const [, sql] of code.matchAll(/sql:\s*"([^"]+)"/g)) {
      assert.match(sql, /\badmin\.[a-z_]+\(/, `not an admin function call: ${sql}`);
      assert.doesNotMatch(sql, /\b(insert|update|delete|truncate|drop|alter|grant|copy)\b/i, sql);
    }
  });

  it("every call the gateway can make exists in the database as an admin function, and the other way round for staff screens", () => {
    const code = strip(read("src/lib/staff/gateway.ts"));
    const called = new Set([...code.matchAll(/\badmin\.([a-z_]+)\(/g)].map((m) => m[1]));
    const defined = new Set(
      migrations.flatMap((p) => [...read(p).matchAll(/create\s+(?:or\s+replace\s+)?function\s+admin\.([a-z_]+)\(/gi)].map((m) => m[1])),
    );
    assert.ok(called.size >= 20, `expected the full staff surface, saw ${called.size}`);
    // The seven functions of the synthetic test-data cleanup are DEV-only on purpose: defined by supabase/dev-only/synthetic-cleanup/install.sql and by NO migration, so Production
    // never has them. This exception names exactly those seven, proves no migration defines any of them, and proves the DEV-only script does.
    const DEV_ONLY = ["synthetic_cleanup_status", "synthetic_customer_preview", "synthetic_batch_preview", "synthetic_customer_delete", "synthetic_batch_delete", "synthetic_selection_preview", "synthetic_selection_delete"];
    const devOnlyScript = read("supabase/dev-only/synthetic-cleanup/install.sql");
    for (const name of DEV_ONLY) {
      assert.ok(!defined.has(name), `admin.${name} must not be defined by a migration (it is DEV-only)`);
      assert.match(devOnlyScript, new RegExp(`create or replace function admin\\.${name}\\(`), `admin.${name} is defined by the DEV-only script`);
    }
    for (const name of called) assert.ok(defined.has(name) || DEV_ONLY.includes(name), `admin.${name} is called by the gateway but defined by no migration`);
  });

  it("no staff code holds a privileged key, reads a public Supabase key, or builds a browser client", () => {
    for (const p of staffFiles()) {
      const text = strip(read(p));
      assert.doesNotMatch(text, /SERVICE_ROLE|service_role|SUPABASE_SECRET|sb_secret/i, p);
      assert.doesNotMatch(text, /NEXT_PUBLIC_STAFF|NEXT_PUBLIC_.*GATEWAY|NEXT_PUBLIC_.*DATABASE/i, p);
      assert.doesNotMatch(text, /createBrowserClient|\bcreateClient\s*\(/, p);
    }
  });

  it("the gateway connection string is read from a server variable only and never logged or returned", () => {
    const code = strip(read("src/lib/staff/gateway.ts"));
    assert.match(code, /process\.env\.STAFF_GATEWAY_DATABASE_URL|env\.STAFF_GATEWAY_DATABASE_URL/);
    // The one log line the gateway writes carries a database error code and nothing else.
    for (const [call] of code.matchAll(/console\.[a-z]+\([^;]*;/g)) assert.match(call, /^console\.error\(`\[staff\] unexpected database error \(\$\{e\?\.code \?\? "no code"\}\)`\);$/, call);
    for (const p of staffFiles()) assert.doesNotMatch(strip(read(p)), /console\.(log|info|debug|warn)/, p);
  });

  it(".env.example names the two staff variables and leaves both empty", () => {
    const env = read(".env.example");
    for (const name of ["STAFF_ADMIN_ENABLED", "STAFF_GATEWAY_DATABASE_URL"]) assert.match(env, new RegExp(`^#?\\s*${name}=$`, "m"), name);
  });

  it("every admin page authenticates through requireStaff before it reads anything, and every action goes through run()", () => {
    const pages = walk("src/app/admin", (p) => /\/page\.tsx$/.test(p));
    assert.ok(pages.length >= 11, `expected the full admin route set, found ${pages.length}`);
    for (const p of pages) {
      const text = read(p);
      if (p === "src/app/admin/mfa/page.tsx") {
        // The second-factor page is the one page a not-yet-aal2 person may open. Only an active staff member sees it:
        // everyone else gets the ordinary 404.
        assert.match(text, /await requireStaffCandidate\(/, p);
        continue;
      }
      assert.match(text, /await requireStaff\(/, `${p} must call requireStaff`);
      // No page may reach the gateway directly.
      assert.doesNotMatch(text, /staffCall/, p);
    }
    const actions = strip(read("src/lib/staff/actions.ts"));
    const exported = [...actions.matchAll(/export async function (\w+)\(/g)].map((m) => m[1]);
    assert.ok(exported.length >= 11, `expected the staff actions, found ${exported.length}`);
    for (const name of exported) {
      const body = actions.slice(actions.indexOf(`export async function ${name}(`));
      const end = body.indexOf("\nexport async function ", 10);
      const fn = end === -1 ? body : body.slice(0, end);
      assert.ok(/return run\(/.test(fn) || /await requireStaff\(/.test(fn), `${name} must authenticate through run() or requireStaff()`);
    }
  });

  it("the second-step actions only run for an active staff member", () => {
    const code = strip(read("src/lib/staff/mfa-actions.ts"));
    const exported = [...code.matchAll(/export async function (\w+)\(/g)].map((m) => m[1]);
    assert.deepEqual(exported.sort(), ["enrolTotpAction", "forgetThisBrowserAction", "revokeAllMyTrustedBrowsersAction", "verifyTotpAction"]);
    assert.match(code, /requireStaffCandidate\(/);
    for (const name of exported) {
      const fn = code.slice(code.indexOf(`export async function ${name}(`));
      assert.match(fn.slice(0, 200), /await signedIn\(\)/, `${name} must check first`);
    }
  });

  it("no staff action reads an identity, a role, a total, a balance or a receipt number from the form", () => {
    const code = strip(read("src/lib/staff/actions.ts")) + strip(read("src/lib/staff/validation.ts"));
    for (const name of ["user_id", "staff_id", "role", "is_staff", "permission", "total_minor", "balance", "receipt_number", "receipt_code", "amount_paid"]) {
      assert.doesNotMatch(code, new RegExp(`(get|field|text)\\([^)]*["']${name}["']`), `a form must not supply ${name}`);
    }
  });

  it("pg is pinned to an exact version", () => {
    const pkg = JSON.parse(read("package.json"));
    assert.match(pkg.dependencies.pg, /^\d+\.\d+\.\d+$/);
    assert.match(pkg.devDependencies["@types/pg"], /^\d+\.\d+\.\d+$/);
  });
});

describe("every customer-account entry point is guarded", () => {
  it("each account layout and auth layout asserts the feature flag", () => {
    for (const p of ["src/app/account/layout.tsx", "src/app/auth/layout.tsx"]) assert.match(read(p), /assertAccountsEnabled\(\)/, p);
  });

  it("each account page verifies the session itself, and does not rely on a layout", () => {
    const pages = walk("src/app/account", (p) => p.endsWith("/page.tsx"));
    assert.ok(pages.length >= 7, `expected the dashboard pages, found ${pages.length}`);
    for (const p of pages) assert.match(read(p), /require(SignedIn|CustomerContext|LinkedCustomer)\(/, `${p} must call a session guard`);
  });

  it("each server action asserts the flag or verifies the session before doing anything else", () => {
    const source = read("src/lib/accounts/server/actions.ts");
    const functions = [...source.matchAll(/export async function (\w+)\([^)]*\)[^{]*\{([\s\S]{0,260})/g)];
    assert.ok(functions.length >= 8, `expected the account actions, found ${functions.length}`);
    for (const [, name, start] of functions) assert.match(start, /assertEnabled\(\)|await require(SignedIn|CustomerContext|LinkedCustomer)\(/, `${name} must start with a guard`);
  });

  it("the page guard sends each session state to the right place, and treats an outage as neither a sign-out nor an expiry", () => {
    const guard = read("src/lib/accounts/server/guard.ts");
    assert.match(guard, /case "signed_out":\s*return redirect\(signInUrl\("required", nextPath\)\)/);
    assert.match(guard, /case "expired":\s*return redirect\(signInUrl\("expired", nextPath\)\)/);
    assert.match(guard, /default:\s*throw new AccountsUnavailableError\(session\.state\)/);
  });

  it("the confirm route answers 404 while the flag is off, and only accepts the three email types the feature sends (no magic link)", () => {
    const route = read("src/app/auth/confirm/route.ts");
    assert.match(route, /customerAccountsGate\(process\.env\)\.enabled/);
    assert.match(route, /status: 404/);
    const types = route.match(/ALLOWED_TYPES[^=]*=\s*\[([^\]]*)\]/)[1].match(/"[a-z_]+"/g).sort();
    assert.deepEqual(types, ['"email"', '"recovery"', '"signup"']);
    // A recovery link always ends at the reset page, whatever `next` says; the only other destination is a checked path.
    assert.match(route, /type === "recovery"\) return redirect\("\/auth\/reset-password"\)/);
  });

  it("every redirect goes to a fixed path, a checked next path, or the sign-in address", () => {
    for (const p of ["src/lib/accounts/server/actions.ts", "src/app/auth/confirm/route.ts", "src/lib/accounts/server/guard.ts"]) {
      const text = strip(read(p));
      for (const [, argument] of text.matchAll(/\bredirect\(([^)]*(?:\([^)]*\))?[^)]*)\)/g)) {
        const a = argument.trim();
        // continueUrl(...) is the sign-in router's own address: a fixed path plus a `next` that passed the same-site check (see shared/post-auth.ts).
        const ok = /^"\/[^"]*"$/.test(a) || /^"\/[^"]*"\)?$/.test(a) || a === "next" || /^signInUrl\(/.test(a) || /^continueUrl\(/.test(a);
        assert.ok(ok, `${p}: redirect(${a}) is not a fixed path, a checked next path, the sign-in router, or a sign-in address`);
      }
    }
    assert.match(read("src/lib/accounts/server/actions.ts"), /const next = safeNextPath\(/);
    assert.match(read("src/app/auth/confirm/route.ts"), /const next = safeNextPath\(/);
  });

  it("the middleware runs only for /account, /auth and /admin, and does nothing at all while the flag is off", () => {
    const text = read("src/middleware.ts");
    assert.match(text, /matcher:\s*\["\/account\/:path\*",\s*"\/auth\/:path\*",\s*"\/admin\/:path\*"\]/);
    // An admin address does nothing in the middleware unless the admin switch is on as well.
    assert.match(text, /inAdmin && !staffAdminGate\(process\.env\)\.enabled\) return NextResponse\.next\(\)/);
    const body = text.slice(text.indexOf("export async function middleware"));
    assert.match(body, /^export async function middleware\(request: NextRequest\) \{(\s*\/\/[^\n]*)*\s*\n\s*if \(!customerAccountsGate\(process\.env\)\.enabled\) return NextResponse\.next\(\);/);
  });

  it("every place that writes a session cookie hardens it", () => {
    for (const p of ["src/lib/accounts/server/client.ts", "src/middleware.ts"]) assert.match(read(p), /hardenCookieOptions\(/, p);
  });

  it("the account pages are never indexed", () => {
    for (const p of ["src/app/account/layout.tsx", "src/app/auth/layout.tsx"]) assert.match(read(p), /robots:\s*\{\s*index:\s*false/, p);
    assert.match(read("src/middleware.ts"), /X-Robots-Tag/);
  });
});

describe("supporting files exist", () => {
  it("the README and the real-Supabase checklist are present", () => {
    for (const p of ["supabase/README.md", "supabase/tests/REAL_SUPABASE_CHECKS.md", "supabase/tests/support/supabase_shim.sql"]) {
      assert.ok(existsSync(join(ROOT, p)), relative(ROOT, join(ROOT, p)));
    }
  });
});

describe("CI runs every regression suite (PLAT-0004 corrections, C7)", () => {
  const pkg = JSON.parse(read("package.json"));
  const ci = read(".github/workflows/ci.yml");
  const files = readdirSync(join(ROOT, "supabase/tests")).filter((f) => f.endsWith(".test.mjs")).sort();

  it("every test file under supabase/tests is run by `npm run test:db` or `npm run test:browser`, so a new suite cannot be forgotten", () => {
    const covered = `${pkg.scripts["test:db"]} ${pkg.scripts["test:browser"]}`;
    assert.ok(files.length >= 14, `expected the full set of suites, found ${files.length}`);
    for (const f of files) assert.ok(covered.includes(`supabase/tests/${f}`), `${f} is not part of test:db or test:browser, so CI would never run it`);
  });

  it("the CI workflow runs both aggregated scripts, and they FAIL (never skip) when PostgreSQL or Playwright is missing", () => {
    assert.match(ci, /run: npm run test:db$/m);
    assert.match(ci, /run: npm run test:browser$/m);
    assert.match(pkg.scripts["test:db"], /^M1_REQUIRE_PG=1 /);
    assert.match(pkg.scripts["test:browser"], /^M1_REQUIRE_PG=1 M1_REQUIRE_PLAYWRIGHT=1 /);
  });

  it("Playwright is a LOCKED, exactly pinned dev dependency (integrity hashes in the lockfile), and the workflow has no unlocked or privileged install step of its own", () => {
    const version = pkg.devDependencies?.playwright;
    assert.match(version ?? "", /^\d+\.\d+\.\d+$/, "an exact version, not a range");
    const lock = JSON.parse(read("package-lock.json"));
    for (const name of ["playwright", "playwright-core"]) {
      const entry = lock.packages?.[`node_modules/${name}`];
      assert.ok(entry, `${name} is in the lockfile`);
      assert.equal(entry.version, version, `${name} is locked at ${version}`);
      assert.match(entry.integrity ?? "", /^sha512-/, `${name} has an integrity hash`);
      assert.equal(entry.dev, true, `${name} is a dev dependency only`);
    }
    const code = ci.replace(/^\s*#.*$/gm, "");
    assert.doesNotMatch(code, /npm (install|i|add)\b|apt(-get)?\b|\bsudo\b|curl|wget|pip /, "no unlocked or privileged install step in the workflow itself");
    // Not claimed: Playwright's own installer downloads the browser from its download host (revision fixed by the locked version, not hash-checked) and, with --with-deps, runs apt-get.
    assert.match(code, /run: npx playwright install --with-deps chromium$/m, "the browser comes from Playwright's own installer, at the locked version");
  });

  it("the CI runs the same disposable-PostgreSQL suites a developer runs: no hosted database, no secret, no service container", () => {
    const code = ci.replace(/^\s*#.*$/gm, "");
    assert.doesNotMatch(code, /secrets\.|SUPABASE_|DATABASE_URL|services:|container:/);
  });
});

describe("admin performance fix: Mumbai functions and the loading placeholder (PLAT-0004)", () => {
  it("vercel.json asks for ONE function region, bom1 (Mumbai, next to the Supabase project), and ONE daily cron call (PLAT-0028), and nothing else", () => {
    const config = JSON.parse(read("vercel.json"));
    // The region, the one daily call to the recurring-expense route (the Hobby plan allows daily crons; the route stays inert until it is switched on), and the editor schema hint.
    // A hosting file that also rewrote routes, headers, build commands or environment would be a different decision. One region is also what the Hobby plan allows.
    assert.deepEqual(Object.keys(config).sort(), ["$schema", "crons", "regions"]);
    assert.deepEqual(config.crons, [{ path: "/api/cron/recurring-expenses", schedule: "0 21 * * *" }]);
    assert.deepEqual(config.regions, ["bom1"]);
    assert.equal(config.$schema, "https://openapi.vercel.sh/vercel.json");
  });

  it("the Supabase development project and the function region are the same region (the reason for bom1)", () => {
    // ap-south-1 is Mumbai, which is Vercel's bom1. The measured cost of Virginia (iad1) to Mumbai was about 0.2 s per network round trip.
    assert.match(read("docs/project-memory/architecture/STAFF_GATEWAY.md"), /ap-south-1[^\n]*bom1|bom1[^\n]*ap-south-1/);
  });

  it("the loading placeholders are static: no data, no staff code, no link, no animation", () => {
    for (const p of ["src/app/admin/loading.tsx", "src/components/admin/AdminLoading.tsx", "src/app/admin/mfa/loading.tsx"]) {
      assert.ok(existsSync(join(ROOT, p)), `${p} exists`);
      const code = read(p).replace(/\/\*[^]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
      assert.doesNotMatch(code, /["']use client["']/, `${p} must stay a server component`);
      // Everything it may import: the placeholder component itself and the page container. Nothing that reads a session or the database.
      for (const [, from] of code.matchAll(/from\s+["']([^"']+)["']/g)) {
        assert.match(from, /^@\/components\/(admin\/AdminLoading|ui\/Container)$/, `${p} imports ${from}`);
      }
      assert.doesNotMatch(code, /requireStaff|getStaffState|staffCall|staffApi|supabase|cookies\(|headers\(|process\.env|<Link|<form|<a |href=/i, p);
      assert.doesNotMatch(code, /animate-|transition|keyframes|motion/i, `${p}: no animation`);
      // The route file only renders the shared placeholder; the placeholder itself carries the status announcement.
      if (p === "src/app/admin/loading.tsx") assert.match(code, /return <AdminLoading \/>;/, p);
      else assert.match(code, /role="status"/, `${p} announces itself to assistive technology`);
    }
  });

  it("the admin layout decides the 404 for non-staff BEFORE anything is streamed, and does nothing else about authorization", () => {
    const text = read("src/app/admin/layout.tsx");
    const code = text.replace(/^\s*\/\/.*$/gm, "");
    assert.match(code, /import \{ getStaffState \} from "@\/lib\/staff\/session";/);
    const gate = code.indexOf("await getStaffState()");
    const notFoundForNonStaff = code.search(/state\.state === "disabled" \|\| state\.state === "not_staff"\) notFound\(\)/);
    const children = code.indexOf("return <>{children}</>");
    assert.ok(gate > 0 && notFoundForNonStaff > gate && children > notFoundForNonStaff, "the gate runs, then 404s non-staff, then renders the children");
    // It never redirects and never requires staff: the second-step page must stay reachable at aal1, and sign-in, second-step and
    // permission handling remain in requireStaff / requireStaffCandidate on each page (checked by the test above).
    assert.doesNotMatch(code, /requireStaff|redirect\(|signInUrl/);
  });
});

describe("the order workflow v2 keeps its structure (PLAT-0004)", () => {
  const WF_MIGRATIONS = ["supabase/migrations/20261122120000_order_workflow_v2_schema.sql", "supabase/migrations/20261122120100_order_workflow_v2_functions.sql"];
  const sql = (rel) => read(rel).replace(/--.*$/gm, "");

  it("the four new staff calls are fixed admin function calls in the gateway table, and every one of them is a WRITE call", () => {
    const code = strip(read("src/lib/staff/gateway.ts"));
    const writes = code.slice(code.indexOf("const WRITE_CALLS"), code.indexOf("]);", code.indexOf("const WRITE_CALLS")));
    for (const name of ["publish_tracking_update", "publish_tracking_correction", "set_order_fulfillment_type", "adopt_new_workflow"]) {
      assert.match(code, new RegExp(`\\b${name}:\\s*"select admin\\.${name}\\(`), `${name} is a fixed call of the admin function of the same name`);
      assert.ok(writes.includes(`"${name}"`), `${name} must be listed as a write call (so "nothing was changed" is only said when it is true)`);
    }
  });

  it("each staff function of the workflow checks its permission BEFORE it reads or discloses anything about an order", () => {
    const text = sql(WF_MIGRATIONS[1]);
    for (const fn of ["transition_order", "set_order_fulfillment_type", "publish_tracking_event", "publish_tracking_update", "publish_tracking_correction", "adopt_new_workflow"]) {
      const start = text.indexOf(`function admin.${fn}(`);
      assert.ok(start >= 0, fn);
      const body = text.slice(start, text.indexOf("\n$$;", start));
      const gate = body.indexOf("private.require_permission(");
      const firstRead = body.search(/\b(from|into)\s+(public|private)\./);
      assert.ok(gate > 0 && (firstRead < 0 || gate < firstRead), `${fn}: the permission check must come before the first table read`);
    }
  });

  it("the two new permissions are granted to the owner only, in the migration itself", () => {
    const text = sql(WF_MIGRATIONS[0]);
    assert.match(text, /\('owner', 'tracking\.correct'\), \('owner', 'orders\.adopt'\)/);
    assert.doesNotMatch(text, /\('staff', '(tracking\.correct|orders\.adopt)'\)/);
  });

  it("the migrations are additive: no destructive statement, every new table has row level security, and the earlier statuses are neither deleted nor re-coded", () => {
    for (const rel of WF_MIGRATIONS) {
      const text = sql(rel);
      assert.doesNotMatch(text, /\b(drop\s+(table|schema|view|function|column|trigger)|truncate\s+table|delete\s+from|alter\s+table\s+\S+\s+(drop|rename)\b)/i, rel);
    }
    const schema = sql(WF_MIGRATIONS[0]);
    for (const table of schema.matchAll(/create table if not exists ((?:public|private)\.[a-z_]+)/g)) {
      assert.match(schema, new RegExp(`alter table ${table[1].replace(".", "\\.")} enable row level security`), `${table[1]} must enable row level security`);
    }
    assert.doesNotMatch(schema, /update public\.order_statuses[^;]*\bset\s+code\b/i, "a status code is never renamed");
    assert.doesNotMatch(schema, /update public\.orders\b/i, "the migration never touches an existing order");
    // Outside the function bodies (which only run when staff call them) the function migration touches no order.
    assert.doesNotMatch(sql(WF_MIGRATIONS[1]).replace(/\$\$[\s\S]*?\$\$/g, ""), /update public\.orders\b/i, "the function migration never moves an order by itself");
    assert.match(schema, /'\{"default_version": 1\}'/, "the release switch ships as the earlier workflow");
  });

  it("the operator undo script lives outside supabase/migrations, is guarded, and refuses while any order is on the new workflow", () => {
    const rel = "supabase/release/order_workflow_v2_rollback.sql";
    assert.ok(existsSync(join(ROOT, rel)));
    for (const f of readdirSync(join(ROOT, "supabase/migrations"))) assert.doesNotMatch(f, /rollback/i, f);
    const text = read(rel);
    assert.match(text, /M1W02/);
    assert.match(text, /M1W01/);
    assert.match(text, /new-website-retired/);
    assert.doesNotMatch(text.replace(/--.*$/gm, ""), /\b(drop\s+(table|column|schema)|delete\s+from|truncate)\b/i, "the undo deletes nothing");
  });

  it("the staff page and the customer page draw ONE shared timeline component built from ONE shared model", () => {
    const staff = read("src/app/admin/orders/[id]/page.tsx");
    const customer = read("src/app/account/orders/[ref]/page.tsx");
    for (const [name, text] of [["staff", staff], ["customer", customer]]) {
      assert.match(text, /from "@\/components\/workflow\/WorkflowTimeline"/, `${name} page uses the shared component`);
      assert.match(text, /from "@\/lib\/workflow\/timeline"/, `${name} page uses the shared model`);
    }
    assert.match(staff, /audience="staff"/);
    assert.match(customer, /audience="customer"/);
    // A customer page carries no staff control: it imports nothing from the admin area and passes no staff slot.
    assert.doesNotMatch(customer, /@\/components\/admin|@\/lib\/staff|updateExtras|trackingFooter|branchNote/);
  });

  it("the timeline component is a plain server component: no client state, no script, a native details element for the expand/collapse", () => {
    const text = read("src/components/workflow/WorkflowTimeline.tsx");
    assert.doesNotMatch(text, /^\s*["']use client["']/m);
    assert.doesNotMatch(text, /\b(useState|useEffect|useReducer|onClick|dangerouslySetInnerHTML)\b/);
    assert.match(text, /<details[\s\S]*<summary/);
    assert.doesNotMatch(text.replace(/\/\*[\s\S]*?\*\//g, ""), /from "@\/lib\/staff|from "@\/components\/admin/, "it knows no staff code");
  });

  it("the status vocabulary stays data: the shared model names no status except the two exceptional ones, and the stage that owns the nested updates comes from the stage table", () => {
    const code = strip(read("src/lib/workflow/timeline.ts"));
    const named = [...code.matchAll(/["'](pending_confirmation|awaiting_deposit|deposit_received|order_confirmed|live_tracking|arrived_in_qatar|carrier_delivering|building|quality_check|items_arrived|awaiting_scheduling|ready_for_delivery|delivered|sourcing|in_transit)["']/g)];
    assert.deepEqual(named.map((m) => m[1]), [], "no stage code is written into the model");
    assert.match(code, /shows_tracking/);
    assert.match(code, /new Set\(\["on_hold", "cancelled"\]\)/);
  });

  it("the shared types live outside src/lib/staff, so a client form can use them without importing staff server code", () => {
    assert.ok(existsSync(join(ROOT, "src/lib/workflow/types.ts")));
    const forms = read("src/components/admin/forms.tsx");
    assert.match(forms, /from "@\/lib\/workflow\/types"/);
    assert.doesNotMatch(forms, /from "@\/lib\/staff\/types"/);
  });

  it("the customer pages that list orders pass each order's stage list, so 'Stage n of m' counts the order's own workflow", () => {
    for (const rel of ["src/app/account/orders/page.tsx", "src/app/account/page.tsx", "src/app/account/payments/page.tsx", "src/app/account/orders/[ref]/page.tsx"]) {
      assert.match(read(rel), /loadWorkflowStages/, rel);
    }
  });
});

describe("pricing and rewards keep their structure (PLAT-0005)", () => {
  const M1 = "supabase/migrations/20261123120000_pricing_rewards_schema.sql";
  const M2 = "supabase/migrations/20261123120100_pricing_rewards_functions.sql";
  const M3 = "supabase/migrations/20261123120200_pricing_rewards_policies.sql";
  const sql = (rel) => read(rel).replace(/--.*$/gm, "");

  it("the two new staff calls are fixed admin function calls in the gateway table; the order call is a keyed WRITE call", () => {
    const code = strip(read("src/lib/staff/gateway.ts"));
    assert.match(code, /\bcreate_order_priced:\s*"with c as materialized \(select admin\.create_order\(\$1::uuid, \$2::jsonb, null::uuid, 'admin'::text, \$3::text, \$4::text, \$5::text, \$6::jsonb, \$7::bigint, \$8::bigint, \$9::bigint\) as r\)/);
    assert.match(code, /\border_pricing_context:\s*"select admin\.order_pricing_context\(\$1::uuid\) as r"/);
    const writes = code.slice(code.indexOf("const WRITE_CALLS"), code.indexOf("]);", code.indexOf("const WRITE_CALLS")));
    assert.ok(writes.includes('"create_order_priced"'), "create_order_priced must be a write call");
    const keyed = code.slice(code.indexOf("const KEYED_CALLS"), code.indexOf(");", code.indexOf("const KEYED_CALLS")));
    assert.ok(keyed.includes('"create_order_priced"'), "create_order_priced must be a keyed call (a lost answer is reported as repeat-safe)");
  });

  it("the policy migration is DATA only: it creates and alters nothing, and it stops instead of overwriting an owner's later edit", () => {
    const text = sql(M3);
    assert.doesNotMatch(text, /\b(create|alter|drop|grant|revoke)\s+(table|function|trigger|index|type|schema|view|policy)\b/i);
    assert.match(text, /raise exception 'the orders\.deposit policy is not the schedule this migration replaces/);
    assert.match(text, /raise exception 'the loyalty\.earning_base policy is not the rule this migration replaces/);
    assert.equal((text.match(/^\s*do \$\$/gm) ?? []).length, 1, "one statement, so it is atomic however it is applied");
  });

  it("the schema and functions migrations never touch the workflow release switch, an order's money, a payment or the loyalty history", () => {
    for (const rel of [M1, M2, M3]) {
      const text = sql(rel);
      assert.doesNotMatch(text, /(update\s+private\.business_policies[^;]*orders\.workflow|set_policy\(\s*'orders\.workflow'|default_workflow_version)/i, `${rel} must not read or change the release switch (the validator may name the key, nothing may set it)`);
      assert.doesNotMatch(text, /^\s*(delete\s+from|truncate\s+(table\s+)?[a-z_.]+\s*;)/im, `${rel}: no statement deletes or truncates data`);
      assert.doesNotMatch(text, /\bupdate\s+public\.(payments|loyalty_ledger)\b/i, rel);
    }
    assert.doesNotMatch(sql(M1), /\bupdate\s+public\.orders\b/i, "the schema migration changes no order");
  });

  it("every new staff function checks its permission before it describes or reads anything about the customer or the order", () => {
    const text = sql(M2);
    for (const fn of ["create_order(\n  p_customer_id uuid,\n  p_items jsonb,\n  p_quotation_id uuid,\n  p_placed_via text,\n  p_delivery_method text,\n  p_delivery_address text,\n  p_idempotency_key text,\n  p_discount jsonb", "order_pricing_context("]) {
      const start = text.indexOf(`function admin.${fn}`);
      assert.ok(start >= 0, fn);
      const body = text.slice(start, text.indexOf("\n$$;", start));
      const gate = body.indexOf("private.require_permission('orders.create')");
      const firstRead = body.search(/\b(from|into)\s+(public|private)\./);
      assert.ok(gate >= 0 && gate < firstRead, `${fn.slice(0, 20)}: the permission comes first`);
    }
    // the discount and redemption permissions are checked BEFORE the idempotency claim, so a repeat can never skip them
    const create = text.slice(text.indexOf("function admin.create_order(\n  p_customer_id uuid,\n  p_items jsonb,\n  p_quotation_id uuid,\n  p_placed_via text,\n  p_delivery_method text,\n  p_delivery_address text,\n  p_idempotency_key text,\n  p_discount jsonb"));
    const claim = create.indexOf("private.idempotency_claim(");
    for (const perm of ["orders.discount", "loyalty.redeem"]) {
      const at = create.indexOf(`private.require_permission('${perm}')`);
      assert.ok(at >= 0 && at < claim, `${perm} is required before the claim`);
    }
  });

  it("the operator undo script lives outside supabase/migrations, refuses without a stated confirmation, and deletes nothing", () => {
    const rollback = read("supabase/release/pricing_rewards_rollback.sql");
    assert.match(rollback, /m1\.confirm_pricing_rollback/);
    assert.match(rollback, /errcode = 'M1P02'/);
    assert.match(rollback, /errcode = 'M1P01'/);
    assert.doesNotMatch(rollback.replace(/--.*$/gm, ""), /\b(drop\s+(table|column|schema|function)|delete\s+from|truncate)\b/i);
    assert.ok(!readdirSync(join(ROOT, "supabase/migrations")).some((f) => /rollback/i.test(f)));
  });

  it("the screens that show an order's money read the pricing fields from the database rows and use the shared statement", () => {
    assert.match(read("src/lib/accounts/shared/view-models.ts"), /orderStatement\(/);
    assert.match(read("src/app/admin/orders/[id]/page.tsx"), /orderStatement\(/);
    assert.match(read("src/lib/platform/database.types.ts"), /net_payable_minor: MinorUnits;/);
  });
});

describe("order costs, completion dates and financial reporting keep their structure (PLAT-0006)", () => {
  const M1 = "supabase/migrations/20261124120000_order_costs_and_completion_schema.sql";
  const M2 = "supabase/migrations/20261124120100_financial_reporting_functions.sql";
  const sql = (rel) => read(rel).replace(/--.*$/gm, "");
  const FINANCE_CALLS = {
    order_costs: "finance.read",
    add_order_cost: "finance.manage",
    edit_order_cost: "finance.manage",
    void_order_cost: "finance.manage",
    set_order_costs_complete: "finance.manage",
    verify_historical_completion: "finance.verify",
    financial_report: "finance.read",
  };

  it("every new staff call is a fixed admin function call in the gateway table; the writes are write calls, and the entry-keyed ones are keyed", () => {
    const code = strip(read("src/lib/staff/gateway.ts"));
    for (const name of ["create_order_costed", "order_costs", "add_order_cost", "edit_order_cost", "void_order_cost", "set_order_costs_complete", "order_completion", "verify_historical_completion", "financial_report", "list_completed_orders", "overview_summary", "customer_orders"]) {
      assert.match(code, new RegExp(`\\b${name}:\\s*"[^"\\n]*admin\\.[a-z_]+\\(`), `${name} is a fixed admin call`);
    }
    const writes = code.slice(code.indexOf("const WRITE_CALLS"), code.indexOf("]);", code.indexOf("const WRITE_CALLS")));
    for (const name of ["create_order_costed", "add_order_cost", "edit_order_cost", "void_order_cost", "set_order_costs_complete", "verify_historical_completion"]) assert.ok(writes.includes(`"${name}"`), `${name} must be a write call`);
    for (const name of ["order_costs", "financial_report", "list_completed_orders", "overview_summary", "customer_orders", "order_completion"]) assert.ok(!writes.includes(`"${name}"`), `${name} only reads`);
  });

  it("each owner-only function checks its permission before it reads or discloses anything", () => {
    const text = sql(M2);
    for (const [fn, permission] of Object.entries(FINANCE_CALLS)) {
      const start = text.indexOf(`function admin.${fn}(`);
      assert.ok(start >= 0, fn);
      const body = text.slice(start, text.indexOf("\n$$;", start));
      const gate = body.indexOf(`private.require_permission('${permission}')`);
      const firstRead = body.search(/\b(from|into)\s+(public|private)\./);
      assert.ok(gate >= 0, `${fn} requires ${permission}`);
      assert.ok(firstRead < 0 || gate < firstRead, `${fn}: the permission comes before the first read`);
    }
    const create = text.slice(text.indexOf("function admin.create_order(\n"));
    assert.ok(create.indexOf("private.require_permission('finance.manage')") > 0, "entering costs while creating an order is owner-only");
  });

  it("the three finance permissions are granted to the owner role only, in the migration itself", () => {
    const text = sql(M1);
    for (const p of ["finance.read", "finance.manage", "finance.verify"]) assert.ok(text.includes(`'${p}'`), p);
    assert.match(text, /insert into private\.role_permissions[^;]*'owner'[^;]*'finance\.verify'/is);
    assert.doesNotMatch(text, /role_permissions[^;]*'(staff|admin|support|viewer)'[^;]*'finance\./is, "no other role is given a finance permission");
  });

  it("the migrations are additive: nothing is dropped or deleted, no order's money, payment, loyalty entry, status or workflow switch is touched", () => {
    for (const rel of [M1, M2]) {
      const text = sql(rel);
      assert.doesNotMatch(text, /\bdrop\s+(table|column|schema|type|trigger|policy)\b/i, `${rel}: no destructive drop`);
      assert.doesNotMatch(text, /^\s*(delete\s+from|truncate\b)/im, `${rel}: no deletes or truncates`);
      assert.doesNotMatch(text, /\bupdate\s+public\.(payments|loyalty_ledger|order_items|order_status_history)\b/i, rel);
      assert.doesNotMatch(text, /(update\s+private\.business_policies|set_policy\(\s*'orders\.workflow'|default_workflow_version)/i, `${rel}: the workflow release switch is never read or changed`);
      // Every UPDATE of an order is either the order creation's own pricing (the order was created in the same function: `where id = new_id`) or the
      // completion date (the owner's one-time verification, and the backfill of orders whose status history proves the moment). Nothing else about an order is rewritten.
      for (const [statement] of text.matchAll(/\bupdate\s+public\.orders\b[^;]*;/gi)) {
        const one = statement.replace(/\s+/g, " ");
        assert.ok(/where id = new_id\b/i.test(one) || /^update public\.orders set completed_at = (p_completed_at|r\.changed_at) where/i.test(one), `${rel}: unexpected order update: ${one.slice(0, 90)}`);
      }
    }
  });

  it("every new private table has row level security and is closed to every API role; the revision and completion tables are append-only", () => {
    const text = sql(M1);
    for (const t of ["order_costs", "order_cost_revisions", "order_cost_state", "order_completions"]) {
      assert.match(text, new RegExp(`alter table private\\.${t} enable row level security`, "i"), `${t} has row level security`);
      assert.match(text, new RegExp(`revoke all on (table )?private\\.${t} from[^;]*\\banon\\b`, "i"), `${t} is revoked from the API roles`);
    }
    assert.match(text, /trigger order_cost_revisions_append_only before update or delete on private\.order_cost_revisions[\s\S]*?forbid_mutation/i, "the revision history can never be changed or deleted");
    assert.match(text, /trigger order_completions_append_only before update or delete on private\.order_completions[\s\S]*?forbid_mutation/i, "the completion record can never be changed or deleted");
    assert.match(text, /trigger order_cost_revisions_no_truncate before truncate/i);
  });

  it("no customer-facing or public code names a cost, a margin, a profit, a supplier price or a finance permission", () => {
    const staffAreas = ["src/app/admin/", "src/components/admin/", "src/lib/staff/"];
    const forbidden = /order_costs?\b|order_cost_|finance\.(read|manage|verify)|admin\/finance|staff\/finance|profit_minor|margin_bps|supplier_ref|actual_cost_minor|estimated_cost_minor|cost_state|revenue_without_costs/;
    const offenders = sourceFiles()
      .filter((p) => !staffAreas.some((area) => p.startsWith(area)))
      .filter((p) => forbidden.test(strip(read(p))));
    assert.deepEqual(offenders, [], "only the staff areas may know about costs and profit");
  });

  it("the screens ask for costs and the report only after checking finance.read, and the forms only exist for finance.manage / finance.verify", () => {
    const order = read("src/app/admin/orders/[id]/page.tsx");
    assert.match(order, /can\("finance\.read"\)\s*\?\s*settle\(\(\) => api\.orderCosts\(/);
    const orders = read("src/app/admin/orders/page.tsx");
    // The report is asked for only after finance.read is checked. The owner (refunds.read) gets the same report with the refund figures; everyone else gets it exactly as before.
    assert.match(orders, /financeAllowed\s*\?\s*settle<FinancialReport>\(\(\) => \(can\("refunds\.read"\) \? api\.financialReportNet\([^)]*\) : api\.financialReport\(/);
    assert.match(orders, /const financeAllowed = can\("finance\.read"\)/);
    // the simplified new-order form carries no cost at all (PLAT-0013); costs are added afterwards, on the order, by a person who may manage them
    const simple = strip(read("src/lib/staff/simplify-actions.ts"));
    for (const [action, permission] of [["addCostSimpleAction", "finance.manage"], ["removeCostSimpleAction", "finance.manage"], ["addPaymentSimpleAction", "payments.record"], ["reversePaymentSimpleAction", "payments.reverse"], ["createSimpleOrderAction", "orders.create"], ["updatePackageAction", "tracking.publish"], ["addPackageAction", "tracking.publish"]]) {
      const start = simple.indexOf(`export async function ${action}`);
      assert.ok(start >= 0, action);
      const body = simple.slice(start, simple.indexOf("\nexport ", start + 10) > 0 ? simple.indexOf("\nexport ", start + 10) : undefined);
      assert.ok(body.includes(`"${permission}"`), `${action} requires ${permission}`);
    }
    const actions = strip(read("src/lib/staff/actions.ts"));
    for (const [action, permission] of [["addOrderCostAction", "finance.manage"], ["editOrderCostAction", "finance.manage"], ["voidOrderCostAction", "finance.manage"], ["setCostsCompleteAction", "finance.manage"], ["verifyCompletionAction", "finance.verify"]]) {
      const start = actions.indexOf(`export async function ${action}`);
      assert.ok(start >= 0, action);
      const body = actions.slice(start, actions.indexOf("\nexport ", start + 10) > 0 ? actions.indexOf("\nexport ", start + 10) : undefined);
      assert.ok(body.includes(`"${permission}"`), `${action} requires ${permission}`);
    }
  });

  it("the one staff module a form may import besides the earlier helpers is pure: finance.ts imports no server code, driver or gateway, and forms.tsx imports no staff types", () => {
    const code = strip(read("src/lib/staff/finance.ts"));
    assert.doesNotMatch(code, /server-only|from\s+["'](pg|next\/headers)["']|from\s+["']@\/lib\/staff\/(gateway|session|api)/, "finance.ts must stay importable from the browser");
    for (const [, imported] of code.matchAll(/from\s+["']([^"']+)["']/g)) assert.match(imported, /^(\.\/types|@\/lib\/platform\/money)$/, `finance.ts imports only plain modules (${imported})`);
    assert.match(read("src/lib/staff/finance.ts"), /import type \{[^}]*\} from "\.\/types"/, "the types are imported as types, so nothing of them reaches the browser bundle");
    assert.doesNotMatch(read("src/components/admin/forms.tsx"), /from "@\/lib\/staff\/types"/);
  });

  it("finance code does money arithmetic on integer minor units only: no floating-point parsing or toFixed on an amount", () => {
    for (const rel of ["src/lib/staff/finance.ts", "src/components/admin/finance.tsx", "src/lib/staff/validation.ts", "src/app/admin/page.tsx", "src/app/admin/orders/page.tsx"]) {
      const code = strip(read(rel));
      assert.doesNotMatch(code, /\bparseFloat\(|\.toFixed\(|Number\.parseFloat\(/, `${rel} must not use floating point for money`);
    }
    const forms = strip(read("src/components/admin/forms.tsx"));
    assert.doesNotMatch(forms, /amount_minor\s*\/\s*100/, "the edit form formats an amount with the shared integer formatter");
  });

  it("the customer-facing order page shows the completion date from the order row and never a cost: the orders row type has completed_at and no finance column", () => {
    const types = read("src/lib/platform/database.types.ts");
    assert.match(types, /completed_at: Timestamp \| null;/);
  });
});
