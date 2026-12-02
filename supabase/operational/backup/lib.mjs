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

/** What the data alone does not carry: every grant, the row-level-security switches and policies, and the roles they name (attributes, no passwords). */
export function security(env) {
  const sch = SCHEMAS.map((x) => `'${x}'`).join(",");
  const grantee = "case when a.grantee = 0 then 'public' else a.grantee::regrole::text end";
  const acl = sql(env, `select coalesce(md5(string_agg(x, E'\\n' order by x)), '-'), count(*) from (
      select 'rel:' || n.nspname || '.' || c.relname || ':' || ${grantee} || ':' || a.privilege_type as x from pg_class c join pg_namespace n on n.oid = c.relnamespace,
        lateral aclexplode(coalesce(c.relacl, acldefault((case when c.relkind = 'S' then 's' else 'r' end)::"char", c.relowner))) a
        where n.nspname in (${sch}) and c.relkind in ('r','p','v','m','S') and a.grantee <> c.relowner
      union all select 'fn:' || n.nspname || '.' || p.proname || '(' || pg_get_function_identity_arguments(p.oid) || '):' || ${grantee} || ':' || a.privilege_type
        from pg_proc p join pg_namespace n on n.oid = p.pronamespace, lateral aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
        where n.nspname in (${sch}) and a.grantee <> p.proowner
      union all select 'ns:' || n.nspname || ':' || ${grantee} || ':' || a.privilege_type from pg_namespace n, lateral aclexplode(coalesce(n.nspacl, acldefault('n', n.nspowner))) a
        where n.nspname in (${sch}) and a.grantee <> n.nspowner) t`).split("|");
  const rls = sql(env, `select coalesce(md5(string_agg(x, E'\\n' order by x)), '-'), count(*) from (
      select 'rls:' || n.nspname || '.' || c.relname || ':' || c.relrowsecurity || ':' || c.relforcerowsecurity as x from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where n.nspname in (${sch}) and c.relkind in ('r','p') and c.relrowsecurity
      union all select 'pol:' || schemaname || '.' || tablename || ':' || policyname || ':' || array_to_string(roles, ',') || ':' || cmd || ':' || coalesce(qual, '') || ':' || coalesce(with_check, '')
        from pg_policies where schemaname in (${sch})) t`).split("|");
  // every role the grants and policies name, plus the application's own logins
  const names = sql(env, `select distinct r from (
      select ${grantee} as r from pg_class c join pg_namespace n on n.oid = c.relnamespace, lateral aclexplode(coalesce(c.relacl, acldefault('r', c.relowner))) a where n.nspname in (${sch}) and a.grantee <> c.relowner
      union select ${grantee} from pg_proc p join pg_namespace n on n.oid = p.pronamespace, lateral aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a where n.nspname in (${sch}) and a.grantee <> p.proowner
      union select unnest(roles)::text from pg_policies where schemaname in (${sch})
      union select rolname::text from pg_roles where rolname like 'm1\\_%') t where r not in ('public', 'postgres') and r !~ '^pg_' order by 1`).split("\n").filter(Boolean);
  const roles = names.map((n) => { const [login, byp] = sql(env, `select rolcanlogin, rolbypassrls from pg_roles where rolname = '${n.replace(/'/g, "''")}'`).split("|"); return { name: n, login: login === "t", bypassrls: byp === "t" }; });
  return { grants: { hash: acl[0], count: Number(acl[1]) }, rls: { hash: rls[0], count: Number(rls[1]) }, roles };
}

/** The backup role must see every row: pg_dump runs with row security off and fails (or, worse, a manifest would miss rows) if the role cannot bypass it. */
export function assertCanReadEverything(env) {
  const r = sql(env, "select rolbypassrls or rolsuper, pg_has_role(current_user, 'pg_read_all_data', 'member') or rolsuper from pg_roles where rolname = current_user").split("|");
  if (r[0] !== "t") throw new Error("the backup login cannot bypass row-level security (it needs the BYPASSRLS attribute); a backup would miss rows. Re-run the role SQL of the setup.");
  if (r[1] !== "t") throw new Error("the backup login is not a member of pg_read_all_data");
}

export const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
