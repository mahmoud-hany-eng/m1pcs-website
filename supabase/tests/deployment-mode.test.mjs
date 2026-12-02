// PLAT-0012: the deployment identity gate. Pure rules, no database, no network: an operational deployment needs every condition, anything else that touches the
// operational database is blocked, and the existing development and public-site behaviour is unchanged.
import assert from "node:assert/strict";
import { register } from "node:module";
import { describe, it } from "node:test";

register("./support/alias-loader.mjs", import.meta.url);
let dm = null, staff = null, accounts = null, cleanup = null, skip = false;
try {
  dm = await import("../../src/lib/platform/deployment-mode.ts");
  staff = await import("../../src/lib/staff/flag.ts");
  accounts = await import("../../src/lib/accounts/shared/flag.ts");
  cleanup = await import("../../src/lib/staff/synthetic-cleanup.ts");
} catch (e) { skip = `this Node version cannot import TypeScript directly (${e.code ?? e.message})`; }
const suite = skip ? describe.skip : describe;

const SHA = "a".repeat(40), OPS = "vhtfuhicounxgvfqylop", DEV = "tqdkxqjiadwashhwuglx";
const gw = (ref) => [`postgresql://m1_staff_gateway.${ref}:pw`, "pooler.example.test:6543/postgres"].join(String.fromCharCode(64));
const OP = {
  M1_DEPLOYMENT_MODE: "operational", VERCEL_ENV: "production", NEXT_PUBLIC_SUPABASE_URL: `https://${OPS}.supabase.co`, M1_OPERATIONAL_PROJECT_REF: OPS,
  STAFF_GATEWAY_DATABASE_URL: gw(OPS), VERCEL_GIT_COMMIT_SHA: SHA, M1_APPROVED_RELEASE_SHA: SHA, M1_COMMERCIAL_LAUNCH_APPROVED: "true",
  STAFF_ADMIN_ENABLED: "true", CUSTOMER_ACCOUNTS_ENABLED: "true",
};
const blocked = (env, reason) => assert.deepEqual(dm.deploymentMode(env), { mode: "blocked", reason });

suite("the deployment identity gate (fail closed)", () => {
  it("a fully verified operational deployment is operational, and only then does Production run staff tooling and customer accounts", () => {
    assert.deepEqual(dm.deploymentMode(OP), { mode: "operational" });
    assert.equal(staff.isStaffAdminEnabled(OP), true);
    assert.equal(accounts.isCustomerAccountsEnabled(OP), true);
  });
  it("each missing condition blocks it (and the switches stay off)", () => {
    blocked({ ...OP, VERCEL_ENV: "preview" }, "operational_not_production");
    blocked({ ...OP, VERCEL_ENV: undefined }, "operational_not_production");
    blocked({ ...OP, NEXT_PUBLIC_SUPABASE_URL: `https://${DEV}.supabase.co` }, "operational_database_mismatch");
    blocked({ ...OP, NEXT_PUBLIC_SUPABASE_URL: undefined }, "operational_database_mismatch");
    blocked({ ...OP, M1_OPERATIONAL_PROJECT_REF: DEV }, "operational_database_mismatch");
    blocked({ ...OP, M1_OPERATIONAL_PROJECT_REF: undefined }, "operational_database_mismatch");
    blocked({ ...OP, STAFF_GATEWAY_DATABASE_URL: gw(DEV) }, "gateway_database_mismatch");
    blocked({ ...OP, STAFF_GATEWAY_DATABASE_URL: undefined }, "gateway_database_mismatch");
    blocked({ ...OP, SYNTHETIC_CLEANUP_ENABLED: "true" }, "synthetic_cleanup_configured");
    blocked({ ...OP, SYNTHETIC_CLEANUP_PROJECT_REF: OPS }, "synthetic_cleanup_configured");
    blocked({ ...OP, M1_APPROVED_RELEASE_SHA: "b".repeat(40) }, "release_not_approved");
    blocked({ ...OP, M1_APPROVED_RELEASE_SHA: undefined }, "release_not_approved");
    blocked({ ...OP, VERCEL_GIT_COMMIT_SHA: undefined, M1_APPROVED_RELEASE_SHA: undefined }, "release_not_approved");
    blocked({ ...OP, M1_COMMERCIAL_LAUNCH_APPROVED: undefined }, "commercial_launch_not_approved");
    blocked({ ...OP, M1_COMMERCIAL_LAUNCH_APPROVED: "yes" }, "commercial_launch_not_approved");
    for (const env of [{ ...OP, VERCEL_ENV: "preview" }, { ...OP, M1_APPROVED_RELEASE_SHA: "b".repeat(40) }, { ...OP, M1_COMMERCIAL_LAUNCH_APPROVED: undefined }]) {
      assert.equal(staff.isStaffAdminEnabled(env), false);
      assert.equal(accounts.isCustomerAccountsEnabled(env), false);
    }
  });
  it("the operational database is never reachable outside an operational deployment (a Preview, a branch deployment, the public site)", () => {
    for (const vercel of ["preview", "development", "production", undefined]) {
      blocked({ VERCEL_ENV: vercel, NEXT_PUBLIC_SUPABASE_URL: `https://${OPS}.supabase.co`, STAFF_ADMIN_ENABLED: "true" }, "operational_database_outside_operational_mode");
      blocked({ VERCEL_ENV: vercel, STAFF_GATEWAY_DATABASE_URL: gw(OPS) }, "operational_database_outside_operational_mode");
    }
    const preview = { VERCEL_ENV: "preview", NEXT_PUBLIC_SUPABASE_URL: `https://${OPS}.supabase.co`, STAFF_ADMIN_ENABLED: "true", CUSTOMER_ACCOUNTS_ENABLED: "true" };
    assert.deepEqual(staff.staffAdminGate(preview), { enabled: false, reason: "blocked_deployment" });
    assert.deepEqual(accounts.customerAccountsGate(preview), { enabled: false, reason: "blocked_deployment" });
  });
  it("development and the public site behave exactly as before", () => {
    const dev = { VERCEL_ENV: "preview", NEXT_PUBLIC_SUPABASE_URL: `https://${DEV}.supabase.co`, STAFF_GATEWAY_DATABASE_URL: gw(DEV), STAFF_ADMIN_ENABLED: "true", CUSTOMER_ACCOUNTS_ENABLED: "true" };
    assert.deepEqual(dm.deploymentMode(dev), { mode: "development" });
    assert.equal(staff.isStaffAdminEnabled(dev), true);
    assert.equal(accounts.isCustomerAccountsEnabled(dev), true);
    const site = { VERCEL_ENV: "production", STAFF_ADMIN_ENABLED: "true", CUSTOMER_ACCOUNTS_ENABLED: "true", NEXT_PUBLIC_SUPABASE_URL: `https://${DEV}.supabase.co` };
    assert.deepEqual(dm.deploymentMode(site), { mode: "production_site" });
    assert.deepEqual(staff.staffAdminGate(site), { enabled: false, reason: "blocked_in_production" });
    assert.deepEqual(accounts.customerAccountsGate(site), { enabled: false, reason: "blocked_in_production" });
    assert.deepEqual(staff.staffAdminGate({ VERCEL_ENV: "production" }), { enabled: false, reason: "flag_off" });
  });
  it("the DEV-only deletion tool is never available in an operational deployment or against the operational database", () => {
    const open = (extra) => ({ SYNTHETIC_CLEANUP_ENABLED: "true", SYNTHETIC_CLEANUP_PROJECT_REF: DEV, NEXT_PUBLIC_SUPABASE_URL: `https://${DEV}.supabase.co`, VERCEL_ENV: "preview", ...extra });
    assert.equal(cleanup.isSyntheticCleanupAvailable(open({})), true, "still available on the DEV preview it was built for");
    assert.equal(cleanup.isSyntheticCleanupAvailable({ ...OP, SYNTHETIC_CLEANUP_ENABLED: "true", SYNTHETIC_CLEANUP_PROJECT_REF: OPS }), false);
    assert.equal(cleanup.isSyntheticCleanupAvailable(open({ NEXT_PUBLIC_SUPABASE_URL: `https://${OPS}.supabase.co`, SYNTHETIC_CLEANUP_PROJECT_REF: OPS })), false);
    assert.equal(cleanup.isSyntheticCleanupAvailable(open({ M1_DEPLOYMENT_MODE: "operational" })), false);
  });
});
