// PLAT-0029: customer numbering (failed and simultaneous creations) and the NOT-YET-APPLIED correction script, on a disposable database with synthetic records.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { findPgBin } from "./harness.mjs";
import { AS, startDatabase } from "./fixtures.mjs";
import { ROOT } from "./support/browser.mjs";

const haveServer = Boolean(findPgBin());
if (!haveServer && process.env.M1_REQUIRE_PG === "1") throw new Error("M1_REQUIRE_PG=1 but no PostgreSQL server programs were found (set PG_BIN)");
const suite = haveServer ? describe : describe.skip;
// one old-format customer per row: the number after C-2612-000, the first purchase day, the orders
const ROWS = `60 2024-11-11 H-2411-00001;59 2025-02-10 H-2502-00002;51 2025-03-25 H-2503-00003,H-2606-00011,H-2607-00013;58 2025-12-07 H-2512-00004;57 2025-12-20 H-2512-00005;55 2026-02-17 H-2602-00006;56 2026-02-24 H-2602-00007;54 2026-02-25 H-2602-00008,H-2603-00009;53 2026-06-09 H-2606-00010;50 2026-07-06 H-2607-00012;45 2026-07-09 261001,261004,H-2607-00014,H-2609-00018;52 2026-07-25 H-2607-00015;48 2026-08-20 H-2608-00016;49 2026-08-27 H-2608-00017;47 2026-09-06 H-2609-00019;44 2026-10-10 261003;46 2026-10-27 261002;42 2026-11-04 261005;41 2026-11-26 261006,261009;43 2026-11-28 261007`.split(";").map((x) => x.split(" "));
const SCRIPT = readFileSync(join(ROOT, "supabase/release/plat0029_customer_numbers.sql"), "utf8");

suite("customer numbering and the prepared correction (PLAT-0029)", () => {
  let db;
  const q = (sql) => {
    const r = db.cluster.psql(`\\pset tuples_only on\n\\pset format unaligned\n${sql}`);
    assert.ok(r.ok, r.err);
    return r.out.trim().split("\n").filter((l) => l && !/^(BEGIN|COMMIT|ROLLBACK|SET|DO)$/.test(l)).pop() ?? "";
  };
  const counter = () => q("select coalesce((select last_value::text from private.reference_counters where kind = 'C' and scope = to_char(now() at time zone 'Asia/Qatar', 'YY')), '0');");
  const NEW = "insert into public.customers (full_name, source) values ('Synthetic new', 'whatsapp') returning customer_code;";
  const session = (sql) =>
    new Promise((resolve) => {
      const { bin, dir, port, database } = db.cluster;
      const child = spawn(join(bin, "psql"), ["-X", "-q", "-v", "ON_ERROR_STOP=1", "-h", dir, "-p", String(port), "-U", "postgres", "-t", "-A", "-d", database, "-f", "-"]);
      let out = "";
      child.stdout.on("data", (d) => (out += d));
      child.on("close", (code) => resolve({ ok: code === 0, out }));
      child.stdin.end(sql);
    });

  before(() => {
    db = startDatabase({ schedule: "confirmed" });
  });
  after(() => db?.stop());

  it("a rolled-back creation leaves the number available; two creations at the same moment get two consecutive numbers", async () => {
    const start = Number(counter());
    q(`begin; select private.set_write_ctx(true); ${NEW} rollback;`);
    assert.equal(Number(counter()), start);
    const create = `begin; select private.set_write_ctx(true); ${NEW} select pg_sleep(1); commit;`;
    const [a, b] = await Promise.all([session(create), session(create)]);
    assert.ok(a.ok && b.ok);
    const codes = [a, b].map((r) => r.out.match(/C\d{7,}/)[0]).sort();
    assert.equal(Number(codes[1].slice(3)) - Number(codes[0].slice(3)), 1);
    assert.equal(Number(counter()), start + 2);
  });

  it("the correction refuses stale data, renumbers only the customer codes, keeps the old ones, and is a no-op the second time", () => {
    // the synthetic copy of the reported shape (the report's counter is 13)
    let seed = "begin; set local session_replication_role = replica;\n";
    let i = 0;
    for (const [n, day, orders] of ROWS) {
      const id = `00000000-0000-4000-8000-0000000029${n}`;
      seed += `insert into public.customers (id, full_name, source, customer_code, created_at) values ('${id}', 'Synthetic ${n}', 'whatsapp', 'C-2612-000${n}', '${day} 09:00+03');\n`;
      for (const ref of orders.split(",")) {
        i += 1;
        seed += `insert into public.orders (id, order_ref, customer_id, status, total_minor, deposit_required_minor, amount_paid_minor, placed_via, origin, workflow_version, completed_at) values (gen_random_uuid(), '${ref}', '${id}', 'delivered', ${1000 + i}00, 0, ${1000 + i}00, 'whatsapp', 'historical_import', 2, '${day} 12:00+03');\n`;
      }
    }
    seed += "insert into private.reference_counters as k values ('C', '26', 13) on conflict (kind, scope) do update set last_value = greatest(k.last_value, 13); commit;";
    q(seed);
    assert.equal(counter(), "13", "the fixture assumes the year 2026");
    const everythingElse = () => q("select md5(string_agg(x, '|' order by x)) from (select to_jsonb(o)::text x from public.orders o union all select (to_jsonb(c) - 'customer_code' - 'legacy_code' - 'updated_at')::text from public.customers c) t;");
    const before_ = everythingElse();

    const stale = db.cluster.psql(`begin; update private.reference_counters set last_value = 14 where kind = 'C' and scope = '26';\n${SCRIPT}\nrollback;`);
    assert.equal(stale.ok, false);
    assert.match(stale.err, /rebuild the mapping/);

    const proposed = JSON.parse(q(`begin; ${AS.olivia}select (admin.proposed_reference_mapping() -> 'customers')::text; commit;`)).filter((p) => p.current.startsWith("C-2612-"));
    q(`begin;\n${SCRIPT}\ncommit;`);
    assert.equal(proposed.length, 20);
    for (const p of proposed) assert.equal(q(`select customer_code from public.customers where legacy_code = '${p.current}';`), p.proposed, "the script agrees with the existing proposal function");
    assert.equal(everythingElse(), before_);
    q(`begin;\n${SCRIPT}\ncommit;`);
    assert.equal(q("select string_agg(scope || '=' || last_value, ' ' order by scope) from private.reference_counters where kind = 'C';"), "24=1 25=4 26=28");
    assert.equal(q("select count(*) from private.audit_log where action = 'customer.reference_assigned';"), "20");
    assert.equal(q("select private.next_code('C');"), "C2600029");
  });
});
