import "server-only";
/**
 * PLAT-0032: what a TEST login's customer screens show. Every row is made here, in memory, for one login: a profile with a sample customer number and, once staff load the sample data, one order
 * with tracking and a receipt, one paid service and a loyalty balance. Nothing here is stored as a customer, order, payment, receipt or points record, and no counter is read or used.
 */
import type { TestAccountView } from "@/lib/platform/database.types";
import { buildSampleReceiptPdf } from "@/lib/platform/sample-receipt-pdf";

export interface SampleFile {
  meta: { id: string; order_id: string; file_name: string; category: string; size_bytes: number; uploaded_at: string };
  content: string;
}
export interface SampleData {
  tables: Record<string, Record<string, unknown>[]>;
  files: SampleFile[];
}

const id = (n: number) => `7e570000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const CUSTOMER = id(1);
const DAY = 86_400_000;

/** A number in the ordinary format from a range the real sequence does not reach (90001 and up). It is only printed: nothing allocates or reserves it. */
export function sampleCustomerNumber(testCode: string, createdAt: string): string {
  const n = Number(testCode.replace(/\D/g, "")) % 10000;
  return `C${createdAt.slice(2, 4)}9${String(n).padStart(4, "0")}`;
}

export function buildSample(account: TestAccountView, userId: string, email: string | null): SampleData {
  const yy = account.created_at.slice(2, 4);
  const profile = account.profile ?? {};
  const tables: SampleData["tables"] = {
    customer_accounts: [{ user_id: userId, customer_id: CUSTOMER, linked_via: "self_signup", linked_at: account.created_at }],
    customers: [
      {
        id: CUSTOMER, customer_code: sampleCustomerNumber(account.code, account.created_at), legacy_code: null, full_name: profile.full_name || "Alex Morgan", phone: profile.phone ?? "+974 5555 0100",
        email, preferred_language: profile.preferred_language ?? "en", delivery_address: profile.delivery_address ?? null, source: "website", marketing_consent: profile.marketing_consent === true,
        merged_into: null, merged_at: null, created_at: account.created_at, updated_at: account.created_at,
      },
    ],
    orders: [], order_items: [], order_tracking_events: [], payments: [], order_refunds: [], order_packages: [], order_package_events: [], loyalty_balances: [], loyalty_ledger: [],
  };
  const files: SampleFile[] = [];

  const addOrder = (n: number, o: { ref: string; type: string; status: string; description: string; total: number; paid: number; deposit: number; created: string; completed: string | null; fulfillment: string | null; method: string }) => {
    const orderId = id(n);
    tables.orders.push({
      id: orderId, order_ref: o.ref, order_type: o.type, legacy_ref: null, customer_id: CUSTOMER, quotation_id: null, status: o.status, currency: "QAR", total_minor: o.total, deposit_required_minor: o.deposit,
      deposit_policy_version: null, deposit_rate_bps: null, deposit_rule: null, deposit_gate_status: null, deposit_fixed_at: o.deposit > 0 ? o.created : null, amount_paid_minor: o.paid,
      discount_minor: 0, loyalty_points_redeemed: 0, loyalty_credit_minor: 0, net_payable_minor: o.total, balance_due_minor: o.total - o.paid, delivery_method: null, delivery_address: null,
      placed_via: "admin", workflow_version: 2, fulfillment_type: o.fulfillment, completed_at: o.completed, origin: "platform", order_date: o.created, created_at: o.created, updated_at: o.completed ?? o.created,
    });
    tables.order_items.push({ id: id(n + 100), order_id: orderId, position: 1, kind: "component", description: o.description, quantity: 1, unit_price_minor: o.total, line_total_minor: o.total });
    if (o.paid > 0) {
      tables.payments.push({
        id: id(n + 200), order_id: orderId, entry_type: "payment", purpose: o.paid < o.total ? "deposit" : "balance", amount_minor: o.paid, currency: "QAR", method: o.method,
        receipt_number: `R-${yy}90-${String(n).padStart(5, "0")}`, received_at: o.completed ?? o.created, reverses_payment_id: null, created_at: o.completed ?? o.created,
      });
    }
    return orderId;
  };

  if (account.sample_loaded_at) {
    const loaded = Date.parse(account.sample_loaded_at);
    const ago = (days: number) => new Date(loaded - days * DAY).toISOString();

    const tracked = addOrder(10, { ref: `${yy}1901`, type: "whole_pc", status: "live_tracking", description: "Gaming PC: Ryzen 7 9800X3D + RTX 5070 Ti", total: 850000, paid: 297500, deposit: 297500, created: ago(5), completed: null, fulfillment: "custom_pc_build", method: "fawran" });
    const packages = [
      { n: 20, status: "arrived_in_qatar", carrier: "DHL", number: "1234567890", events: [["ordered", "Ordered from the supplier.", "Online supplier", 4], ["shipped", "Shipped to Qatar.", "Dubai", 3], ["arrived_in_qatar", "Arrived in Qatar.", "Doha", 1]] },
      { n: 21, status: "shipped", carrier: "Aramex", number: "9876543210", events: [["ordered", "Ordered from the supplier.", "Online supplier", 4], ["shipped", "On its way.", "In transit", 2]] },
    ] as const;
    packages.forEach((p, i) => {
      tables.order_packages.push({ id: id(p.n), order_id: tracked, position: i + 1, status: p.status, shared_tracking_number: p.number, shared_carrier: p.carrier, created_at: ago(5), updated_at: ago(1) });
      p.events.forEach(([status, message, location, days], j) => tables.order_package_events.push({ id: id(p.n * 10 + j), package_id: id(p.n), status, message, location, event_kind: "update", created_at: ago(days) }));
    });
    const receipt = buildSampleReceiptPdf({ orderRef: `${yy}1901`, amountMinor: 297500, date: ago(5).slice(0, 10) });
    files.push({ meta: { id: id(30), order_id: tracked, file_name: `Deposit receipt ${yy}1901.pdf`, category: "deposit_receipt", size_bytes: receipt.length, uploaded_at: ago(5) }, content: receipt.toString("base64") });

    const service = addOrder(11, { ref: `${yy}1902`, type: "service", status: "delivered", description: "PC assembly with your own parts", total: 30000, paid: 30000, deposit: 0, created: ago(12), completed: ago(10), fulfillment: null, method: "cash" });
    tables.loyalty_ledger.push(
      { id: id(40), customer_id: CUSTOMER, order_id: null, entry_type: "adjustment", points: 420, reverses_entry_id: null, description: "Welcome bonus", created_at: ago(20) },
      { id: id(41), customer_id: CUSTOMER, order_id: service, entry_type: "award", points: 30, reverses_entry_id: null, description: `Points earned on order ${yy}1902`, created_at: ago(10) },
    );
    tables.loyalty_balances.push({ customer_id: CUSTOMER, balance_points: 450, entries: 2 });
  }

  // Extra service orders staff added on Test Customers: shown under ordinary-looking references.
  account.orders.forEach((o, i) => {
    addOrder(50 + i, { ref: `${yy}19${String(51 + i)}`, type: "service", status: o.completed_at ? "delivered" : "pending_confirmation", description: o.description, total: o.price_minor, paid: o.completed_at ? o.price_minor : 0, deposit: 0, created: o.created_at, completed: o.completed_at, fulfillment: null, method: o.method ?? "cash" });
  });
  return { tables, files };
}
