// Customer-number test lab (PLAT-0030): the real website and admin against a DISPOSABLE local Supabase stack with synthetic data. `npm run lab:numbering` (Docker must be running).
// It resets the LOCAL database (every migration of this branch), moves a synthetic duplicate profile's order to the original, applies a synthetic chronological mapping with the real operator
// scripts, prepares a test account and a claim code, then serves the site until Ctrl+C. It refuses any address that is not this computer.
import { execSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { startRealSite } from "../supabase/tests/real/site.mjs";
import { makeApi, makeMail, PASSWORD, readStack, signUpConfirmed } from "../supabase/tests/real/stack.mjs";
import { ROOT } from "../supabase/tests/support/browser.mjs";

if (!process.env.M1_STACK_URL) {
  const out = execSync("npx --yes supabase@3.7.0 status -o json", { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  const parsed = JSON.parse(out.slice(out.indexOf("{")));
  const s = parsed.env ?? parsed;
  if (!s.API_URL || !s.DB_URL || !s.ANON_KEY) throw new Error("could not read the local stack settings: run `npx supabase status` and check that it is running");
  Object.assign(process.env, { M1_STACK_URL: s.API_URL, M1_STACK_ANON_KEY: s.ANON_KEY, M1_STACK_DB_URL: s.DB_URL, M1_STACK_MAIL_URL: s.MAILPIT_URL ?? s.INBUCKET_URL ?? "http://127.0.0.1:54324" });
}
const stack = readStack(); // throws for anything that is not on this computer
const site = await startRealSite({ env: { CUSTOMER_ACCOUNTS_PREVIEW_LABEL: "TEST LAB: synthetic data on this computer", CUSTOMER_SECOND_STEP: "" } });
const { db } = site;
const one = async (sql, p = []) => (await db.query(sql, p)).rows[0];
if (Number((await one("select count(*) as n from public.customers")).n) > 0) throw new Error("the lab database is not empty: run `npx supabase db reset` first (the npm script does this)");
const release = (name) => readFileSync(join(ROOT, "supabase/release", name), "utf8");

const api = makeApi(stack), mail = makeMail(stack);
const owner = await signUpConfirmed({ api, mail, email: "owner@lab.example.test" });
await db.query("insert into private.staff_members (user_id, role_code, display_name, is_active) values ($1,'owner','Lab owner',true)", [owner.userId]);
const newcomer = await signUpConfirmed({ api, mail, email: "newcomer@lab.example.test" });

/** One statement as a signed-in person (the lab's owner, or a customer), the way the application calls the database. */
async function as(claims, sql, p = []) {
  await db.query("begin");
  try {
    await db.query("set local role authenticated");
    await db.query("select set_config('request.jwt.claims', $1, true)", [JSON.stringify({ role: "authenticated", ...claims })]);
    const r = await db.query(sql, p);
    await db.query("commit");
    return r.rows[0] ? Object.values(r.rows[0])[0] : null;
  } catch (error) {
    await db.query("rollback").catch(() => {});
    throw error;
  }
}
const staff = (sql, p) => as({ sub: owner.userId, aal: "aal2" }, sql, p);

// ---- synthetic customers, created in the "wrong" order on purpose
const year = (await one("select extract(year from now() at time zone 'Asia/Qatar')::int as y")).y;
const customer = (name, phone, source) => staff("select admin.create_customer($1, $2, null, $3, 'en', null)", [name, phone, source]);
const dana = await customer("Dana Example", "+97455550001", "instagram");
const bassam = await customer("Bassam Example", "+97455550002", "whatsapp");
const amira = await customer("Amira Example", "+97455550003", "walk_in");
const bassamAgain = await customer("Bassam Example", "+97455550002", "whatsapp");
const when = { [amira]: `${year}-02-10`, [bassam]: `${year}-06-15`, [dana]: `${year}-12-01`, [bassamAgain]: `${year}-12-05` };
async function historical(customerId, ref, day, total, points) {
  await db.query("begin");
  await db.query("set local session_replication_role = replica");
  const order = (await db.query("insert into public.orders (id, order_ref, customer_id, status, total_minor, deposit_required_minor, amount_paid_minor, placed_via, origin, workflow_version, completed_at) values (gen_random_uuid(), $1, $2, 'delivered', $3, 0, $3, 'whatsapp', 'historical_import', 2, $4) returning id", [ref, customerId, total, `${day} 12:00+03`])).rows[0].id;
  await db.query("insert into public.loyalty_ledger (id, customer_id, order_id, entry_type, points, description) values (gen_random_uuid(), $1, $2, 'award', $3, 'Points earned on an example order')", [customerId, order, points]);
  await db.query("commit");
}
await historical(amira, "H-2602-00001", when[amira], 450000, 450);
await historical(bassam, "H-2606-00002", when[bassam], 280000, 280);
const dupOrder = await staff("select admin.create_simple_order($1, 'component', 'Upgrade entered on the duplicate profile', 1, 90000, 'lab-duplicate-1', (admin.preview_deposit(90000) ->> 'amount_minor')::bigint)", [bassamAgain]);
const dupRef = (await one("select order_ref from public.orders where id = $1", [dupOrder])).order_ref;

// ---- the duplicate's order moves to the original (the real operator script)
const q = (sql, p) => db.query(sql, p);
await q(`begin;
create temporary table transfer_input (original_id uuid not null, duplicate_id uuid not null, order_refs text[] not null) on commit drop;
insert into transfer_input values ('${bassam}', '${bassamAgain}', '{${dupRef}}');
${release("plat0030_transfer_duplicate.sql")}
commit;`);

// ---- the chronological mapping (the real operator script), with a synthetic mapping
const codeOf = async (id) => (await one("select customer_code from public.customers where id = $1", [id])).customer_code;
const counters = (await db.query("select scope, last_value from private.reference_counters where kind = 'C'")).rows;
const yy = String(year % 100).padStart(2, "0");
const code = (n) => `C${yy}${String(n).padStart(5, "0")}`;
const plan = [[amira, "Amira Example", code(1)], [bassam, "Bassam Example", code(2)], [dana, "Dana Example", code(3)], [bassamAgain, "Bassam Example (archived duplicate)", code(4)]];
const before = [];
for (const [id] of plan) before.push(await codeOf(id));
await q(`begin;
create temporary table resequence_map (customer_id uuid primary key, current_code text not null, new_code text not null unique) on commit drop;
create temporary table resequence_expected (scope text primary key, last_value bigint not null) on commit drop;
create temporary table resequence_deleted (code text primary key) on commit drop;
insert into resequence_map values ${plan.map(([id, , next], i) => `('${id}', '${before[i]}', '${next}')`).join(", ")};
${counters.map((c) => `insert into resequence_expected values ('${c.scope}', ${c.last_value});`).join("\n")}
${release("plat0030_resequence.sql")}
commit;`);
console.log("\nCHRONOLOGICAL MAPPING (synthetic)");
console.table(await Promise.all(plan.map(async ([id, name], i) => ({ customer: name, customerSince: when[id], before: before[i], after: await codeOf(id) }))));
console.log(`Order ${dupRef} moved from the duplicate to Bassam Example and appears ${(await one("select count(*)::int as n from public.orders where order_ref = $1", [dupRef])).n} time.`);

// ---- the test account (a new website sign-up with its own temporary number) and a claim code for Amira
await as({ sub: newcomer.userId, aal: "aal1", session_id: "00000000-0000-4000-8000-0000000000aa" }, "select public.create_my_customer_profile('Noor Newcomer')");
const temporary = (await one("select c.customer_code from public.customers c join public.customer_accounts a on a.customer_id = c.id where a.user_id = $1", [newcomer.userId])).customer_code;
const claimCode = await staff("select admin.issue_claim_code($1, 72)", [amira]);
const next = code(Number((await one("select last_value from private.reference_counters where kind = 'C' and scope = $1", [yy])).last_value) + 1);

console.log(`
THE LAB IS RUNNING:  ${site.base}
  Admin:           ${site.base}/auth/sign-in?next=%2Fadmin     owner@lab.example.test
  Test customer:   ${site.base}/auth/sign-in                   newcomer@lab.example.test   (use a private window)
  Password (both): ${PASSWORD}

CHECK 1  Admin > Customers: Amira Example is ${await codeOf(amira)}, lower than Dana Example ${await codeOf(dana)}.
CHECK 2  Admin > Customers > New customer: expect ${next}. Delete it (Select, tick, Delete selected), create another: expect ${code(Number(next.slice(3)) + 1)}.
CHECK 3  Sign in as the test customer: the dashboard shows ${temporary}. Choose "I have a claim code" and enter  ${claimCode}
         Expect ${await codeOf(amira)}, order H-2602-00001 under My orders, and 450 points. Then search ${temporary} in Admin > Customers: a warning, no active customer.
Press Ctrl+C to stop. Run the command again for a fresh start.`);
const stop = async () => { await site.stop(); process.exit(0); };
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
