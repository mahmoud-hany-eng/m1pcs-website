// The refund calls of the staff API (src/lib/staff/api.ts), answered by the REAL refund functions of the test database. The page tests install a
// staff context whose `api` holds only the calls the page under test makes; the pages now also read refunds (the order's refund badge, the net
// figures of the financial report, a customer's refunds), so every such test spreads this in. `run(sql)` runs one statement as the staff member and
// returns the parsed JSON of its single text column, exactly like the test's own `q`.
const lit = (v) => (v === null || v === undefined ? "null" : `'${String(v).replaceAll("'", "''")}'`);
const num = (v) => (v === null || v === undefined ? "null" : String(Number(v)));

export function refundApi(run) {
  return {
    refundPreview: async (orderId, scope, items, amountMinor) =>
      run(`select admin.refund_preview(${lit(orderId)}::uuid, ${lit(scope)}, ${items && items.length ? `${lit(JSON.stringify(items))}::jsonb` : "null::jsonb"}, ${num(amountMinor)}::bigint)::text`),
    orderRefunds: async (orderId) => run(`select admin.get_order_refunds(${lit(orderId)}::uuid)::text`),
    refundSummaries: async (orderIds) => run(`select admin.refund_summaries(array[${orderIds.map((id) => `${lit(id)}::uuid`).join(", ")}]::uuid[])::text`),
    refund: async (refundId) => run(`select admin.get_refund(${lit(refundId)}::uuid)::text`),
    listRefunds: async (o) =>
      run(`select admin.list_refunds(${lit(o.search)}, ${lit(o.status)}, ${lit(o.method)}, ${lit(o.from)}::date, ${lit(o.to)}::date, ${lit(o.scope)}, ${num(o.limit)}, ${num(o.offset)})::text`),
    customerRefunds: async (customerId) => run(`select admin.customer_refunds(${lit(customerId)}::uuid)::text`),
    financialReportNet: async (year = null, month = null) => run(`select admin.financial_report_net(${num(year)}, ${num(month)})::text`),
    refundOverview: async (year = null) => run(`select admin.refund_overview(${num(year)})::text`),
  };
}
