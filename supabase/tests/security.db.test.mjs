// SEC-0001: structural security invariants of the database, checked on a disposable PostgreSQL (nothing hosted is touched). They fail if a later migration
// makes a private table readable, exposes a privileged function to anon, drops a function's fixed search_path, adds an administrative function with no
// permission check, or lets a customer write what only staff may write. This does not replace the behavioural suites (db.test.mjs and the others); it
// guards the shape that those suites assume.
import assert from "node:assert/strict";
import { describe, it, after } from "node:test";
import { findPgBin } from "./harness.mjs";
import { AS, startDatabase } from "./fixtures.mjs";

const haveServer = Boolean(findPgBin());
if (!haveServer && process.env.M1_REQUIRE_PG === "1") throw new Error("M1_REQUIRE_PG=1 but no PostgreSQL server programs were found (set PG_BIN)");
const suite = haveServer ? describe : describe.skip;

// The administrative functions that carry no permission check of their own, and why that is safe: they are either self-describing (they answer only for the
// caller), or thin overloads that call the checked function, or they call a guard function first.
const NO_INLINE_CHECK = new Set([
  "run_recurring_expenses_job", // PLAT-0028: no signed-in person; it refuses everything except the server's own gateway connection carrying the one-call job marker (via_gateway() and m1.system_job)
  "my_permissions", "is_staff_member", "my_staff_profile", // answer for the caller only
  "create_refund", "confirm_refund", // old overloads delegating to the checked overloads
  "records_delete", "records_delete_preview", // private.record_cleanup_guard / record_run check permission, MFA and the deployment
  "auth_issue_login_code", "auth_cancel_login_code", "auth_check_totp_allowed", "auth_record_totp_failure", "auth_mark_reauth", "auth_reauth_fresh", "auth_begin_factor", "auth_authorize_factor", "auth_revoke_factor", "auth_register_challenge", "auth_signup_status", "records_delete_preview_choice", "records_delete_choice", "records_exist", "list_unlinked_accounts", "unlinked_account_preview", "unlinked_account_delete", "auth_set_signup_handoff", "auth_signup_handoff_key", "auth_stage_signup_handoff", "auth_approve_signup_handoff", "auth_signup_handoff_status", "auth_take_signup_handoff", "auth_open_first_enrollment", "auth_first_enrollment_ok", "auth_enroll_allowed", "auth_create_signup_continuation", "auth_start_signup_session", "auth_onboarding_pending", "auth_finish_onboarding", "auth_trust_browser", "auth_bind_trusted_browser", "auth_staff_trusted", "auth_forget_browser", "auth_revoke_my_trusted_browsers", "auth_my_trusted_browsers", // reachable only through the server's connection (private.via_gateway()), and for the customer's own session
  "my_mfa_fresh", // answers for the caller's own session only
  "synthetic_customer_delete", "synthetic_customer_preview", "synthetic_batch_delete", "synthetic_batch_preview", "synthetic_selection_delete", "synthetic_selection_preview", // private.synthetic_* guards
]);
// Functions outside admin that a signed-in customer may call, each of which checks auth.uid() itself.
const CUSTOMER_CALLABLE = new Set(["claim_customer_profile", "create_my_customer_profile", "complete_totp_login", "verify_login_code", "revoke_my_other_sessions", "my_auth_status"]);

suite("security invariants of the database (SEC-0001)", () => {
  const db = startDatabase({ schedule: "confirmed" });
  after(() => db.stop());
  const rows = (sql) => db.ok(`${AS.superuser}\\pset tuples_only on\n\\pset format unaligned\n${sql}`).split("\n").map((l) => l.trim()).filter(Boolean);

  it("anon can execute no function in admin, private or public, and holds no table grant beyond the two public lookup tables", () => {
    const fns = rows(`select n.nspname||'.'||p.proname from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname in ('admin','private','public') and p.prokind='f' and has_function_privilege('anon', p.oid, 'execute') and p.pronamespace::regnamespace::text not in ('extensions') and p.proowner <> (select oid from pg_roles where rolname='supabase_admin');`);
    assert.deepEqual(fns, []);
    const grants = rows(`select distinct table_schema||'.'||table_name||':'||privilege_type from information_schema.role_table_grants where grantee='anon' and table_schema in ('public','private','admin') order by 1;`);
    assert.deepEqual(grants, ["public.order_statuses:SELECT", "public.quote_categories:SELECT"]);
  });

  it("a signed-in customer has no grant on any private table and cannot write any financial table", () => {
    assert.deepEqual(rows(`select table_schema||'.'||table_name from information_schema.role_table_grants where grantee='authenticated' and table_schema='private';`), []);
    const writes = rows(`select distinct table_name from information_schema.role_table_grants where grantee='authenticated' and table_schema='public' and privilege_type in ('INSERT','UPDATE','DELETE','TRUNCATE') order by 1;`);
    for (const t of writes) assert.ok(["customers", "quotation_lines", "quotations"].includes(t), `unexpected write grant on public.${t}`);
    const cols = rows(`select column_name from information_schema.column_privileges where grantee='authenticated' and table_schema='public' and table_name='customers' and privilege_type='UPDATE' order by 1;`);
    for (const forbidden of ["customer_code", "source", "id", "created_at", "legacy_code"]) assert.ok(!cols.includes(forbidden), `a customer may update customers.${forbidden}`);
  });

  it("every table in public and private has row-level security on", () => {
    assert.deepEqual(rows(`select schemaname||'.'||tablename from pg_tables where schemaname in ('public','private') and not rowsecurity;`), []);
  });

  it("every SECURITY DEFINER function in admin, private and public has a fixed, empty search_path and no PUBLIC execute", () => {
    const loose = rows(`select n.nspname||'.'||p.proname from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname in ('admin','private','public') and p.prosecdef and not ('search_path=""' = any(coalesce(p.proconfig, array[]::text[])));`);
    assert.deepEqual(loose, []);
    const open = rows(`select n.nspname||'.'||p.proname from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname in ('admin','private','public') and p.prokind='f' and has_function_privilege('public', p.oid, 'execute') and p.proowner <> (select oid from pg_roles where rolname='supabase_admin');`);
    assert.deepEqual(open, []);
  });

  it("every administrative function checks a permission itself, or is one of the listed, explained exceptions", () => {
    const names = rows(`select distinct p.proname from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname='admin' and p.prokind='f' and p.prosrc !~ '(require_permission|has_permission|is_staff|require_staff)';`);
    const unexpected = names.filter((n) => !NO_INLINE_CHECK.has(n));
    assert.deepEqual(unexpected, [], "an administrative function without a permission check");
  });

  it("outside admin, only the listed customer functions (and the row-level-security helpers) are callable by a signed-in user", () => {
    const names = rows(`select p.proname from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname='public' and p.prokind='f' and has_function_privilege('authenticated', p.oid, 'execute') and p.proowner <> (select oid from pg_roles where rolname='supabase_admin');`);
    for (const n of names) assert.ok(CUSTOMER_CALLABLE.has(n), `public.${n} is callable by a customer`);
    for (const n of CUSTOMER_CALLABLE) {
      const src = rows(`select prosrc from pg_proc where proname='${n}' and pronamespace='public'::regnamespace;`).join(" ");
      assert.match(src, /auth\.uid\(\)/, `${n} must act only for the signed-in user`);
    }
  });

  it("claim codes: 20 characters, only the hash is stored, single use, expiring, rate limited, and a failure never says why", () => {
    const src = rows(`select prosrc from pg_proc where proname='claim_customer_profile' and pronamespace='public'::regnamespace;`).join(" ");
    assert.match(src, /char_length\(normalised\) <> 20/);
    assert.match(src, /code_hash = sha256/);
    assert.match(src, /used_at is null and revoked_at is null and expires_at > now\(\)/);
    assert.match(src, /for update/);
    assert.match(src, /recent_failures >= 5/);
    assert.ok(!/raise exception '[^']*(expired|used|revoked|wrong code|not found)/i.test(src), "a failed claim must not reveal why");
    const cols = rows(`select column_name from information_schema.columns where table_schema='private' and table_name='customer_claim_codes' order by 1;`);
    assert.ok(!cols.includes("code"), "the clear code must never be stored");
  });

  it("a customer cannot read another customer's rows, any private table, or run the deletion functions", () => {
    db.denied(`${AS.alice}select * from private.audit_log limit 1;`, "", /permission denied/);
    db.denied(`${AS.alice}select admin.records_delete(array[]::uuid[], array[]::uuid[], 'x', 'x');`, "", /permission|not allowed|staff|owner/i);
    db.denied(`${AS.alice}select admin.synthetic_selection_delete(array[]::uuid[], array[]::uuid[], 'x', 'x', false);`, "", /permission|not allowed|staff|owner|disabled|synthetic/i);
    const seen = db.ok(`${AS.alice}select count(*) from public.customers where id <> :'custA';`);
    assert.match(seen, /\b0\b/);
    db.denied(`${AS.anon}select * from public.customers limit 1;`, "", /permission denied/);
  });
});
