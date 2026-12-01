// The staff api the Customers and Orders pages and the selection server actions call, answered by the REAL database functions (the real migrations, the DEV-only SQL installed as
// on DEV). It is what the website's gateway does, without a network: each method runs the function the gateway's fixed statement runs, as the signed-in owner, in one transaction,
// and a refusal of the database reaches the caller as a StaffOperationError carrying the database's own sentence (as the real gateway maps it).
import { lines } from "./idempotency-helpers.mjs";
import { refundApi } from "./refund-api.mjs";

export const lit = (v) => (v === null || v === undefined ? "null" : `'${String(v).replaceAll("'", "''")}'`);
const num = (v) => (v === null || v === undefined ? "null" : String(Number(v)));
const arr = (ids) => `array[${[...ids].map((i) => lit(i)).join(", ")}]::uuid[]`;

export function selectionApi({ db, as, StaffOperationError, calls = [] }) {
  const call = (sql, { commit = false } = {}) => {
    const r = db.cluster.psql(`begin;\n${as}${sql};\n${commit ? "commit" : "rollback"};`);
    if (!r.ok) {
      const message = /ERROR:\s+([^\n]*)/.exec(r.err)?.[1] ?? r.err;
      throw new StaffOperationError(message);
    }
    return JSON.parse(lines(r.out).pop());
  };
  const track = (name, fn) => async (...args) => {
    calls.push(name);
    return fn(...args);
  };
  return {
    // the pages also read refunds (the order badge, the net figures, a customer's refunds): answered by the real refund functions too
    ...refundApi((sql) => call(sql)),
    syntheticStatus: track("status", async () => call("select admin.synthetic_cleanup_status()::text")),
    listCustomersPage: track("listCustomersPage", async (o) => call(`select admin.list_customers_page(${lit(o.search)}::text, ${lit(o.sort)}::text, ${num(o.page)}, ${num(o.pageSize)})::text`)),
    listOrdersOverview: track("listOrdersOverview", async (o) =>
      call(`select admin.list_orders_overview(${lit(o.search)}::text, ${lit(o.status)}::text, ${num(o.year)}::integer, ${num(o.month)}::integer, ${lit(o.from)}::date, ${lit(o.to)}::date, ${lit(o.sort)}::text, ${num(o.page)}, ${num(o.pageSize)})::text`),
    ),
    financialReport: track("financialReport", async (year, month) => call(`select admin.financial_report(${num(year)}::integer, ${num(month)}::integer)::text`)),
    syntheticSelectionPreview: track("selectionPreview", async (customers, orders) => call(`select admin.synthetic_selection_preview(${arr(customers)}, ${arr(orders)})::text`)),
    syntheticSelectionDelete: track("selectionDelete", async (customers, orders, fingerprint, confirmation, acknowledge) =>
      call(`select admin.synthetic_selection_delete(${arr(customers)}, ${arr(orders)}, ${lit(fingerprint)}, ${lit(confirmation)}, ${acknowledge ? "true" : "false"})::text`, { commit: true }),
    ),
  };
}
