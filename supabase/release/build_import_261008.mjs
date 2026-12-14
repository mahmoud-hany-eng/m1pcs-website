// PLAT-0019: builds supabase/release/import_order_261008.sql from the owner's verified figures, using the website's OWN historical CSV reader (the same code the Import page runs),
// so the staged row, its fingerprint and every check are exactly what the Import page would produce.
// The customer's name and phone number are PERSONAL DATA and are never committed: the release operator supplies them in a local file that is not in the repository.
//   node supabase/release/build_import_261008.mjs --customer-file <path to a JSON file {"customer": "...", "phone": "..."}> [--with-payments] [--out <file>]
// (Without --customer-file it builds a script for a SYNTHETIC customer, which is what the tests use.)
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { readFileSync } from "node:fs";
import { register } from "node:module";
import { fileURLToPath } from "node:url";

register("../tests/support/alias-loader.mjs", import.meta.url);

const here = dirname(fileURLToPath(import.meta.url));
const p = await import("../../src/lib/staff/historical/parse.ts");
const pl = await import("../../src/lib/staff/historical/payload.ts");

// The owner's verified information (figures in QAR). Nothing is invented: no e-mail address, no delivery address, no component prices.
export const ORDER = {
  officialRef: "261008",
  description: "AMD Ryzen 7 9800X3D + ASUS PRIME RTX 5080 Gaming PC",
  completedOn: "2026-12-11", // fulfilment = financial order date
  placedOn: "2026-11-23",
  revenue: 16790,
  cost: 14095,
  profit: 2695,
  payments: [
    { on: "2026-11-23", amountMinor: 1_000_000, purpose: "deposit" },
    { on: "2026-12-11", amountMinor: 679_000, purpose: "balance" },
  ],
};
export function buildSql({ customer, phone, withPayments }) {
  const WITH_PAYMENTS = Boolean(withPayments);
  if (!/^\+974 ?[0-9 ]{8,12}$/.test(phone)) throw new Error("the phone number must be a Qatar number");
  const tail = phone.replace(/[^0-9]/g, "").slice(-8);
  const nameToken = customer.trim().split(/\s+/).pop().toLowerCase().replaceAll("'", "''");
// WITH_PAYMENTS (node build_import_261008.mjs --with-payments) is the variant that ALSO writes the two actual payments. The existing historical mechanism refuses a payment on a historical order on purpose
// (private.refuse_on_historical_order: the settlement was attested at import), so that variant fails safely until the owner decides how actual payment dates may be attached. The default variant
// imports the order exactly as the mechanism holds it: settled in full at the completion date, no payment ledger.
const header = "Customer,Phone Number,Date,Revenue,Cost,Profit,Month,Receipt,Refund,Order Ref,Notes,Recoverable Product Cost,Official Order Ref\n";
const row = [customer, phone, ORDER.completedOn, ORDER.revenue, ORDER.cost, ORDER.profit, "Dec", "", "", "", "", "", ORDER.officialRef].map((v) => `"${String(v).replace(/"/g, '""')}"`).join(",");
const analysis = p.analyzeHistoricalCsv(header + row + "\n", { today: { year: 2026, month: 12, day: 31 }, ratePerPointMinor: 1000, dateFormat: "iso" });
if (!analysis.ok) throw new Error(analysis.message);
const payload = pl.stagePayload(analysis, "PLAT-0019 owner-verified completed order 261008");
const json = JSON.stringify(payload).replaceAll("$", "\\$");
if (/\$\w*\$/.test(JSON.stringify(payload))) throw new Error("the payload would break the SQL quoting");

const PAYMENTS_SQL = ORDER.payments
  .map(
    (pay) => `  insert into public.payments (order_id, entry_type, purpose, amount_minor, method, receipt_number, received_at)
  values (v_oid, 'payment', '${pay.purpose}', ${pay.amountMinor}, 'fawran', null, timestamptz '${pay.on} 12:00:00+03');
  insert into private.payment_details (payment_id, recorded_by, internal_reference, internal_notes)
  select p.id, v_owner, null, 'Actual payment of the historical order ${ORDER.officialRef} (PLAT-0019 release); the receipt is attached separately' from public.payments p
   where p.order_id = v_oid and p.received_at = timestamptz '${pay.on} 12:00:00+03' and p.amount_minor = ${pay.amountMinor};`,
  )
  .join("\n");
const CASH_CHECK = WITH_PAYMENTS
  ? `or coalesce((select sum((m ->> 'cash_received_minor')::bigint) from jsonb_array_elements(private.financial_report_data(2026, 11) -> 'months') m where (m ->> 'month')::int = 11), 0) - v_nov_before <> ${ORDER.payments[0].amountMinor}
     or coalesce((select sum((m ->> 'cash_received_minor')::bigint) from jsonb_array_elements(v_rep -> 'months') m where (m ->> 'month')::int = 12), 0) - v_dec_before <> ${ORDER.payments[1].amountMinor}
     or (select coalesce(sum(amount_minor), 0) from public.payments) - v_pay_before <> ${ORDER.revenue * 100}`
  : `or coalesce((select sum((m ->> 'cash_received_minor')::bigint) from jsonb_array_elements(private.financial_report_data(2026, 11) -> 'months') m where (m ->> 'month')::int = 11), 0) <> v_nov_before
     or coalesce((select sum((m ->> 'cash_received_minor')::bigint) from jsonb_array_elements(v_rep -> 'months') m where (m ->> 'month')::int = 12), 0) <> v_dec_before
     or (select coalesce(sum(amount_minor), 0) from public.payments) <> v_pay_before`;
const PAID_CHECK = WITH_PAYMENTS
  ? `  v_paid := private.recompute_order_paid(v_oid);
  if v_paid <> ${ORDER.revenue * 100} then
    raise exception 'the payments add up to % but the order was recorded as paid ${ORDER.revenue * 100}: the whole run is undone', v_paid using errcode = '55000';
  end if;`
  : "";
const HEADER_NOTE = WITH_PAYMENTS
  ? `--   * the two ACTUAL payments (QAR 10,000 on 23 November 2026 and QAR 6,790 on 11 December 2026, both Fawran). NOT RUNNABLE TODAY: the existing mechanism refuses a payment on a historical order on purpose.`
  : `--   * NO payment ledger: the existing mechanism records a historical order as settled in full at its completion date (attested by the owner) and refuses payments on it. The order's cash is therefore
--     not attributed to November and December by this script.`;

const sql = `-- PLAT-0019: imports the completed genuine order ${ORDER.officialRef} (an OPERATOR script, generated by build_import_261008.mjs from the owner's verified figures; run in ONE transaction, after the
-- flexible-numbering migration and the eight-order reconciliation, and after a verified snapshot). It uses the EXISTING completed-historical-order mechanism (stage, review, commit, with the
-- owner's attestations), acting as the owner (the audit log names the owner as the actor and carries the release note), and then adds only:
--   * the item line (one line at the order total: no component price is invented),
${HEADER_NOTE}
--   * the order type (custom PC build) and the real placement date (the import records the completion date as the order's date; the placement date only fills created_at).
-- IDEMPOTENT: if order ${ORDER.officialRef} already exists it changes nothing. It refuses (changing nothing) if a customer with this phone number or name already exists, if any check of the import
-- review is blocking, or if December revenue, cost and profit do not come out exactly as the owner stated.
do $import$
declare
  v_owner uuid;
  v_batch uuid;
  v_got jsonb;
  v_totals jsonb;
  v_res jsonb;
  v_oid uuid;
  v_cid uuid;
  v_confirm jsonb;
  v_flags integer;
  v_existing integer;
  v_pay_before bigint;
  v_rev_before bigint;
  v_cost_before bigint;
  v_nov_before bigint;
  v_dec_before bigint;
  v_rep jsonb;
  v_paid bigint;
begin
  if exists (select 1 from public.orders o where o.order_ref = '${ORDER.officialRef}' or o.legacy_ref = '${ORDER.officialRef}') then
    raise notice 'order ${ORDER.officialRef} already exists: nothing changed';
    return;
  end if;
  if to_regprocedure('private.issue_order_ref()') is null then
    raise exception 'the flexible order numbering migration is not applied: nothing changed' using errcode = '55000';
  end if;
  select count(*) into v_existing from public.customers c
   where regexp_replace(coalesce(c.phone, ''), '[^0-9]', '', 'g') like '%${tail}' or lower(c.full_name) like '%${nameToken}%';
  if v_existing > 0 then
    raise exception 'a customer with this phone number or name already exists: choose it explicitly instead of creating a profile; nothing changed' using errcode = '55000';
  end if;
  select s.user_id into v_owner from private.staff_members s where s.role_code = 'owner' and s.is_active;
  if v_owner is null or (select count(*) from private.staff_members s where s.role_code = 'owner' and s.is_active) <> 1 then
    raise exception 'exactly one active owner is needed to run the import: nothing changed' using errcode = '55000';
  end if;
  perform set_config('request.jwt.claims', json_build_object('sub', v_owner, 'role', 'authenticated', 'aal', 'aal2')::text, true);

  -- the figures before: December revenue and cost, and the cash of November and December
  v_rep := private.financial_report_data(2026, 12);
  v_rev_before := coalesce((select sum((m ->> 'net_revenue_minor')::bigint) from jsonb_array_elements(v_rep -> 'months') m where (m ->> 'month')::int = 12), 0);
  v_cost_before := coalesce((select sum((m ->> 'actual_cost_minor')::bigint) from jsonb_array_elements(v_rep -> 'months') m where (m ->> 'month')::int = 12), 0);
  v_nov_before := coalesce((select sum((m ->> 'cash_received_minor')::bigint) from jsonb_array_elements(private.financial_report_data(2026, 11) -> 'months') m where (m ->> 'month')::int = 11), 0);
  v_dec_before := coalesce((select sum((m ->> 'cash_received_minor')::bigint) from jsonb_array_elements(v_rep -> 'months') m where (m ->> 'month')::int = 12), 0);
  select coalesce(sum(amount_minor), 0) into v_pay_before from public.payments;

  -- 1. stage the file exactly as the Import page would, and read the review back
  v_batch := (admin.hist_stage_batch($j$${json}$j$::jsonb) ->> 'batch_id')::uuid;
  v_got := admin.hist_get_batch(v_batch);
  v_totals := v_got -> 'totals';
  select count(*) into v_flags from private.hist_flags(v_batch) f where f.severity = 'error' and not f.resolved;
  if (v_totals ->> 'orders')::integer <> 1 or (v_totals ->> 'revenue_minor')::bigint <> ${ORDER.revenue * 100} or (v_totals ->> 'cost_minor')::bigint <> ${ORDER.cost * 100} or v_flags > 0 then
    raise exception 'the staged review is not exactly the one order with its revenue and cost (orders %, revenue %, cost %, blocking items %): nothing changed',
      v_totals ->> 'orders', v_totals ->> 'revenue_minor', v_totals ->> 'cost_minor', v_flags using errcode = '55000';
  end if;
  v_confirm := jsonb_build_object('phrase', 'IMPORT 1 ORDERS',
    'attest', jsonb_build_object('date_is_completion_date', true, 'revenue_is_final_payable', true, 'orders_fully_paid', true, 'costs_complete', true, 'refunds_returned', true),
    'expected', jsonb_build_object('orders', (v_totals ->> 'orders')::int, 'revenue_minor', (v_totals ->> 'revenue_minor')::bigint, 'cost_minor', (v_totals ->> 'cost_minor')::bigint,
                                   'points', (v_totals ->> 'points')::bigint, 'refunds', (v_totals ->> 'refunds')::int, 'refund_minor', (v_totals ->> 'refund_minor')::bigint,
                                   'recovered_minor', (v_totals ->> 'recovered_minor')::bigint));
  perform admin.hist_commit_batch(v_batch, v_confirm, true);  -- a complete rehearsal that is undone, so every rule has been exercised
  v_res := admin.hist_commit_batch(v_batch, v_confirm, false);
  select o.id, o.customer_id into v_oid, v_cid from public.orders o where o.order_ref = '${ORDER.officialRef}';
  if v_oid is null then
    raise exception 'the order was not created with the number ${ORDER.officialRef}: the whole run is undone' using errcode = '55000';
  end if;

  -- 2. the item line (one line at the order total)
  perform admin.hist_set_order_items(v_oid, jsonb_build_array(jsonb_build_object('kind', 'other', 'description', '${ORDER.description}', 'quantity', 1, 'unit_price_minor', ${ORDER.revenue * 100})),
                                     'Order description supplied by the owner with the verified order information (PLAT-0019)');

  -- 3. the order type and the real placement date (operator step: neither is a financial figure)
  perform private.set_write_ctx(true);
  perform set_config('session_replication_role', 'replica', true);
  update public.orders set fulfillment_type = 'custom_pc_build', created_at = timestamptz '${ORDER.placedOn} 09:00:00+03' where id = v_oid;
  perform set_config('session_replication_role', 'origin', true);
${PAYMENTS_SQL && WITH_PAYMENTS ? PAYMENTS_SQL : ""}
${PAID_CHECK}
  perform private.audit('historical_import.release_note', 'order', v_oid::text, jsonb_build_object('release', 'PLAT-0019', 'official_ref', '${ORDER.officialRef}',
    'payments', ${WITH_PAYMENTS ? 2 : 0}, 'note', 'run by the release operator on the owner''s written approval; the actor is the owner'));
  perform private.set_write_ctx(false);

  -- 4. the exact financial effect: December revenue and cost, cash as stated, and no outstanding balance
  v_rep := private.financial_report_data(2026, 12);
  if coalesce((select sum((m ->> 'net_revenue_minor')::bigint) from jsonb_array_elements(v_rep -> 'months') m where (m ->> 'month')::int = 12), 0) - v_rev_before <> ${ORDER.revenue * 100}
     or coalesce((select sum((m ->> 'actual_cost_minor')::bigint) from jsonb_array_elements(v_rep -> 'months') m where (m ->> 'month')::int = 12), 0) - v_cost_before <> ${ORDER.cost * 100}
     ${CASH_CHECK}
     or (select o.balance_due_minor from public.orders o where o.id = v_oid) <> 0 then
    raise exception 'the financial effect is not exactly what the owner stated: the whole run is undone' using errcode = '55000';
  end if;
  raise notice 'order ${ORDER.officialRef} imported for customer % with % points; financial effect verified', (select customer_code from public.customers where id = v_cid), v_res ->> 'points';
end
$import$;
`;
return sql;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const arg = (name) => (process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : null);
  const file = arg("--customer-file");
  const who = file ? JSON.parse(readFileSync(file, "utf8")) : { customer: "Quentin Mareval", phone: "+974 5555 0261" };
  const withPayments = process.argv.includes("--with-payments");
  const out = arg("--out") ?? join(here, "import_order_261008.generated.sql");
  writeFileSync(out, buildSql({ ...who, withPayments }));
  console.log("written", out);
}
