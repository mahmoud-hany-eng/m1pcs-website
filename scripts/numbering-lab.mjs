// Numbering test lab: the real website and admin against a DISPOSABLE local Supabase stack filled with synthetic data. `npm run lab:numbering` (Docker must be running).
// It first resets the LOCAL database, rehearses the customer-number correction on synthetic records, then serves the site until Ctrl+C. It refuses any address that is not this computer.
import { execSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { startRealSite } from "../supabase/tests/real/site.mjs";
import { makeApi, makeMail, PASSWORD, readStack, signUpConfirmed } from "../supabase/tests/real/stack.mjs";
import { ROOT } from "../supabase/tests/support/browser.mjs";
import { EXAMPLE, FINGERPRINT_SQL, mappingSql, proposed, seedSql } from "./numbering-fixture.mjs";

if (!process.env.M1_STACK_URL) {
  const out = execSync("npx --yes supabase@3.7.0 status -o json", { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  const parsed = JSON.parse(out.slice(out.indexOf("{")));
  const s = parsed.env ?? parsed;
  if (!s.API_URL || !s.DB_URL || !s.ANON_KEY) throw new Error("could not read the local stack settings: run `npx supabase status` and check that it is running");
  Object.assign(process.env, { M1_STACK_URL: s.API_URL, M1_STACK_ANON_KEY: s.ANON_KEY, M1_STACK_DB_URL: s.DB_URL, M1_STACK_MAIL_URL: s.MAILPIT_URL ?? s.INBUCKET_URL ?? "http://127.0.0.1:54324" });
}
const stack = readStack(); // throws for anything that is not on this computer
const site = await startRealSite({ env: { CUSTOMER_ACCOUNTS_PREVIEW_LABEL: "NUMBERING LAB: synthetic data on this computer", CUSTOMER_SECOND_STEP: "" } });
const { db } = site;
const one = async (sql) => (await db.query(sql)).rows[0];
if (Number((await one("select count(*) as n from public.customers")).n) > 0) throw new Error("the lab database is not empty: run `npx supabase db reset` first (the npm script does this)");

const api = makeApi(stack), mail = makeMail(stack);
const owner = await signUpConfirmed({ api, mail, email: "owner@lab.example.test" });
await db.query("insert into private.staff_members (user_id, role_code, display_name, is_active) values ($1,'owner','Lab owner',true)", [owner.userId]);
await signUpConfirmed({ api, mail, email: "viewer@lab.example.test" });

// ---- the rehearsal
await db.query(seedSql());
const codes = async () => (await db.query("select customer_code, legacy_code, id from public.customers order by id")).rows;
const counters = async () => Object.fromEntries((await db.query("select scope, last_value from private.reference_counters where kind = 'C'")).rows.map((r) => [r.scope, Number(r.last_value)]));
const script = readFileSync(join(ROOT, "supabase/release/plat0029_customer_numbers.sql"), "utf8");
const mapping = proposed(await counters()); // made once, like the owner's approved mapping
const apply = async () => db.query(`begin;\n${mappingSql(await counters(), mapping)}\n${script}\ncommit;`);
const before = { codes: await codes(), same: (await one(FINGERPRINT_SQL)).r };
await apply();
const after = { codes: await codes(), same: (await one(FINGERPRINT_SQL)).r };
const audits = async () => Number((await one("select count(*) as n from private.audit_log where action = 'customer.reference_assigned'")).n);
const n1 = await audits(), c1 = JSON.stringify([await codes(), await counters()]);
await apply();
console.log("\nREHEARSAL (synthetic records)");
console.table(before.codes.map((b, i) => ({ customer: `Example Customer ${EXAMPLE[i].n}`, before: b.customer_code, after: after.codes[i].customer_code, oldCodeKept: after.codes[i].legacy_code, sameInternalId: b.id === after.codes[i].id })));
const b = JSON.parse(before.same), a = JSON.parse(after.same);
for (const k of Object.keys(b)) console.log(`  ${b[k] === a[k] ? "unchanged" : "CHANGED!!"}: ${k}`);
console.log(`  second run: ${c1 === JSON.stringify([await codes(), await counters()]) && n1 === (await audits()) ? "no changes" : "CHANGED!!"}`);

const yy = (await one("select to_char(now() at time zone 'Asia/Qatar', 'YY') as y")).y;
const nextCustomer = `C${yy}${String((await counters())[yy] ? (await counters())[yy] + 1 : 1).padStart(5, "0")}`;
const nextOrder = (await one(`select private.suggest_order_ref('${yy}') as r`)).r;
console.log(`
THE LAB IS RUNNING:  ${site.base}
  Staff sign-in:     ${site.base}/auth/sign-in?next=%2Fadmin      owner@lab.example.test
  Customer sign-in:  ${site.base}/auth/sign-in                    viewer@lab.example.test   (use a private window)
  Password (both):   ${PASSWORD}
  Expected next customer code: ${nextCustomer}
  Expected next order number:  ${nextOrder}
Press Ctrl+C to stop. Run the command again for a fresh start.`);
const stop = async () => { await site.stop(); process.exit(0); };
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
