// PLAT-0013: the backup and the restore proof against a database that looks like a HOSTED SUPABASE project: objects owned by several service roles, `postgres` holding
// privileges on objects it does not own, default privileges (also the global ones, which pg_dump --schema does not carry), role memberships. The earlier test uses one
// owner for everything, which hides every one of these. Also: Windows line endings, an older backup's manifest, interrupted runs, and that verification still FAILS
// when a recorded fact differs (nothing was weakened). Synthetic data only.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { findPgBin, startCluster } from "./harness.mjs";
import { startDatabase } from "./fixtures.mjs";
import { seedIdempotencyFixtures } from "./support/idempotency-helpers.mjs";
import { makeSupabaseLike } from "./support/supabase-like.mjs";
import { ROOT } from "./support/browser.mjs";
import { defaultAclStatements, rolesInDump } from "../operational/backup/lib.mjs";

const bin = findPgBin();
const have = (c, a = ["--version"]) => spawnSync(c, a, { encoding: "utf8" });
const major = (s) => /(\d+)\.\d+/.exec(s ?? "")?.[1];
const serverMajor = bin ? major(have(join(bin, "postgres")).stdout) : null;
const dumpOk = bin && existsSync(join(bin, "pg_dump")) && major(have(join(bin, "pg_dump")).stdout) === serverMajor;
const ageOk = have("age").status === 0 && have("age-keygen").status === 0;
const ready = Boolean(bin && dumpOk && ageOk);
if (!ready && process.env.M1_REQUIRE_BACKUP_TOOLS === "1") throw new Error("M1_REQUIRE_BACKUP_TOOLS=1 but pg_dump/pg_restore (matching the server) or age are missing");
const suite = ready ? describe : describe.skip;

suite("the backup and restore proof against a Supabase-like database (owners, grants to postgres, default privileges, memberships)", () => {
  let db, restore, work, key, recipient, env, file, manifestPath, manifest;
  const node = (script, args, extra = {}, binDir = bin) => spawnSync(process.execPath, [join(ROOT, script), ...args], { env: { ...env, M1_PG_BIN: binDir, ...extra }, encoding: "utf8" });
  const url = (c, name, user = "postgres") => `postgresql://${user}@127.0.0.1:${c.port}/${name}`;
  const verify = (extra = {}, binDir = bin, f = file) => node("supabase/operational/backup/verify-restore.mjs", ["--file", f, "--identity", key], extra, binDir);
  /** A copy of the backup whose manifest is changed by `edit`, in its own folder (the file itself, being hashed, is the same). */
  const withManifest = (name, edit) => {
    const dir = join(work, name);
    mkdirSync(dir, { recursive: true });
    const base = file.split(/[\\/]/).pop();
    writeFileSync(join(dir, base), readFileSync(file));
    const m = JSON.parse(readFileSync(manifestPath, "utf8"));
    edit(m);
    writeFileSync(join(dir, base.replace(/\.dump\.age$/, ".manifest.json")), JSON.stringify(m));
    return join(dir, base);
  };

  before(() => {
    db = startDatabase({ schedule: "confirmed", tcp: true });
    seedIdempotencyFixtures(db, { probes: false });
    makeSupabaseLike(db.cluster);
    restore = startCluster({ database: "m1restore", tcp: true });
    work = mkdtempSync(join(tmpdir(), "m1-backup-supa-"));
    key = join(work, "key.txt");
    const k = have("age-keygen", ["-o", key]);
    recipient = /(age1[a-z0-9]+)/.exec(k.stderr + k.stdout)[1];
    assert.ok(db.cluster.psql("create role m1_backup login bypassrls; grant pg_read_all_data to m1_backup; alter role m1_backup set default_transaction_read_only = on;").ok);
    env = { ...process.env, PGSSLMODE: "disable", M1_BACKUP_DATABASE_URL: url(db.cluster, db.cluster.database, "m1_backup"), M1_AGE_RECIPIENT: recipient, M1_BACKUP_DIR: join(work, "local"), M1_VERIFY_ADMIN_URL: url(restore, "postgres") };
    const r = node("supabase/operational/backup/backup.mjs", []);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    file = join(work, "local", readdirSync(join(work, "local")).find((f) => f.endsWith(".dump.age")));
    manifestPath = file.replace(/\.dump\.age$/, ".manifest.json");
    manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  });
  after(() => { db?.stop(); restore?.stop(); if (work) rmSync(work, { recursive: true, force: true }); });

  it("the fixture is a faithful reproduction: several owners, grants to postgres on objects it does not own, global default privileges, memberships", () => {
    const own = db.cluster.psql("select count(distinct relowner::regrole::text) from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname in ('public','private','auth')").out;
    assert.ok(Number(own) >= 3, `objects of several owners (${own})`);
    assert.ok(Number(db.cluster.psql("select count(*) from pg_class c join pg_namespace n on n.oid = c.relnamespace, aclexplode(c.relacl) a where n.nspname = 'auth' and a.grantee = 'postgres'::regrole").out) > 5, "postgres holds privileges on auth objects owned by another role");
    assert.ok(Number(db.cluster.psql("select count(*) from pg_default_acl where defaclnamespace = 0").out) >= 1, "a global default privilege");
    assert.ok(manifest.security.owners.count > 100 && manifest.security.defaults.count >= 10 && manifest.security.members.length >= 3 && manifest.security.defaultAcls.some((l) => l.split("|")[1] === "*"), "the manifest records owners, default privileges, memberships and the global defaults");
    assert.ok(manifest.security.roles.some((r) => r.name === "supabase_auth_admin") && manifest.security.roles.some((r) => r.name === "supabase_admin"), "the OWNER roles are in the manifest, not only the grantees");
  });

  it("the defect reproduced: restoring WITHOUT ownership loses the grants of postgres on objects it does not own (this is what made 754 become 540), and the comparison sees it", () => {
    const dir = mkdtempSync(join(work, "noowner-"));
    const dump = join(dir, "x.dump");
    assert.equal(have("age", ["--decrypt", "--identity", key, "--output", dump, file]).status, 0);
    const admin = (sql, dbn = "postgres") => spawnSync(join(bin, "psql"), ["-X", "-q", "-At", "-h", "127.0.0.1", "-p", String(restore.port), "-U", "postgres", "-d", dbn, "-c", sql], { encoding: "utf8" });
    for (const r of manifest.security.roles) admin(`do $$ begin if not exists (select 1 from pg_roles where rolname = '${r.name}') then create role "${r.name}" nologin; end if; end $$`);
    admin("create database zz_noowner");
    spawnSync(join(bin, "pg_restore"), ["--no-owner", "--dbname", "zz_noowner", "-h", "127.0.0.1", "-p", String(restore.port), "-U", "postgres", dump], { encoding: "utf8" });
    const count = admin("select count(*) from pg_class c join pg_namespace n on n.oid = c.relnamespace, aclexplode(c.relacl) a where n.nspname = 'auth' and a.grantee = 'postgres'::regrole and c.relowner <> 'postgres'::regrole", "zz_noowner").stdout.trim();
    assert.equal(count, "0", "without ownership every object belongs to the restoring user, so its own privileges are no longer listed as grants");
    admin("drop database zz_noowner with (force)");
  });

  it("the restore reproduces every table, function, grant, owner, default privilege, membership, row-level-security switch and policy, with no role made by hand", () => {
    const r = verify();
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /RESTORE VERIFIED/);
    assert.match(r.stdout, /owners, default privileges and role memberships equal/);
    assert.match(r.stdout, /put back the global default privileges/);
  });

  it("an older backup (its manifest lacks owners, defaults and memberships) still restores and is compared on grants and row-level security, and says what it could not check", () => {
    const old = withManifest("old", (m) => { for (const k of ["owners", "defaults", "defaultAcls", "members"]) delete m.security[k]; });
    const r = verify({}, bin, old);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /RESTORE VERIFIED/);
    for (const k of ["owners", "defaults", "members"]) assert.match(r.stdout, new RegExp(`NOTE ${k}: not recorded in this older backup`));
    assert.match(r.stdout, /3 check\(s\) not available/);
  });

  it("verification still FAILS when a recorded fact differs: a grant, an owner, a default privilege, a membership, a row, a function count", () => {
    const cases = [
      ["grants", (m) => { m.security.grants.hash = "0".repeat(32); }, /grants:/],
      ["owners", (m) => { m.security.owners.count += 1; }, /owners:/],
      ["defaults", (m) => { m.security.defaults.hash = "0".repeat(32); }, /defaults:/],
      ["members", (m) => { m.security.members.push("supabase_admin>postgres>false"); }, /members:/],
      ["rls", (m) => { m.security.rls.count += 1; }, /rls:/],
      ["table", (m) => { m.tables["private.staff_members"].rows += 1; }, /private\.staff_members/],
      ["functions", (m) => { m.functions.private += 1; }, /functions:/],
    ];
    for (const [name, edit, pattern] of cases) {
      const r = verify({}, bin, withManifest(`bad-${name}`, edit));
      assert.notEqual(r.status, 0, `${name} must fail`);
      assert.match(r.stdout + r.stderr, pattern, name);
      assert.match(r.stderr, /RESTORE FAILED/, name);
    }
  });

  it("Windows line endings (CRLF from psql) do not break the manifest, the roles or the comparison", { skip: process.platform === "win32" }, () => {
    const shim = mkdtempSync(join(work, "crlf-"));
    for (const t of ["pg_dump", "pg_restore", "postgres"]) symlinkSync(join(bin, t), join(shim, t));
    writeFileSync(join(shim, "psql"), `#!/bin/sh\n"${join(bin, "psql")}" "$@" | sed 's/$/\\r/'\nexit \${PIPESTATUS:-0}\n`);
    chmodSync(join(shim, "psql"), 0o755);
    const b = node("supabase/operational/backup/backup.mjs", [], { M1_BACKUP_DIR: join(work, "crlf-out") }, shim);
    assert.equal(b.status, 0, b.stdout + b.stderr);
    const f2 = join(work, "crlf-out", readdirSync(join(work, "crlf-out")).find((f) => f.endsWith(".dump.age")));
    const m2 = JSON.parse(readFileSync(f2.replace(/\.dump\.age$/, ".manifest.json"), "utf8"));
    assert.deepEqual(Object.keys(m2.tables).sort(), Object.keys(manifest.tables).sort(), "the same tables, with no stray carriage return in a name");
    assert.equal(m2.security.grants.hash, manifest.security.grants.hash);
    const r = verify({}, shim, f2);
    assert.equal(r.status, 0, r.stdout + r.stderr);
  });

  it("databases left behind by an interrupted run are removed, and a stage log is written next to the backup", () => {
    assert.ok(restore.psql("create database m1_restore_check_111", { db: "postgres" }).ok);
    const r = verify();
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(restore.psql("select count(*) from pg_database where datname like 'm1\\_restore\\_check\\_%'", { db: "postgres" }).out, "0");
    assert.match(readFileSync(join(work, "local", "verify.log"), "utf8"), /restore, attempt 1[\s\S]*compare/);
  });

  it("a role the dump needs that nobody listed is created and the restore is retried (never a hand-made role)", () => {
    const stripped = withManifest("noroles", (m) => { m.security.roles = []; m.security.members = []; delete m.security.members; });
    const r = verify({}, bin, stripped);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /RESTORE VERIFIED/);
  });

  it("the one-command wrapper verifies an existing backup without contacting the hosted database, refuses non-DEV hosts, and never prints the password", () => {
    const folder = mkdtempSync(join(work, "wrapper-"));
    mkdirSync(join(folder, "dumps"), { recursive: true });
    const w = (args, extra = {}, input = "") => spawnSync(process.execPath, [join(ROOT, "supabase/operational/backup/dev-backup.mjs"), "--dir", folder, ...args], { env: { ...env, M1_PG_BIN: bin, M1_PG_MAJOR_REQUIRED: major(have(join(bin, "pg_dump")).stdout), ...extra }, encoding: "utf8", input });
    assert.equal(w(["--check"]).status, 0);
    const bad = w([], {}, "evil.example.com\nSuperSecret-Passw0rd-xyz\n");
    assert.notEqual(bad.status, 0);
    assert.match(bad.stdout + bad.stderr, /does not look like a Supabase pooler host/);
    assert.doesNotMatch(bad.stdout + bad.stderr, /SuperSecret/);
    const v = w(["--verify-only", "--file", file, "--identity", key]);
    assert.equal(v.status, 0, v.stdout + v.stderr);
    assert.match(v.stdout, /the backup restores and matches/);
    assert.ok(existsSync(join(folder, "VERIFIED.txt")));
    const missing = w(["--verify-only", "--identity", key]);
    assert.notEqual(missing.status, 0, "no backup in the folder is refused");
  });
});

describe("reading the roles and default privileges (pure functions, no server needed)", () => {
  it("rolesInDump finds owners, grantees, revoked roles, default-privilege roles and quoted names, and ignores PUBLIC and built-in pg_ roles", () => {
    const text = [
      "ALTER TABLE auth.users OWNER TO supabase_auth_admin;",
      "GRANT SELECT,INSERT ON TABLE public.t TO anon, authenticated, \"Odd Role\";",
      "REVOKE ALL ON FUNCTION public.f() FROM PUBLIC;",
      "GRANT ALL ON TABLE auth.users TO postgres WITH GRANT OPTION GRANTED BY supabase_admin;",
      "ALTER DEFAULT PRIVILEGES FOR ROLE supabase_admin IN SCHEMA public GRANT ALL ON TABLES TO service_role;",
      "GRANT pg_read_all_data TO m1_backup;",
    ];
    for (const eol of ["\n", "\r\n"]) {
      const got = rolesInDump(text.join(eol).replace(/\r\n?/g, "\n")).sort();
      assert.deepEqual(got, ["Odd Role", "anon", "authenticated", "m1_backup", "postgres", "service_role", "supabase_admin", "supabase_auth_admin"], JSON.stringify(eol));
    }
  });

  it("defaultAclStatements rebuilds only the global default privileges, from nothing, with the owner's own entry and PUBLIC kept exactly", () => {
    const st = defaultAclStatements([
      "supabase_admin|*|f|supabase_admin|EXECUTE|false", "supabase_admin|*|f|public|EXECUTE|false", "supabase_admin|*|f|postgres|EXECUTE|false",
      "postgres|public|r|anon|SELECT|false",
    ]);
    assert.deepEqual(st, [
      "alter default privileges for role supabase_admin revoke all on FUNCTIONS from supabase_admin, public",
      "alter default privileges for role supabase_admin grant EXECUTE on FUNCTIONS to supabase_admin",
      "alter default privileges for role supabase_admin grant EXECUTE on FUNCTIONS to PUBLIC",
      "alter default privileges for role supabase_admin grant EXECUTE on FUNCTIONS to postgres",
    ]);
    assert.throws(() => defaultAclStatements(["x|*|Z|y|SELECT|false"]), /unknown kind/);
  });
});
