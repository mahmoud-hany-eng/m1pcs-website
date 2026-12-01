// PLAT-0011 (cost recovery): rules that can be checked from the SOURCE alone (no database, no server). Synthetic nothing: this reads files.
//   * the gateway's two new statements are fixed text with bound parameters, writes, and only the recording of a recovery carries an idempotency key; the refund
//     statements take the recovery as ONE more bound parameter, so nothing is built into SQL text;
//   * the two migrations are additive: no table, column or row is dropped, no data is written outside a function, and every constraint that is replaced is widened;
//   * nothing a customer sees (the account pages, the customer's receipt, the refund PDF) mentions a recovery or a cost;
//   * nothing defaults the recovery from the refund amount or from a cost, and no truthiness test can turn an entered 0 into "not stated";
//   * the browser gets only what the field needs (pure helpers, no Node module, no server code).
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const read = (p) => readFileSync(join(ROOT, p), "utf8");
const SCHEMA = "supabase/migrations/20261202120000_refund_recovery_schema.sql";
const FUNCTIONS = "supabase/migrations/20261202120100_refund_recovery_functions.sql";
/** Source without its comments, so a rule is checked on code and not on prose. */
const strip = (src) => src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`])\/\/.*$/gm, "$1");
const sqlCode = (src) => src.replace(/--.*$/gm, "");
const walk = (dir) =>
  readdirSync(join(ROOT, dir)).flatMap((name) => {
    const path = `${dir}/${name}`;
    return statSync(join(ROOT, path)).isDirectory() ? walk(path) : [path];
  });

describe("the gateway statements of the cost-recovery release", () => {
  const gateway = read("src/lib/staff/gateway.ts");
  const call = (name) => new RegExp(`^\\s*${name}: "(.+)",$`, "m").exec(gateway)?.[1];

  it("the refund statements take the recovery as one more BOUND parameter (14 to create, 8 to confirm); the two new statements are single calls with bound parameters only", () => {
    const create = call("create_refund");
    const confirm = call("confirm_refund");
    assert.match(create, /admin\.create_refund\(\$1::uuid, .*\$13::bigint, \$14::bigint\)/);
    assert.match(confirm, /admin\.confirm_refund\(\$1::uuid, \$2::date, \$3::text, \$4::text, \$5::text, \$6::bigint, \$7::boolean, \$8::text\)/);
    assert.equal(call("record_refund_recovery").includes("admin.record_refund_recovery($1::uuid, $2::bigint, $3::date, $4::text, $5::text)"), true);
    assert.equal(call("hist_set_refund_recovery"), "select admin.hist_set_refund_recovery($1::uuid, $2::uuid, $3::text, $4::bigint) as r");
    for (const name of ["create_refund", "confirm_refund", "record_refund_recovery", "hist_set_refund_recovery"]) {
      const sql = call(name);
      assert.doesNotMatch(sql, /\$\{|'\s*\+|\|\|/, `${name}: no text is built into a statement`);
      const params = [...sql.matchAll(/\$(\d+)/g)].map((m) => Number(m[1]));
      assert.deepEqual([...new Set(params)].sort((a, b) => a - b), Array.from({ length: Math.max(...params) }, (_, i) => i + 1), `${name}: parameters are numbered from 1 without a gap`);
    }
  });

  it("both new statements change data, so a failure never claims 'nothing was changed' falsely; only recording a recovery later carries an idempotency key (the import decision is safe to repeat by itself)", () => {
    const writes = gateway.slice(gateway.indexOf("const WRITE_CALLS"), gateway.indexOf("const KEYED_CALLS"));
    const keyed = gateway.slice(gateway.indexOf("const KEYED_CALLS"), gateway.indexOf("export const isWriteCall"));
    for (const name of ["record_refund_recovery", "hist_set_refund_recovery"]) assert.ok(writes.includes(`"${name}"`), `${name} is a write`);
    assert.ok(keyed.includes('"record_refund_recovery"'));
    assert.ok(!keyed.includes('"hist_set_refund_recovery"'));
  });

  it("the confirm statement sends the recovery only when it was stated: 'set' false leaves the proposal as it is", () => {
    const api = strip(read("src/lib/staff/api.ts"));
    assert.match(api, /recovery\.set \? recovery\.minor : null, recovery\.set, idempotencyKey/);
  });
});

describe("the two migrations only ADD", () => {
  const schema = sqlCode(read(SCHEMA));
  const functions = sqlCode(read(FUNCTIONS));

  it("no table, column or row is removed, and the schema file writes no data", () => {
    for (const [name, code] of [["schema", schema], ["functions", functions]]) {
      assert.doesNotMatch(code, /\bdrop\s+(table|column|schema|view|index|type)\b/i, `${name}: nothing is dropped`);
      assert.doesNotMatch(code, /^\s*truncate\b/im, `${name}: nothing is truncated (the schema file only forbids it, with a trigger)`);
      assert.doesNotMatch(code, /\balter\s+table\s+\S+\s+(drop\s+column|alter\s+column|rename)/i, `${name}: no column is removed, retyped or renamed`);
    }
    assert.doesNotMatch(schema, /^\s*(insert\s+into|update\s+\S+\s+set|delete\s+from)\b/im, "the schema file writes no row");
  });

  it("every constraint it replaces is widened (dropped and re-added in the same file, with the old values kept)", () => {
    const dropped = [...schema.matchAll(/drop constraint if exists (\w+)/g)].map((m) => m[1]);
    assert.ok(dropped.length >= 3);
    for (const name of dropped) assert.match(schema, new RegExp(`add constraint ${name}\\b`), `${name} is added again`);
    // the old event, operation and resolution values are all still allowed
    for (const old of ["requested", "issued_on_record", "confirmed", "cancelled", "failed", "corrected", "allocated", "imported", "loyalty_applied", "loyalty_waived", "loyalty_blocked", "loyalty_reversed"]) assert.ok(schema.includes(`'${old}'`), `event ${old} is still allowed`);
    assert.ok(schema.includes("'refund.recovery'") || schema.includes("refund.recovery"), "the new keyed operation is allowed");
    for (const old of ["keep_separate", "import_anyway", "leave_unallocated"]) assert.ok(schema.includes(`'${old}'`), `resolution ${old} is still allowed`);
  });

  it("the old statements of the deployed website stay: the 13-argument create_refund and the 6-argument confirm_refund are kept as wrappers that state no recovery", () => {
    assert.match(functions, /create or replace function admin\.create_refund\([^)]*p_expected_active_minor bigint\)/);
    assert.match(functions, /create or replace function admin\.confirm_refund\(p_refund_id uuid, p_issued_on date, p_method text, p_reference text, p_loyalty text, p_idempotency_key text\)/);
    assert.match(functions, /select admin\.create_refund\([^;]*null::bigint\)/i, "the old create states no recovery");
    assert.match(functions, /select admin\.confirm_refund\([^;]*null::bigint, false, p_idempotency_key\)/i, "the old confirm leaves the recovery alone");
  });

  it("the recovery ledger is private: row level security on, no policy and no grant to an API role; the table holds the money as integers", () => {
    assert.match(schema, /create table if not exists private\.refund_cost_recoveries/);
    assert.match(schema, /alter table private\.refund_cost_recoveries enable row level security/);
    assert.match(schema, /revoke all on table private\.refund_cost_recoveries from public, anon, authenticated, service_role/);
    assert.match(schema, /amount_minor\s+bigint/);
    assert.doesNotMatch(schema, /create policy[^;]*refund_cost_recoveries/i);
    assert.match(schema, /amount_minor is null or amount_minor between 0 and 10000000000/, "NULL is 'not stated', 0 is an amount, nothing is negative");
  });

  it("there is no rule that the recovery be smaller than the refund, and the cap is the cost recorded", () => {
    assert.doesNotMatch(functions, /recover[a-z_]*\s*(>|>=)\s*(p_)?(amount|refund)/i, "a recovery is never compared with the refund");
    assert.match(functions, /more than the direct cost still recoverable/);
  });
});

describe("a customer never meets a cost or a recovery", () => {
  const customerSide = [
    ...walk("src/app/account"),
    ...walk("src/lib/accounts"),
    "src/lib/platform/refund-pdf.ts",
    "src/app/account/orders/[ref]/refunds/[refundRef]/receipt/route.ts",
  ].filter((p) => /\.(ts|tsx)$/.test(p));

  it("no customer-side file mentions a recovery, a recovered cost, a direct cost or a supplier cost", () => {
    assert.ok(customerSide.length > 5);
    for (const path of new Set(customerSide)) {
      const code = strip(read(path));
      assert.doesNotMatch(code, /recover(y|ies|ed|able)|directCost|direct_cost|order_costs|refund_cost_recoveries|supplier cost/i, `${path}`);
    }
  });

  it("the public refund tables hold no cost or recovery column", () => {
    const schema = sqlCode(read(SCHEMA));
    assert.doesNotMatch(schema, /alter table public\.\w+\s+add column/i, "the recovery adds no column to a table a customer can read");
  });
});

describe("the field never decides anything on its own", () => {
  it("nothing fills the recovery from the refund amount or from a cost: the form state starts empty and the field has no default", () => {
    const forms = strip(read("src/components/admin/refund-forms.tsx"));
    assert.match(forms, /useState\(""\)/);
    assert.match(forms, /const \[recoveryText, setRecoveryText\] = useState\(""\)/, "the create form starts with an empty field");
    const field = strip(read("src/components/admin/recovery-field.tsx"));
    assert.doesNotMatch(field, /defaultValue/, "the field has no default");
    assert.doesNotMatch(forms + field, /setRecoveryText\([^)]*(amount|cost|refund)/i, "no effect copies another figure into the field");
  });

  it("no truthiness test can turn an entered 0 into 'not stated': the recovery is compared with null, never tested as a boolean", () => {
    for (const path of ["src/lib/staff/refunds.ts", "src/lib/staff/refund-work.ts", "src/lib/staff/api.ts", "src/lib/staff/refund-actions.ts", "src/components/admin/recovery-field.tsx", "src/components/admin/refund-forms.tsx"]) {
      const code = strip(read(path));
      assert.doesNotMatch(code, /(if|while)\s*\(\s*!?\s*(recoveryMinor|recovery|amountMinor)\s*\)/, `${path}: no boolean test of a recovery`);
      assert.doesNotMatch(code, /\b(recoveryMinor|recovery\.minor)\s*(\|\||\?\?)\s*(refund|amount|cost)/i, `${path}: a recovery is never defaulted to another figure`);
      assert.doesNotMatch(code, /\bparseFloat\b|\bNumber\(\s*recovery/, `${path}: money is parsed by the shared integer parser, never as a float`);
    }
  });

  it("the browser gets only pure helpers: the recovery field imports the money formatter, the refund helpers, types and the form kit", () => {
    const code = strip(read("src/components/admin/recovery-field.tsx"));
    assert.match(code, /^\s*["']use client["']/);
    for (const m of code.matchAll(/from\s+["']([^"']+)["']/g)) assert.match(m[1], /^(@\/lib\/platform\/money|@\/lib\/staff\/(refunds|refund-types|form-state)|\.\/forms)$/, `unexpected import: ${m[1]}`);
    const helper = strip(read("src/lib/staff/refunds.ts"));
    for (const m of helper.matchAll(/^import\s+(?!type)[^;]*from\s+["']([^"']+)["']/gm)) assert.equal(m[1], "@/lib/platform/money", `refunds.ts must stay browser-safe: ${m[1]}`);
  });

  it("the CSV column is read from a dedicated header only, never from the Cost column", () => {
    const parse = strip(read("src/lib/staff/historical/parse.ts"));
    assert.match(parse, /recovery: \["recoverablecost"/);
    assert.doesNotMatch(parse.slice(parse.indexOf("recovery: ["), parse.indexOf("recovery: [") + 400), /"cost"|"costs"|"directcost"/);
  });
});
