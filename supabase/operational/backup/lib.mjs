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

/** libpq environment from a postgresql:// URL, so the password never appears on a command line. With M1_DB_CA_CERT (the CA certificate downloaded from the
 *  Supabase dashboard) the server's certificate is verified (verify-full unless PGSSLMODE says otherwise); without it the connection is encrypted but not verified. */
export function pgEnv(url) {
  const u = new URL(url);
  const ca = process.env.M1_DB_CA_CERT;
  if (ca && !existsSync(ca)) throw new Error(`M1_DB_CA_CERT points to a file that does not exist: ${ca}`);
  return {
    ...process.env,
    PGHOST: u.hostname, PGPORT: u.port || "5432", PGUSER: decodeURIComponent(u.username), PGPASSWORD: decodeURIComponent(u.password),
    PGDATABASE: decodeURIComponent(u.pathname.replace(/^\//, "")) || "postgres", PGSSLMODE: process.env.PGSSLMODE || (ca ? "verify-full" : "require"),
    ...(ca ? { PGSSLROOTCERT: ca } : {}), PGCONNECT_TIMEOUT: "30",
  };
}

/** Windows tools write CRLF; every line is split and compared as "\n" text, so the output is normalised here, once. */
const unix = (t) => (t ?? "").replace(/\r\n?/g, "\n");
export function run(cmd, args, { env, input } = {}) {
  const r = spawnSync(cmd, args, { env, input, encoding: "utf8", maxBuffer: 1 << 28, windowsHide: true });
  if (r.error) throw new Error(`${cmd} could not run: ${r.error.message}`);
  if (r.status !== 0) throw new Error(`${cmd} failed (${r.status}): ${unix(r.stderr).trim().split("\n").slice(-3).join(" | ")}`);
  return unix(r.stdout);
}

/** One SQL text through psql's standard input (no command-line length limit, no quoting rules of any shell). */
export function sql(env, text) {
  return run(tool("psql"), ["-X", "-q", "-At", "-F", "|", "-v", "ON_ERROR_STOP=1", "-f", "-"], { env, input: text }).trim();
}
export const rows = (text) => text.split("\n").filter((l) => l.length > 0);

/** Per table: row count and a hash of every row's text; plus the number of functions per schema. Identical data gives an identical manifest. */
export function manifest(env) {
  const list = sql(env, `select n.nspname || '.' || c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where c.relkind in ('r','p') and n.nspname in (${SCHEMAS.map((s) => `'${s}'`).join(",")}) order by 1`)
    .split("\n").filter((x) => x && !VOLATILE.has(x));
  const tables = {};
  // in batches: one statement per 20 tables keeps every query small
  for (let i = 0; i < list.length; i += 20) {
    const q = list.slice(i, i + 20).map((t) => { const [s, n] = t.split("."); return `select '${t}', count(*), coalesce(sum(hashtextextended(x::text, 0)), 0) from "${s}"."${n}" x`; }).join(" union all ");
    for (const line of rows(sql(env, q))) { const [t, c, h] = line.split("|"); tables[t] = { rows: Number(c), hash: h }; }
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
      union select c.relowner::regrole::text from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname in (${sch})
      union select p.proowner::regrole::text from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname in (${sch})
      union select n.nspowner::regrole::text from pg_namespace n where n.nspname in (${sch})
      union select d.defaclrole::regrole::text from pg_default_acl d
      union select r.rolname::text from pg_auth_members am join pg_roles r on r.oid = am.roleid
      union select r.rolname::text from pg_auth_members am join pg_roles r on r.oid = am.member
      union select rolname::text from pg_roles where rolname like 'm1\\_%') t where r not in ('public', 'postgres') and r !~ '^pg_' order by 1`).split("\n").filter(Boolean);
  const roles = names.map((n) => { const [login, byp] = sql(env, `select rolcanlogin, rolbypassrls from pg_roles where rolname = '${n.replace(/'/g, "''")}'`).split("|"); return { name: n, login: login === "t", bypassrls: byp === "t" }; });
  // who OWNS what: an owner's own privileges are not in the grants above, so a restore that changes an owner changes what the grants mean
  const own = sql(env, `select coalesce(md5(string_agg(x, E'\\n' order by x)), '-'), count(*) from (
      select 'rel:' || n.nspname || '.' || c.relname || ':' || c.relowner::regrole::text as x from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where n.nspname in (${sch}) and c.relkind in ('r','p','v','m','S')
      union all select 'fn:' || n.nspname || '.' || p.proname || '(' || pg_get_function_identity_arguments(p.oid) || '):' || p.proowner::regrole::text
        from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname in (${sch})
      union all select 'ns:' || n.nspname || ':' || n.nspowner::regrole::text from pg_namespace n where n.nspname in (${sch})
      union all select 'ty:' || n.nspname || '.' || t.typname || ':' || t.typowner::regrole::text from pg_type t join pg_namespace n on n.oid = t.typnamespace
        where n.nspname in (${sch}) and t.typtype in ('e', 'd')) t`).split("|");
  // default privileges (what a NEW object of a role receives) and role memberships: both live outside the objects, so only the manifest can say what they were
  const defs = sql(env, `select coalesce(md5(string_agg(x, E'\\n' order by x)), '-'), count(*) from (
      select 'def:' || d.defaclrole::regrole::text || ':' || coalesce(n.nspname, '*') || ':' || d.defaclobjtype::text || ':' || ${grantee} || ':' || a.privilege_type as x
        from pg_default_acl d left join pg_namespace n on n.oid = d.defaclnamespace, lateral aclexplode(d.defaclacl) a
        where d.defaclnamespace = 0 or n.nspname in (${sch})) t`).split("|");
  const memberRows = rows(sql(env, `select r.rolname || '>' || m.rolname || '>' || am.admin_option from pg_auth_members am join pg_roles r on r.oid = am.roleid join pg_roles m on m.oid = am.member
      where not (r.rolname ~ '^pg_' and m.rolname ~ '^pg_') order by 1`));
  // the default privileges themselves, one line each, so a restore can put back the global ones (pg_dump with --schema does not carry those)
  const defaultAcls = rows(sql(env, `select d.defaclrole::regrole::text || '|' || coalesce(n.nspname, '*') || '|' || d.defaclobjtype::text || '|' || ${grantee} || '|' || a.privilege_type || '|' || a.is_grantable::text
      from pg_default_acl d left join pg_namespace n on n.oid = d.defaclnamespace, lateral aclexplode(d.defaclacl) a where d.defaclnamespace = 0 or n.nspname in (${sch}) order by 1`));
  return {
    grants: { hash: acl[0], count: Number(acl[1]) }, rls: { hash: rls[0], count: Number(rls[1]) }, roles,
    owners: { hash: own[0], count: Number(own[1]) }, defaults: { hash: defs[0], count: Number(defs[1]) }, defaultAcls, members: memberRows,
  };
}

/** Every role a dump names (owners, grantees, default-privilege roles), read from the SQL that pg_restore would run: so a restore can create them first. */
export function rolesInDump(text) {
  const out = new Set();
  const ident = "(\"(?:[^\"]|\"\")+\"|[A-Za-z_][A-Za-z0-9_$]*)";
  const add = (raw) => { const n = raw.startsWith('"') ? raw.slice(1, -1).replace(/""/g, '"') : raw; if (n && n.toLowerCase() !== "public" && !/^pg_/.test(n)) out.add(n); };
  for (const m of text.matchAll(new RegExp(`OWNER TO ${ident};`, "g"))) add(m[1]);
  for (const m of text.matchAll(new RegExp(`ALTER DEFAULT PRIVILEGES FOR ROLE ${ident}`, "g"))) add(m[1]);
  for (const m of text.matchAll(new RegExp(`GRANTED BY ${ident}`, "g"))) add(m[1]);
  for (const m of text.matchAll(/^(?:GRANT|REVOKE|ALTER DEFAULT PRIVILEGES)\b.*?\b(?:TO|FROM) (.+?)(?: WITH GRANT OPTION)?(?: GRANTED BY .+)?;$/gm)) {
    for (const part of m[1].matchAll(new RegExp(ident, "g"))) add(part[1]);
  }
  return [...out];
}

/** The backup role must see every row: pg_dump runs with row security off and fails (or, worse, a manifest would miss rows) if the role cannot bypass it. */
export function assertCanReadEverything(env) {
  const r = sql(env, "select rolbypassrls or rolsuper, pg_has_role(current_user, 'pg_read_all_data', 'member') or rolsuper from pg_roles where rolname = current_user").split("|");
  if (r[0] !== "t") throw new Error("the backup login cannot bypass row-level security (it needs the BYPASSRLS attribute); a backup would miss rows. Re-run the role SQL of the setup.");
  if (r[1] !== "t") throw new Error("the backup login is not a member of pg_read_all_data");
}

export const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

const DEFAULT_ACL_TARGET = { r: "TABLES", S: "SEQUENCES", f: "FUNCTIONS", T: "TYPES", n: "SCHEMAS", L: "LARGE OBJECTS" };
/** The statements that put back the GLOBAL default privileges (no schema) from the manifest lines; the ones inside a schema come back with the dump. */
export function defaultAclStatements(lines) {
  const groups = new Map();
  for (const line of lines) {
    const [role, schema, kind, grantee, privilege, grantable] = line.split("|");
    if (schema !== "*") continue;
    const target = DEFAULT_ACL_TARGET[kind];
    if (!target) throw new Error(`an unknown kind of default privilege: ${kind}`);
    const key = `${role}|${target}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push({ grantee: grantee === "public" ? "PUBLIC" : grantee, privilege, grantable: grantable === "true" });
  }
  const out = [];
  for (const [key, list] of groups) {
    const [role, target] = key.split("|");
    out.push(`alter default privileges for role ${role} revoke all on ${target} from ${role}, public`);
    for (const g of list) out.push(`alter default privileges for role ${role} grant ${g.privilege} on ${target} to ${g.grantee}${g.grantable ? " with grant option" : ""}`);
  }
  return out;
}
