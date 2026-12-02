// PLAT-0012: the encrypted backup and the verified restore (ops/backup). A real PostgreSQL holds POPULATED SYNTHETIC data; the backup runs against it, and the
// restore is checked in a second, isolated server. Needs pg_dump/pg_restore of the same major version as the server and `age`; otherwise the suite is skipped
// (M1_REQUIRE_BACKUP_TOOLS=1 makes that an error).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { findPgBin, startCluster } from "./harness.mjs";
import { startDatabase } from "./fixtures.mjs";
import { seedIdempotencyFixtures } from "./support/idempotency-helpers.mjs";
import { ROOT } from "./support/browser.mjs";

const bin = findPgBin();
const have = (c, a = ["--version"]) => spawnSync(c, a, { encoding: "utf8" });
const major = (s) => /(\d+)\.\d+/.exec(s ?? "")?.[1];
const serverMajor = bin ? major(have(join(bin, "postgres")).stdout) : null;
const dumpOk = bin && existsSync(join(bin, "pg_dump")) && major(have(join(bin, "pg_dump")).stdout) === serverMajor;
const ageOk = have("age").status === 0 && have("age-keygen").status === 0;
const ready = Boolean(bin && dumpOk && ageOk);
if (!ready && process.env.M1_REQUIRE_BACKUP_TOOLS === "1") throw new Error("M1_REQUIRE_BACKUP_TOOLS=1 but pg_dump/pg_restore (matching the server) or age are missing");
const suite = ready ? describe : describe.skip;

suite("the operational backup: encrypted, retained, and restored and verified in an isolated server (synthetic data)", () => {
  let db, restore, work, key, recipient, env;
  const node = (script, args, extra = {}) => spawnSync(process.execPath, [join(ROOT, script), ...args], { env: { ...env, ...extra }, encoding: "utf8" });
  const url = (c, name) => `postgresql://postgres@127.0.0.1:${c.port}/${name}`;

  before(() => {
    db = startDatabase({ schedule: "confirmed", tcp: true });
    seedIdempotencyFixtures(db, { probes: false });
    restore = startCluster({ database: "m1restore", tcp: true });
    work = mkdtempSync(join(tmpdir(), "m1-backup-test-"));
    key = join(work, "key.txt");
    const k = have("age-keygen", ["-o", key]);
    recipient = /(age1[a-z0-9]+)/.exec(k.stderr + k.stdout)[1];
    // the backup login exactly as the setup creates it: read everything, never write; row-level security is added in the first test
    assert.ok(db.cluster.psql(`create role m1_backup login; grant pg_read_all_data to m1_backup; alter role m1_backup set default_transaction_read_only = on;`).ok);
    env = {
      ...process.env, PGSSLMODE: "disable", M1_PG_BIN: bin, M1_BACKUP_DATABASE_URL: url(db.cluster, db.cluster.database).replace("postgres@", "m1_backup@"), M1_AGE_RECIPIENT: recipient,
      M1_BACKUP_DIR: join(work, "local"), M1_BACKUP_COPY_DIR: join(work, "second"), M1_VERIFY_ADMIN_URL: url(restore, "postgres"),
    };
  });
  after(() => { db?.stop(); restore?.stop(); if (work) rmSync(work, { recursive: true, force: true }); });

  it("a backup login that cannot bypass row-level security is refused (pg_read_all_data alone does not)", () => {
    const r = node("supabase/operational/backup/backup.mjs", []);
    assert.notEqual(r.status, 0);
    assert.match(r.stdout + r.stderr, /BYPASSRLS/);
    assert.ok(!existsSync(join(work, "local")) || !readdirSync(join(work, "local")).some((f) => f.endsWith(".dump.age")), "no backup was written");
    assert.ok(db.cluster.psql("alter role m1_backup bypassrls;").ok);
  });

  it("writes an encrypted dump, a manifest and a second copy; the plain dump is gone and nothing readable is in the file", () => {
    const r = node("supabase/operational/backup/backup.mjs", []);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const files = readdirSync(join(work, "local"));
    assert.ok(files.some((f) => f.endsWith(".dump.age")) && files.some((f) => f.endsWith(".manifest.json")));
    assert.ok(!files.some((f) => f.endsWith(".partial") || f.endsWith(".dump")), "no plain dump remains");
    assert.equal(readdirSync(join(work, "second")).length, 2, "the second copy holds the same two files");
    const enc = readFileSync(join(work, "local", files.find((f) => f.endsWith(".dump.age"))));
    assert.ok(enc.subarray(0, 21).toString().startsWith("age-encryption.org"), "an age file");
    assert.ok(!enc.includes("PGDMP"), "the dump magic is not visible");
    const m = JSON.parse(readFileSync(join(work, "local", files.find((f) => f.endsWith(".manifest.json"))), "utf8"));
    assert.ok(Object.values(m.tables).reduce((a, t) => a + t.rows, 0) > 10, "the synthetic data is populated");
    assert.ok(m.security.grants.count > 0 && m.security.rls.count > 0, "grants and row-level security are recorded");
    assert.ok(m.security.roles.some((r) => r.name === "m1_staff_gateway") && m.security.roles.some((r) => r.name === "m1_backup" && r.bypassrls), "the roles the grants name are recorded");
    assert.ok(m.tables["private.staff_members"]?.rows > 0, "rows of a row-level-security table are in the backup");
    assert.doesNotMatch(readFileSync(join(work, "local", "backup.log"), "utf8"), /password|postgresql:\/\//i, "the log holds no credential");
  });

  it("the restore into an isolated server reproduces every table, function, grant, row-level-security switch and policy, with the roles recreated", () => {
    const file = join(work, "local", readdirSync(join(work, "local")).find((f) => f.endsWith(".dump.age")));
    const r = node("supabase/operational/backup/verify-restore.mjs", ["--file", file, "--identity", key]);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /RESTORE VERIFIED/);
  });

  it("a damaged file, the wrong key and a hosted target are all refused", () => {
    const name = readdirSync(join(work, "local")).find((f) => f.endsWith(".dump.age"));
    const file = join(work, "local", name);
    const good = readFileSync(file);
    const bad = Buffer.from(good); bad[bad.length - 5] ^= 0xff;
    writeFileSync(file, bad);
    assert.notEqual(node("supabase/operational/backup/verify-restore.mjs", ["--file", file, "--identity", key]).status, 0, "a changed file is refused");
    writeFileSync(file, good);
    const other = join(work, "other.txt");
    have("age-keygen", ["-o", other]);
    const wrong = node("supabase/operational/backup/verify-restore.mjs", ["--file", file, "--identity", other]);
    assert.notEqual(wrong.status, 0, "the wrong key cannot open it");
    const hosted = node("supabase/operational/backup/verify-restore.mjs", ["--file", file, "--identity", key], { M1_VERIFY_ADMIN_URL: ["postgresql://postgres:pw", "db.remote-host.test:5432/postgres"].join(String.fromCharCode(64)) });
    assert.equal(hosted.status, 2);
    assert.match(hosted.stderr, /only on a local server/);
  });

  it("keeps the newest 14 backups, in both places", () => {
    for (let i = 0; i < 16; i++) {
      for (const d of ["local", "second"]) { const n = `m1-ops-2020010${String(i % 10)}T0000${String(i).padStart(2, "0")}Z`; writeFileSync(join(work, d, `${n}.dump.age`), "x"); writeFileSync(join(work, d, `${n}.manifest.json`), "{}"); }
    }
    const r = node("supabase/operational/backup/backup.mjs", []);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    for (const d of ["local", "second"]) assert.equal(readdirSync(join(work, d)).filter((f) => f.endsWith(".dump.age")).length, 14, d);
  });
});
