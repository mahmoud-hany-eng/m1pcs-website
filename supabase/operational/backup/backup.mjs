#!/usr/bin/env node
// Encrypted logical backup of the operational database (PLAT-0012).
//   node supabase/operational/backup/backup.mjs [--env <file>]
// Needs: M1_BACKUP_DATABASE_URL (session-pooler URL of a role that can read everything), M1_AGE_RECIPIENT (public key, age1...), M1_BACKUP_DIR.
// Optional: M1_BACKUP_COPY_DIR (a second, separate place: another disk, a synced private folder), M1_BACKUP_KEEP (default 14), M1_PG_BIN, M1_AGE_BIN.
// Writes <name>.dump.age (encrypted; the plain dump never stays on disk) and <name>.manifest.json (table row counts and hashes, grants, row-level-security and role
// facts; no business data). The dump keeps the grants (no --no-privileges); roles themselves are recreated by the restore from the manifest.
import { copyFileSync, existsSync, mkdirSync, readdirSync, rmSync, writeFileSync, appendFileSync, statSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { SCHEMAS, ageTool, assertCanReadEverything, loadEnvFile, manifest, need, pgEnv, run, same, security, tool } from "./lib.mjs";

const envArg = process.argv.indexOf("--env");
if (envArg > 0) loadEnvFile(process.argv[envArg + 1]);

const dir = need("M1_BACKUP_DIR");
const copyDir = process.env.M1_BACKUP_COPY_DIR || "";
const keep = Math.max(1, Number(process.env.M1_BACKUP_KEEP || 14));
mkdirSync(dir, { recursive: true });
const log = (m) => { const line = `${new Date().toISOString()} ${m}`; console.log(line); appendFileSync(join(dir, "backup.log"), line + "\n"); };

function prune(folder) {
  const files = readdirSync(folder).filter((f) => /^m1-ops-.*\.dump\.age$/.test(f)).sort();
  for (const f of files.slice(0, Math.max(0, files.length - keep))) {
    rmSync(join(folder, f), { force: true });
    rmSync(join(folder, f.replace(/\.dump\.age$/, ".manifest.json")), { force: true });
  }
}

try {
  const env = pgEnv(need("M1_BACKUP_DATABASE_URL"));
  assertCanReadEverything(env);
  const recipient = need("M1_AGE_RECIPIENT");
  if (!/^age1[a-z0-9]+$/.test(recipient)) throw new Error("M1_AGE_RECIPIENT must be an age public key (age1...)");
  const name = `m1-ops-${new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z")}`;
  const plain = join(dir, `${name}.dump.partial`);
  const enc = join(dir, `${name}.dump.age`);
  let before, after;
  // the manifest is taken before and after the dump; if the data moved in between, try again (up to 3 times)
  for (let attempt = 1; attempt <= 3; attempt++) {
    before = { ...manifest(env), security: security(env) };
    run(tool("pg_dump"), ["--format=custom", "--compress=6", "--no-owner", ...SCHEMAS.flatMap((s) => ["--schema", s]), "--file", plain], { env });
    after = { ...manifest(env), security: security(env) };
    if (same(before, after)) break;
    rmSync(plain, { force: true });
    if (attempt === 3) throw new Error("the data kept changing while the backup ran; try again");
  }
  try { run(ageTool("age"), ["--recipient", recipient, "--output", enc, plain]); } finally { rmSync(plain, { force: true }); }
  const size = statSync(enc).size;
  const sha = createHash("sha256").update(readFileSync(enc)).digest("hex");
  const meta = { created_at: new Date().toISOString(), file: `${name}.dump.age`, bytes: size, sha256: sha, ...before };
  writeFileSync(join(dir, `${name}.manifest.json`), JSON.stringify(meta, null, 2));
  prune(dir);
  if (copyDir) {
    mkdirSync(copyDir, { recursive: true });
    copyFileSync(enc, join(copyDir, `${name}.dump.age`));
    copyFileSync(join(dir, `${name}.manifest.json`), join(copyDir, `${name}.manifest.json`));
    if (!existsSync(join(copyDir, `${name}.dump.age`))) throw new Error("the second copy was not written");
    prune(copyDir);
  }
  log(`OK ${name} ${size} bytes, ${Object.keys(before.tables).length} tables${copyDir ? ", second copy written" : ", NO second copy configured"}`);
} catch (e) {
  log(`FAILED ${e.message}`);
  process.exit(1);
}
