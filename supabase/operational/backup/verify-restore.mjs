#!/usr/bin/env node
// Restores an encrypted backup into a THROWAWAY database on a LOCAL PostgreSQL server and compares it with the backup's manifest (PLAT-0012).
//   node supabase/operational/backup/verify-restore.mjs --file <x.dump.age> --identity <age key file> [--env <file>]
// Needs: M1_VERIFY_ADMIN_URL (a superuser URL of a LOCAL server, never the hosted database), M1_PG_BIN, M1_AGE_BIN.
// Exit 0 and "RESTORE VERIFIED" only if every table has the same row count and hash and every schema the same number of functions.
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { ageTool, loadEnvFile, manifest, need, pgEnv, run, same, security, sql, tool } from "./lib.mjs";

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

const work = mkdtempSync(join(tmpdir(), "m1-restore-"));
const db = `m1_restore_check_${Date.now()}`;
const adminEnv = pgEnv(admin);
adminEnv.PGSSLMODE = process.env.PGSSLMODE || "prefer";
let failed = null;
try {
  const meta = JSON.parse(readFileSync(file.replace(/\.dump\.age$/, ".manifest.json"), "utf8"));
  if (createHash("sha256").update(readFileSync(file)).digest("hex") !== meta.sha256) throw new Error("the backup file does not match its manifest (changed or damaged)");
  const dump = join(work, "restore.dump");
  run(ageTool("age"), ["--decrypt", "--identity", identity, "--output", dump, file]);
  sql(adminEnv, `create database ${db}`);
  const env = { ...adminEnv, PGDATABASE: db, PGOPTIONS: "-c check_function_bodies=off" };
  // the roles the grants and policies name (from the manifest: no passwords, never able to log in here) and the extensions schema the hosted database provides
  const lit = (s) => `'${s.replace(/'/g, "''")}'`, ident = (s) => `"${s.replace(/"/g, '""')}"`;
  const roleSql = (meta.security?.roles ?? []).map((r) => `if not exists (select 1 from pg_roles where rolname = ${lit(r.name)}) then create role ${ident(r.name)} nologin${r.bypassrls ? " bypassrls" : ""}; end if;`).join("\n");
  sql(env, `do $$ begin ${roleSql} end $$; create schema if not exists extensions; do $$ begin create extension if not exists pgcrypto with schema extensions; exception when others then null; end $$;`);
  const rs = spawnSync(tool("pg_restore"), ["--no-owner", "--dbname", db, dump], { env, encoding: "utf8", maxBuffer: 1 << 28 });
  if (rs.error) throw new Error(`pg_restore could not run: ${rs.error.message}`);
  // the only error a restore into a fresh database may report is that the schema "public" already exists
  const errors = (rs.stderr || "").split("\n").filter((l) => /error:/i.test(l) && !/schema "public" already exists/.test(l));
  if (errors.length) throw new Error(`pg_restore reported: ${errors.slice(0, 3).join(" | ")}`);
  const got = { ...manifest(env), security: security(env) };
  const want = { tables: meta.tables, functions: meta.functions };
  const problems = [];
  for (const t of new Set([...Object.keys(want.tables), ...Object.keys(got.tables)])) {
    if (!same(want.tables[t], got.tables[t])) problems.push(`${t}: backup ${JSON.stringify(want.tables[t])} restored ${JSON.stringify(got.tables[t])}`);
  }
  for (const k of ["grants", "rls"]) if (!same(meta.security?.[k], got.security[k])) problems.push(`${k}: backup ${JSON.stringify(meta.security?.[k])} restored ${JSON.stringify(got.security[k])}`);
  if (!same(want.functions, got.functions)) problems.push(`functions: backup ${JSON.stringify(want.functions)} restored ${JSON.stringify(got.functions)}`);
  if (problems.length) throw new Error(problems.slice(0, 5).join("; "));
  console.log(`RESTORE VERIFIED: ${Object.keys(got.tables).length} tables, ${Object.values(got.tables).reduce((a, t) => a + t.rows, 0)} rows, hashes, grants, row-level security and roles equal`);
} catch (e) {
  failed = e;
  console.error(`RESTORE FAILED: ${e.message}`);
} finally {
  try { sql(adminEnv, `drop database if exists ${db} with (force)`); } catch { /* the throwaway database is dropped on the next run of the server's owner at the latest */ }
  rmSync(work, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
