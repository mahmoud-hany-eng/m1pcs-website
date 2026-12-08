#!/usr/bin/env node
// One command for the independent, encrypted backup of the DEV database, run on the owner's own computer (Windows, macOS or Linux). It only prepares the secrets
// and calls the reviewed scripts of this folder: backup.mjs (encrypted dump + manifest) and verify-restore.mjs (restore into a throwaway LOCAL database and compare).
//   node supabase/operational/backup/dev-backup.mjs [--dir <folder>] [--no-verify] [--check]
// The database password is typed at a hidden prompt, lives only in this process's memory, and is never written to a file, printed or put on a command line.
// It refuses anything that is not the DEV project. --check only tests that the tools are installed.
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
const bin = (name) => { const dir = name.startsWith("age") ? process.env.M1_AGE_BIN : process.env.M1_PG_BIN; return dir ? join(dir, exe(name)) : name; };

function version(cmd, args = ["--version"]) {
  const r = spawnSync(cmd, args, { encoding: "utf8" });
  return r.error || r.status !== 0 ? null : `${r.stdout}${r.stderr}`.trim().split("\n")[0];
}
function preflight() {
  const problems = [];
  for (const [name, hint] of [["pg_dump", "PostgreSQL 17 client tools (https://www.postgresql.org/download/windows/ : tick 'Command Line Tools')"], ["psql", "PostgreSQL 17 client tools"], ["pg_restore", "PostgreSQL 17 client tools"], ["age", "age (winget install FiloSottile.age)"], ["age-keygen", "age (winget install FiloSottile.age)"]]) {
    const v = version(bin(name));
    if (!v) problems.push(`${name} not found: install ${hint}, or set M1_PG_BIN / M1_AGE_BIN to the folder that holds it`);
    else out(`  ${name}: ${v}`);
  }
  const dump = version(bin("pg_dump"));
  const major = dump && /(\d+)\.\d+/.exec(dump)?.[1];
  if (major && Number(major) < 17) problems.push(`pg_dump is version ${major}; the DEV database is PostgreSQL 17, so install the 17 client tools`);
  return problems;
}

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

out("M1 DEV independent backup\n\nChecking the tools:");
const problems = preflight();
if (problems.length) die(`\n- ${problems.join("\n- ")}`);
if (flag("--check")) { out("\nAll tools are present."); process.exit(0); }

mkdirSync(keyDir, { recursive: true });
mkdirSync(dumpDir, { recursive: true });

// 1. the encryption key: the public half encrypts; the private half is the only way to open a backup
const identity = join(keyDir, "m1-dev-backup-key.txt");
if (!existsSync(identity)) {
  const g = spawnSync(bin("age-keygen"), ["-o", identity], { encoding: "utf8" });
  if (g.status !== 0) die(`age-keygen failed: ${(g.stderr || "").trim()}`);
  out(`\nA new encryption key was created: ${identity}\nCOPY THAT FILE INTO YOUR PASSWORD MANAGER NOW and keep a second copy away from this computer. Without it no backup can be opened.`);
}
const recipient = /public key:\s*(age1[a-z0-9]+)/.exec(readFileSync(identity, "utf8"))?.[1];
if (!recipient) die("the key file does not contain a public key line");

// 2. the connection: the Session pooler host from the dashboard (Connect > Session pooler); the user name is built here, the password never leaves memory
const host = (process.env.M1_DEV_POOLER_HOST || (await ask("DEV session pooler host (Supabase dashboard > Connect > Session pooler), e.g. aws-0-xx-xxxx-1.pooler.supabase.com: "))).trim();
if (!/^[a-z0-9.-]+\.pooler\.supabase\.com$/i.test(host)) die("that does not look like a Supabase pooler host");
const password = process.env.M1_BACKUP_PASSWORD || (await ask("Password of the m1_backup login (hidden): ", { hidden: true }));
if (!password) die("no password entered");
const url = connectionUrl(`m1_backup.${DEV_REF}`, password, host, 5432);
if (url.includes(OPS_REF) || !url.includes(DEV_REF)) die("this connection is not the DEV project");

const env = { ...process.env, M1_BACKUP_DATABASE_URL: url, M1_AGE_RECIPIENT: recipient, M1_BACKUP_DIR: dumpDir, M1_BACKUP_KEEP: process.env.M1_BACKUP_KEEP || "30" };
delete env.M1_BACKUP_PASSWORD;

out("\nTaking the encrypted backup (about a minute)...");
const b = spawnSync(process.execPath, [join(HERE, "backup.mjs")], { env, stdio: ["ignore", "inherit", "inherit"] });
if (b.status !== 0) die("the backup did not finish; read the message above (a wrong password, host or a missing role are the usual causes)");

const newest = readdirSync(dumpDir).filter((f) => /\.dump\.age$/.test(f)).sort().pop();
const file = join(dumpDir, newest);
out(`\nBackup file: ${file} (${Math.round(statSync(file).size / 1024)} KB, encrypted)`);

// 3. proof that it restores: into a throwaway database of a LOCAL PostgreSQL server, never the hosted one
if (flag("--no-verify")) {
  out("Restore check skipped (--no-verify). A backup that was never restored is not proven.");
} else {
  let admin = process.env.M1_VERIFY_ADMIN_URL;
  if (!admin) {
    out("\nRestore check: needs a PostgreSQL server on THIS computer (the one the PostgreSQL installer set up, or Docker: Docker with the postgres:17 image, port 5432, and a password of your choice).");
    const lp = process.env.M1_LOCAL_POSTGRES_PASSWORD || (await ask("Password of the local postgres user (hidden; empty to skip): ", { hidden: true }));
    if (lp) admin = connectionUrl("postgres", lp, "127.0.0.1", 5432);
  }
  if (!admin) out("Restore check skipped: no local server given.");
  else {
    const v = spawnSync(process.execPath, [join(HERE, "verify-restore.mjs"), "--file", file, "--identity", identity], { env: { ...env, M1_VERIFY_ADMIN_URL: admin }, stdio: ["ignore", "inherit", "inherit"] });
    if (v.status !== 0) die("the restore check FAILED: this backup is not proven. Do not rely on it.");
  }
}
writeFileSync(join(base, "LAST_RUN.txt"), `${new Date().toISOString()} ${newest}\n`);
out(`\nDone. Keep the key file (${identity}) and the dumps folder (${dumpDir}) OUT of Git, chat and any shared folder.`);
