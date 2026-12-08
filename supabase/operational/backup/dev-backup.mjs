#!/usr/bin/env node
// One command for the independent, encrypted backup of the DEV database, and for proving it restores. Run on the owner's own computer (Windows, macOS, Linux).
// It only prepares secrets and tools and calls the reviewed scripts of this folder: backup.mjs (encrypted dump + manifest) and verify-restore.mjs (restore into a
// throwaway LOCAL database, compare everything).
//
//   node supabase/operational/backup/dev-backup.mjs                      take a new backup, then prove it restores
//   node supabase/operational/backup/dev-backup.mjs --verify-only        prove the NEWEST EXISTING backup restores (no hosted database is contacted)
//   node supabase/operational/backup/dev-backup.mjs --verify-only --file <x.dump.age>
// Options: --dir <folder> (default ~/m1-dev-backups), --ca <CA certificate file>, --identity <age key file>, --no-verify, --check (only test the tools).
//
// The database password is typed at a hidden prompt, lives only in this process's memory, and is never written to a file, printed or put on a command line.
// It refuses anything that is not the DEV project. Verification only ever touches a PostgreSQL server on THIS computer.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const DEV_REF = "tqdkxqjiadwashhwuglx";
const OPS_REF = "vhtfuhicounxgvfqylop";
const IS_WIN = process.platform === "win32";
const arg = (n) => { const i = process.argv.indexOf(n); return i > 0 ? process.argv[i + 1] : undefined; };
const flag = (n) => process.argv.includes(n);
const exe = (n) => (IS_WIN ? `${n}.exe` : n);
const out = (m) => console.log(m);
const die = (m) => { console.error(`\nSTOPPED: ${m}`); process.exit(1); };

/** A connection URL assembled from its parts (the password is escaped by the URL class and never appears in a literal). */
function connectionUrl(user, secret, hostname, port) {
  const u = new URL("postgresql://placeholder");
  u.username = user;
  u.password = secret;
  u.hostname = hostname;
  u.port = String(port);
  u.pathname = "/postgres";
  return u.toString();
}

const base = resolve(arg("--dir") || join(homedir(), "m1-dev-backups"));
const keyDir = join(base, "key");
const dumpDir = join(base, "dumps");

// ---- tools -------------------------------------------------------------------------------------------------------------------------------------------------
/** On Windows a freshly installed tool is not on the PATH of a terminal that was already open: look in the places the installers use. */
function discover() {
  if (!IS_WIN) return;
  const pf = process.env.ProgramFiles || "C:\\Program Files";
  const local = process.env.LOCALAPPDATA || join(homedir(), "AppData", "Local");
  const sub = (dir) => { try { return readdirSync(dir); } catch { return []; } };
  if (!process.env.M1_PG_BIN) {
    const versions = sub(join(pf, "PostgreSQL")).filter((v) => /^\d+$/.test(v)).sort((a, b) => Number(b) - Number(a));
    for (const v of versions) { const d = join(pf, "PostgreSQL", v, "bin"); if (existsSync(join(d, "pg_dump.exe"))) { process.env.M1_PG_BIN = d; break; } }
  }
  if (!process.env.M1_AGE_BIN && spawnSync("age", ["--version"], { windowsHide: true }).status !== 0) {
    const candidates = [join(local, "Microsoft", "WinGet", "Links"), join(pf, "age"), ...sub(join(local, "Microsoft", "WinGet", "Packages")).filter((p) => /^FiloSottile\.age/i.test(p)).flatMap((p) => [join(local, "Microsoft", "WinGet", "Packages", p), join(local, "Microsoft", "WinGet", "Packages", p, "age")])];
    for (const d of candidates) if (existsSync(join(d, "age.exe")) && existsSync(join(d, "age-keygen.exe"))) { process.env.M1_AGE_BIN = d; break; }
  }
}
const bin = (name) => { const dir = name.startsWith("age") ? process.env.M1_AGE_BIN : process.env.M1_PG_BIN; return dir ? join(dir, exe(name)) : name; };
function version(cmd, args = ["--version"]) {
  const r = spawnSync(cmd, args, { encoding: "utf8", windowsHide: true });
  return r.error || r.status !== 0 ? null : `${r.stdout}${r.stderr}`.trim().split(/\r?\n/)[0];
}
function preflight({ needAge = true } = {}) {
  const problems = [];
  const tools = [["pg_dump", "PostgreSQL 17 client tools (https://www.postgresql.org/download/windows/ : tick 'Command Line Tools')"], ["psql", "PostgreSQL 17 client tools"], ["pg_restore", "PostgreSQL 17 client tools"]];
  if (needAge) tools.push(["age", "age (winget install FiloSottile.age)"], ["age-keygen", "age (winget install FiloSottile.age)"]);
  for (const [name, hint] of tools) {
    const v = version(bin(name));
    if (!v) problems.push(`${name} not found: install ${hint}, or set M1_PG_BIN / M1_AGE_BIN to the folder that holds it`);
    else out(`  ${name}: ${v}`);
  }
  const major = /(\d+)\.\d+/.exec(version(bin("pg_dump")) ?? "")?.[1];
  // the DEV database is PostgreSQL 17; the variable exists so that the automated tests can run with the tools of the build machine
  const required = Number(process.env.M1_PG_MAJOR_REQUIRED || 17);
  if (major && Number(major) < required) problems.push(`pg_dump is version ${major}; the DEV database is PostgreSQL ${required}, so install the ${required} client tools`);
  return problems;
}

// ---- prompts -----------------------------------------------------------------------------------------------------------------------------------------------
/** A prompt; with hidden, nothing typed is echoed. Characters that arrive after the Enter (a paste, piped input) are kept for the next question. */
let pending = "";
function ask(question, { hidden = false } = {}) {
  return new Promise((resolveAnswer) => {
    process.stdout.write(question);
    const stdin = process.stdin;
    const wasRaw = stdin.isRaw;
    let value = "";
    let onData = null;
    const finish = () => {
      if (onData) stdin.off("data", onData);
      if (hidden && stdin.isTTY) stdin.setRawMode(Boolean(wasRaw));
      stdin.pause();
      process.stdout.write("\n");
      resolveAnswer(value);
    };
    const feed = (chunk) => {
      for (let i = 0; i < chunk.length; i += 1) {
        const ch = chunk[i];
        if (ch === "\n" || ch === "\r" || ch === "\u0004") { pending = chunk.slice(i + 1).replace(/^\n/, ""); return true; }
        if (ch === "\u0003") { process.stdout.write("\n"); process.exit(130); }
        if (ch === "\u007f" || ch === "\b") value = value.slice(0, -1);
        else value += ch;
      }
      return false;
    };
    const buffered = pending;
    pending = "";
    if (buffered && feed(buffered)) return finish();
    if (hidden && stdin.isTTY) stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding("utf8");
    onData = (chunk) => { if (feed(chunk)) finish(); };
    stdin.on("data", onData);
  });
}

// ---- run -----------------------------------------------------------------------------------------------------------------------------------------------------
discover();
const verifyOnly = flag("--verify-only");
out(`M1 DEV independent backup${verifyOnly ? " (verify only)" : ""}\n\nChecking the tools:`);
const problems = preflight({ needAge: true });
if (problems.length) die(`\n- ${problems.join("\n- ")}`);
if (flag("--check")) { out("\nAll tools are present."); process.exit(0); }

const ca = arg("--ca") || process.env.M1_DB_CA_CERT;
if (ca && !existsSync(ca)) die(`the CA certificate file does not exist: ${ca}`);
mkdirSync(keyDir, { recursive: true });
mkdirSync(dumpDir, { recursive: true });

// 1. the encryption key: the public half encrypts; the private half is the only way to open a backup
const identity = arg("--identity") || join(keyDir, "m1-dev-backup-key.txt");
if (!existsSync(identity)) {
  if (verifyOnly) die(`the key file was not found: ${identity} (give it with --identity <file>)`);
  const g = spawnSync(bin("age-keygen"), ["-o", identity], { encoding: "utf8", windowsHide: true });
  if (g.status !== 0) die(`age-keygen failed: ${(g.stderr || "").trim()}`);
  out(`\nA new encryption key was created: ${identity}\nCOPY THAT FILE INTO YOUR PASSWORD MANAGER NOW and keep a second copy away from this computer. Without it no backup can be opened.`);
}
const recipient = /public key:\s*(age1[a-z0-9]+)/.exec(readFileSync(identity, "utf8"))?.[1];
if (!recipient) die("the key file does not contain a public key line");

const toolEnv = { ...process.env, M1_BACKUP_DIR: dumpDir, M1_BACKUP_KEEP: process.env.M1_BACKUP_KEEP || "30" };
if (ca) toolEnv.M1_DB_CA_CERT = resolve(ca);
let file;

if (!verifyOnly) {
  // 2. the connection: the Session pooler host from the dashboard (Connect > Session pooler); the user name is built here, the password never leaves memory
  const host = (process.env.M1_DEV_POOLER_HOST || (await ask("DEV session pooler host (Supabase dashboard > Connect > Session pooler), e.g. aws-0-xx-xxxx-1.pooler.supabase.com: "))).trim();
  if (!/^[a-z0-9.-]+\.pooler\.supabase\.com$/i.test(host)) die("that does not look like a Supabase pooler host");
  const password = process.env.M1_BACKUP_PASSWORD || (await ask("Password of the m1_backup login (hidden): ", { hidden: true }));
  if (!password) die("no password entered");
  const url = connectionUrl(`m1_backup.${DEV_REF}`, password, host, 5432);
  if (url.includes(OPS_REF) || !url.includes(DEV_REF)) die("this connection is not the DEV project");
  const env = { ...toolEnv, M1_BACKUP_DATABASE_URL: url, M1_AGE_RECIPIENT: recipient };
  delete env.M1_BACKUP_PASSWORD;

  out("\nTaking the encrypted backup (about a minute)...");
  const b = spawnSync(process.execPath, [join(HERE, "backup.mjs")], { env, stdio: ["ignore", "inherit", "inherit"], windowsHide: true });
  if (b.status !== 0) die("the backup did not finish; read the message above (a wrong password, host or a missing role are the usual causes)");
}

const given = arg("--file");
file = given ? resolve(given) : join(dumpDir, readdirSync(dumpDir).filter((f) => /\.dump\.age$/.test(f)).sort().pop() ?? "");
if (!file || !existsSync(file) || !statSync(file).isFile()) die(`no backup file was found in ${dumpDir}`);
out(`\nBackup file: ${file} (${Math.round(statSync(file).size / 1024)} KB, encrypted)`);

// 3. proof that it restores: into a throwaway database of a LOCAL PostgreSQL server, never the hosted one
if (flag("--no-verify")) {
  out("Restore check skipped (--no-verify). A backup that was never restored is not proven.");
  process.exit(0);
}
let admin = process.env.M1_VERIFY_ADMIN_URL;
if (!admin) {
  const port = Number(process.env.M1_LOCAL_POSTGRES_PORT || 5432);
  out(`\nRestore check: needs a PostgreSQL server on THIS computer (port ${port}): the one the PostgreSQL installer set up (Windows: the service "postgresql-x64-17" must be running), or Docker with the postgres:17 image.`);
  const lp = process.env.M1_LOCAL_POSTGRES_PASSWORD || (await ask("Password of the local postgres user (hidden; empty to skip): ", { hidden: true }));
  if (lp) admin = connectionUrl("postgres", lp, "127.0.0.1", port);
}
if (!admin) die("no local server was given, so the backup is NOT proven. Run again with --verify-only when it is ready.");
out("\nRestoring into a throwaway local database (a minute or two; progress is logged next to the backup in verify.log)...");
const v = spawnSync(process.execPath, [join(HERE, "verify-restore.mjs"), "--file", file, "--identity", identity], { env: { ...toolEnv, M1_VERIFY_ADMIN_URL: admin }, stdio: ["ignore", "inherit", "inherit"], windowsHide: true });
if (v.status !== 0) die("the restore check FAILED: this backup is not proven. Do not rely on it. The lines above and verify.log say which stage.");
mkdirSync(base, { recursive: true });
writeFileSync(join(base, "VERIFIED.txt"), `${new Date().toISOString()} ${file}\n`);
out(`\nDone: the backup restores and matches. Keep the key file (${identity}) and the dumps folder (${dumpDir}) OUT of Git, chat and any shared folder.`);
