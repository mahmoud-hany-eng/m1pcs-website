// Shared helpers of the operational backup (PLAT-0012). No dependency beyond Node, the PostgreSQL client tools and `age`.
// Secrets: the database URL comes from the environment or a restricted env file and is never printed, logged or put on a command line.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const IS_WIN = process.platform === "win32";
export const SCHEMAS = ["public", "private", "admin", "auth", "supabase_migrations"];
// rows that change on every sign-in say nothing about the business data; they are dumped but not compared
const VOLATILE = new Set(["auth.sessions", "auth.refresh_tokens", "auth.audit_log_entries", "auth.flow_state", "auth.one_time_tokens", "auth.mfa_challenges"]);

/** Reads KEY=VALUE lines (no export, no quotes handling beyond surrounding quotes) into process.env without overriding what is set. */
export function loadEnvFile(path) {
  if (!path || !existsSync(path)) return;
  for (const line of readFileSync(path, "utf8").split(/\r?\n/)) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line);
    if (m && !(m[1] in process.env)) process.env[m[1]] = m[2].replace(/^"(.*)"$/, "$1");
  }
}

export function need(name) {
  const v = process.env[name];
  if (!v) throw new Error(`${name} is not set`);
  return v;
}

export function tool(name) {
  const dir = process.env.M1_PG_BIN;
  return dir ? join(dir, IS_WIN ? `${name}.exe` : name) : name;
}
export function ageTool(name) {
  const dir = process.env.M1_AGE_BIN;
  return dir ? join(dir, IS_WIN ? `${name}.exe` : name) : name;
}

/** libpq environment from a postgresql:// URL, so the password never appears on a command line. */
export function pgEnv(url) {
  const u = new URL(url);
  return {
    ...process.env,
    PGHOST: u.hostname, PGPORT: u.port || "5432", PGUSER: decodeURIComponent(u.username), PGPASSWORD: decodeURIComponent(u.password),
    PGDATABASE: decodeURIComponent(u.pathname.replace(/^\//, "")) || "postgres", PGSSLMODE: process.env.PGSSLMODE || "require", PGCONNECT_TIMEOUT: "30",
  };
}

export function run(cmd, args, { env, input } = {}) {
  const r = spawnSync(cmd, args, { env, input, encoding: "utf8", maxBuffer: 1 << 28 });
  if (r.error) throw new Error(`${cmd} could not run: ${r.error.message}`);
  if (r.status !== 0) throw new Error(`${cmd} failed (${r.status}): ${(r.stderr || "").trim().split("\n").slice(-3).join(" | ")}`);
  return r.stdout;
}

export function sql(env, text) {
  return run(tool("psql"), ["-X", "-q", "-At", "-F", "|", "-v", "ON_ERROR_STOP=1", "-c", text], { env }).trim();
}

/** Per table: row count and a hash of every row's text; plus the number of functions per schema. Identical data gives an identical manifest. */
export function manifest(env) {
  const list = sql(env, `select n.nspname || '.' || c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where c.relkind in ('r','p') and n.nspname in (${SCHEMAS.map((s) => `'${s}'`).join(",")}) order by 1`)
    .split("\n").filter((x) => x && !VOLATILE.has(x));
  const tables = {};
  if (list.length) {
    const q = list.map((t) => { const [s, n] = t.split("."); return `select '${t}', count(*), coalesce(sum(hashtextextended(x::text, 0)), 0) from "${s}"."${n}" x`; }).join(" union all ");
    for (const line of sql(env, q).split("\n")) { const [t, c, h] = line.split("|"); tables[t] = { rows: Number(c), hash: h }; }
  }
  const functions = Object.fromEntries(sql(env, `select n.nspname, count(*) from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname in ('private','admin','public') group by 1 order by 1`).split("\n").filter(Boolean).map((l) => l.split("|")).map(([s, c]) => [s, Number(c)]));
  return { tables, functions };
}

export const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
