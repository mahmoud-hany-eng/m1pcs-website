// THE CUSTOMER'S OWN "CUSTOMER SINCE", OVER A REAL DATABASE. The profile page reads one thing as the signed-in customer: the earliest historical purchase of their own
// record (src/lib/accounts/server/data.ts: loadEarliestHistoricalOrder). This runs that exact query, with the customer's own claims and row level security, in a real
// PostgreSQL 16 with the real migrations, and proves: a customer reads their own historical purchases and nothing of anyone else's; the date it gives is the very
// instant the staff's Customers list uses as "customer since"; and customers.created_at is not touched. Every name and amount is synthetic.
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { findPgBin } from "./harness.mjs";
import { AS, ID, startDatabase } from "./fixtures.mjs";
import { lines, makeHelpers, ONE, seedIdempotencyFixtures } from "./support/idempotency-helpers.mjs";

const haveServer = Boolean(findPgBin());
if (!haveServer && process.env.M1_REQUIRE_PG === "1") throw new Error("M1_REQUIRE_PG=1 but no PostgreSQL server programs were found (set PG_BIN)");
const suite = haveServer ? describe : describe.skip;

const UTC = `'YYYY-MM-DD"T"HH24:MI:SS'`;
// exactly the statement the profile's read sends (select origin, order_date ... where customer_id and origin ... order by order_date asc limit 1)
const earliest = (customer) => `select origin || '|' || to_char(order_date at time zone 'UTC', ${UTC}) from public.orders where customer_id = '${customer}' and origin = 'historical_import' order by order_date asc limit 1`;

suite("the customer's own profile: Customer since, under row level security", () => {
  let db;
  let h;
  const read = (sql, who = "") => lines(db.ok(/;\s*$/.test(sql) ? sql : `${sql};`, who)).pop() ?? "";
  const rewrite = (script) => db.commit(`set local session_replication_role = replica;\n${script}`);
  const historical = (customer, total, completedOn) => {
    const id = h.make(ONE(total), customer);
    rewrite(`update public.orders set origin = 'historical_import', status = 'delivered', placed_via = 'whatsapp', completed_at = timestamptz '${completedOn} 12:00+03' where id = '${id}';`);
    return id;
  };

  before(() => {
    db = startDatabase({ schedule: "confirmed" });
    seedIdempotencyFixtures(db);
    h = makeHelpers(db);
    // Alice's record was created when the owner imported her purchases (today, in this database), long after the purchases themselves.
    historical(ID.custA, 150_000, "2024-09-02");
    historical(ID.custA, 300_000, "2024-03-10"); // the earliest, listed second on purpose
    historical(ID.custA, 40_000, "2025-07-07");
    h.make(ONE(200_000), ID.custA); // and she has since ordered on the website
    historical(ID.custB, 90_000, "2023-12-20"); // Bob has a different, older one
  });
  after(() => db?.stop());

  it("a customer reads the earliest historical purchase of their own record: the completion day, never the day the record was created", () => {
    assert.equal(read(earliest(ID.custA), AS.alice), "historical_import|2024-03-10T09:00:00");
    const created = read(`select to_char(created_at at time zone 'UTC', 'YYYY-MM-DD') from public.customers where id = '${ID.custA}'`);
    assert.ok(created >= "2026", `the record itself was created ${created}, long after that purchase`);
    assert.equal(read(earliest(ID.custB), AS.bob), "historical_import|2023-12-20T09:00:00");
  });

  it("a customer cannot read anyone else's: another customer's id, an anonymous caller and a different customer's session all find nothing", () => {
    assert.equal(read(earliest(ID.custB), AS.alice), "", "Alice cannot see Bob's purchases");
    assert.equal(read(earliest(ID.custA), AS.bob), "", "Bob cannot see Alice's");
    assert.equal(read(`select count(*) from public.orders where origin = 'historical_import'`, AS.alice), "3", "she sees only her own three historical orders (Bob's is not visible to her)");
    assert.equal(h.rowsSeen(AS.anon, "select count(*) from public.orders"), "DENIED", "an anonymous caller cannot read orders at all");
  });

  it("the staff's Customers list gives the very same instant as that customer's own profile read: the two screens cannot disagree", () => {
    for (const [customer, as] of [[ID.custA, AS.alice], [ID.custB, AS.bob]]) {
      const own = read(earliest(customer), as).split("|")[1];
      const listed = JSON.parse(read(`select admin.list_customers_page(null, 'oldest', 1, 100)::text`, AS.olivia)).rows.find((r) => r.id === customer);
      assert.equal(listed.is_historical, true);
      assert.equal(new Date(listed.customer_since).toISOString().slice(0, 19), own, "the list's customer-since is the instant the profile shows");
    }
  });

  it("the record's own creation date is not touched by any of this", () => {
    const before = read(`select md5(string_agg(created_at::text || updated_at::text, ',' order by id)) from public.customers`);
    read(earliest(ID.custA), AS.alice);
    JSON.parse(read(`select admin.get_customer('${ID.custA}')::text`, AS.olivia));
    JSON.parse(read(`select admin.list_customers_page(null, 'oldest', 1, 100)::text`, AS.olivia));
    assert.equal(read(`select md5(string_agg(created_at::text || updated_at::text, ',' order by id)) from public.customers`), before);
  });
});
