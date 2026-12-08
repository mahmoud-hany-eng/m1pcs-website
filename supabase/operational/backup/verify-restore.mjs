#!/usr/bin/env node
// Restores an encrypted backup into a THROWAWAY database on a LOCAL PostgreSQL server and compares it with the backup's manifest (PLAT-0012).
//   node supabase/operational/backup/verify-restore.mjs --file <x.dump.age> --identity <age key file> [--env <file>]
// Needs: M1_VERIFY_ADMIN_URL (a superuser URL of a LOCAL server, never the hosted database), M1_PG_BIN, M1_AGE_BIN.
// Exit 0 and "RESTORE VERIFIED" only if every table has the same row count and hash and every schema the same number of functions.
import { appendFileSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { ageTool, defaultAclStatements, loadEnvFile, manifest, need, pgEnv, rolesInDump, rows, run, same, security, sql, tool } from "./lib.mjs";

const arg = (n) => { const i = process.argv.indexOf(n); return i > 0 ? process.argv[i + 1] : undefined; };
loadEnvFile(arg("--env"));
const identity = arg("--identity") || process.env.M1_AGE_IDENTITY;
// without --file the newest backup of M1_BACKUP_DIR is verified
const newest = () => { const d = process.env.M1_BACKUP_DIR; const f = d && existsSync(d) ? readdirSync(d).filter((x) => /^m1-ops-.*\.dump\.age$/.test(x)).sort().pop() : null; return f ? join(d, f) : null; };
const file = arg("--file") || newest();
if (!file || !identity) { console.error("usage: verify-restore.mjs [--file <x.dump.age>] [--identity <key file>]  (defaults: newest file of M1_BACKUP_DIR, M1_AGE_IDENTITY)"); process.exit(2); }

const admin = need("M1_VERIFY_ADMIN_URL");
const host = new URL(admin).hostname;
if (!["127.0.0.1", "localhost", "::1", "[::1]"].includes(host)) { console.error(`REFUSED: the restore test runs only on a local server (got ${host}), never on the hosted database`); process.exit(2); }

const crumbs = join(dirname(file), "verify.log");
// a line per stage, written before the stage starts: if the computer stops, the last line says where
const stage = (m) => { const l = `${new Date().toISOString()} ${m}`; console.log(l); try { appendFileSync(crumbs, l + "\n"); } catch { /* the log is a convenience */ } };

const work = mkdtempSync(join(tmpdir(), "m1-restore-"));
const adminEnv = pgEnv(admin);
adminEnv.PGSSLMODE = process.env.PGSSLMODE_LOCAL || "prefer";
delete adminEnv.PGSSLROOTCERT; // the CA certificate is for the hosted database only
const lit = (v) => `'${v.replace(/'/g, "''")}'`, ident = (v) => `"${v.replace(/"/g, '""')}"`;
let failed = null;
let db = null;
let cleanup = () => {};
try {
  const meta = JSON.parse(readFileSync(file.replace(/\.dump\.age$/, ".manifest.json"), "utf8"));
  stage("check the file against its manifest");
  if (createHash("sha256").update(readFileSync(file)).digest("hex") !== meta.sha256) throw new Error("the backup file does not match its manifest (changed or damaged)");
  const dump = join(work, "restore.dump");
  stage("decrypt");
  run(ageTool("age"), ["--decrypt", "--identity", identity, "--output", dump, file]);

  // databases left behind by a run that was interrupted (the computer stopped): they are ours, throwaway, and local
  stage("remove throwaway databases of interrupted runs");
  for (const old of rows(sql(adminEnv, "select datname from pg_database where datname like 'm1\\_restore\\_check\\_%'"))) sql(adminEnv, `drop database if exists ${ident(old)} with (force)`);

  // every role the dump names (owners, grantees, default-privilege roles) and the ones the manifest recorded; the memberships between them
  stage("list the roles the dump names");
  const textFile = join(work, "restore.sql");
  run(tool("pg_restore"), ["--no-comments", "--file", textFile, dump]);
  const wanted = new Set([...rolesInDump(readFileSync(textFile, "utf8").replace(/\r\n?/g, "\n")), ...(meta.security?.roles ?? []).map((r) => r.name)]);
  for (const line of meta.security?.members ?? []) for (const n of line.split(">").slice(0, 2)) if (!/^pg_/.test(n)) wanted.add(n);
  const bypass = new Set((meta.security?.roles ?? []).filter((r) => r.bypassrls).map((r) => r.name));
  const ensureRoles = (names) => {
    for (const n of names) if (n && n !== "postgres" && !/^pg_/.test(n)) sql(adminEnv, `do $$ begin if not exists (select 1 from pg_roles where rolname = ${lit(n)}) then create role ${ident(n)} nologin${bypass.has(n) ? " bypassrls" : ""}; end if; end $$;`);
  };
  // memberships are cluster-wide: whatever an earlier run (or an earlier attempt of yours) left between these roles must not leak into this comparison
  const clearMemberships = () => {
    const names = [...wanted, "postgres"].map(lit).join(", ");
    for (const line of rows(sql(adminEnv, `select r.rolname || '>' || m.rolname from pg_auth_members am join pg_roles r on r.oid = am.roleid join pg_roles m on m.oid = am.member where r.rolname in (${names}) or m.rolname in (${names})`))) {
      const [role, member] = line.split(">");
      try { sql(adminEnv, `revoke ${ident(role)} from ${ident(member)}`); } catch { /* a membership of the bootstrap superuser itself cannot be revoked; it is not compared */ }
    }
  };
  stage("clear leftover role memberships");
  clearMemberships();
  cleanup = clearMemberships;
  stage(`create ${wanted.size} roles (no login, no password)`);
  ensureRoles(wanted);
  const members = meta.security?.members ?? null;
  if (members) {
    for (const line of members) {
      const [role, member, admin_option] = line.split(">");
      try { sql(adminEnv, `grant ${/^pg_/.test(role) ? role : ident(role)} to ${ident(member)}${admin_option === "t" ? " with admin option" : ""}`); } catch { /* reported by the membership comparison */ }
    }
  }

  // restore WITH ownership, as a superuser: the grants only mean something next to the owners (an owner's own privileges are not listed)
  let errors = [];
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    db = `m1_restore_check_${Date.now()}`;
    stage(`restore, attempt ${attempt}`);
    sql(adminEnv, `create database ${ident(db)}`);
    const env = { ...adminEnv, PGDATABASE: db, PGOPTIONS: "-c check_function_bodies=off" };
    // the extensions schema the hosted database provides
    sql(env, "create schema if not exists extensions; do $$ begin create extension if not exists pgcrypto with schema extensions; exception when others then null; end $$;");
    const rs = spawnSync(tool("pg_restore"), ["--dbname", db, dump], { env, encoding: "utf8", maxBuffer: 1 << 28, windowsHide: true });
    if (rs.error) throw new Error(`pg_restore could not run: ${rs.error.message}`);
    // the only error a restore into a fresh database may report is that the schema "public" already exists
    errors = (rs.stderr || "").replace(/\r\n?/g, "\n").split("\n").filter((l) => /error:/i.test(l) && !/schema "public" already exists/.test(l));
    const missing = new Set();
    for (const l of (rs.stderr || "").replace(/\r\n?/g, "\n").split("\n")) { const m = /role "([^"]+)" does not exist/.exec(l); if (m) missing.add(m[1]); }
    if (!errors.length) break;
    if (!missing.size || attempt === 3) break;
    stage(`a role was missing (${missing.size}); creating it and restoring again`);
    ensureRoles(missing);
    sql(adminEnv, `drop database if exists ${ident(db)} with (force)`);
    db = null;
  }
  if (errors.length) throw new Error(`pg_restore reported: ${errors.slice(0, 3).join(" | ")}`);
  const env = { ...adminEnv, PGDATABASE: db };
  // the default privileges that belong to no schema are not in the dump; they come from the manifest (after the objects exist, so they change nothing already restored)
  if (meta.security?.defaultAcls) { stage("put back the global default privileges"); for (const st of defaultAclStatements(meta.security.defaultAcls)) sql(env, st); }
  stage("compare");
  const got = { ...manifest(env), security: security(env) };
  const want = { tables: meta.tables, functions: meta.functions };
  const problems = [];
  for (const t of new Set([...Object.keys(want.tables), ...Object.keys(got.tables)])) {
    if (!same(want.tables[t], got.tables[t])) problems.push(`${t}: backup ${JSON.stringify(want.tables[t])} restored ${JSON.stringify(got.tables[t])}`);
  }
  const notes = [];
  for (const k of ["grants", "rls", "owners", "defaults", "members"]) {
    if (meta.security?.[k] === undefined) { notes.push(`${k}: not recorded in this older backup, so not compared`); continue; }
    if (!same(meta.security[k], got.security[k])) problems.push(`${k}: backup ${JSON.stringify(meta.security[k])} restored ${JSON.stringify(got.security[k])}`);
  }
  if (!same(want.functions, got.functions)) problems.push(`functions: backup ${JSON.stringify(want.functions)} restored ${JSON.stringify(got.functions)}`);
  if (problems.length) throw new Error(problems.slice(0, 5).join("; "));
  for (const n of notes) console.log(`NOTE ${n}`);
  console.log(`RESTORE VERIFIED: ${Object.keys(got.tables).length} tables, ${Object.values(got.tables).reduce((a, t) => a + t.rows, 0)} rows, hashes, ${meta.security?.grants?.count ?? "?"} grants, row-level security and roles equal${notes.length ? ` (${notes.length} check(s) not available for this older backup)` : ", owners, default privileges and role memberships equal"}`);
} catch (e) {
  failed = e;
  console.error(`RESTORE FAILED: ${e.message}`);
} finally {
  try { if (db) sql(adminEnv, `drop database if exists ${ident(db)} with (force)`); } catch { /* removed at the start of the next run */ }
  try { cleanup(); } catch { /* cleared at the start of the next run */ }
  rmSync(work, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
