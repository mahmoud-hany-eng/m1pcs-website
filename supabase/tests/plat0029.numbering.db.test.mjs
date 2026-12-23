// PLAT-0029: customer numbering (failed and simultaneous creations) and the NOT-YET-APPLIED correction script, on a disposable database with synthetic records.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { findPgBin } from "./harness.mjs";
import { AS, startDatabase } from "./fixtures.mjs";
import { ROOT } from "./support/browser.mjs";
import { EXAMPLE, FINGERPRINT_SQL, mappingSql, proposed, seedSql } from "../../scripts/numbering-fixture.mjs";

const haveServer = Boolean(findPgBin());
if (!haveServer && process.env.M1_REQUIRE_PG === "1") throw new Error("M1_REQUIRE_PG=1 but no PostgreSQL server programs were found (set PG_BIN)");
const suite = haveServer ? describe : describe.skip;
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

  it("the correction refuses a changed counter or mapping, renumbers only the codes, keeps the old ones searchable, and is a no-op the second time", () => {
    q(seedSql());
    const counters = () => JSON.parse(q("select coalesce(jsonb_object_agg(scope, last_value), '{}')::text from private.reference_counters where kind = 'C';"));
    const made = counters(); // as seen when the mapping is made
    const mapping = proposed(made);
    const apply = (before_ = "", expected = made) => db.cluster.psql(`begin;\n${before_}\n${mappingSql(expected, mapping)}\n${SCRIPT}\ncommit;`);
    const state = () => q("select string_agg(customer_code || coalesce('/' || legacy_code, ''), ' ' order by id) from public.customers;");
    const same = () => q(`${FINGERPRINT_SQL};`);
    const codesBefore = state(), sameBefore = same();
    const refused = (r) => {
      assert.equal(r.ok, false);
      assert.match(r.err, /rebuild the mapping/);
      assert.equal(state(), codesBefore, "nothing changed");
    };
    refused(apply("update private.reference_counters set last_value = last_value + 1 where kind = 'C';"));
    refused(apply("select private.set_write_ctx(true); insert into public.customers (full_name, source, customer_code) values ('Synthetic late', 'whatsapp', 'C-2612-09999');"));
    refused(apply("select private.set_write_ctx(true); delete from public.customers where full_name = 'Synthetic new';", { ...made, 25: 7 }));

    const first = apply();
    assert.ok(first.ok, first.err);
    for (const m of mapping) assert.equal(q(`select customer_code from public.customers where legacy_code = '${m.old}';`), m.next);
    assert.equal(same(), sameBefore, "ids, links, amounts, payments, refunds and receipts are unchanged");
    const found = q(`begin; ${AS.olivia}select (admin.list_customers_page('${EXAMPLE[0].old}'))::text; commit;`);
    assert.ok(found.includes(mapping[0].next), "the old code still finds the customer");

    const once = [state(), JSON.stringify(counters()), q("select count(*) from private.audit_log where action = 'customer.reference_assigned';")];
    const second = db.cluster.psql(`begin;\n${mappingSql(counters(), mapping)}\n${SCRIPT}\ncommit;`);
    assert.ok(second.ok, second.err);
    assert.deepEqual([state(), JSON.stringify(counters()), q("select count(*) from private.audit_log where action = 'customer.reference_assigned';")], once);
  });
});
