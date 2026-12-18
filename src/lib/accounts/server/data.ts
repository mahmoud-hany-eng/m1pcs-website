/**
 * Reads for the customer dashboard. Every query runs as the signed-in customer, with their own session, so row level
 * security in the database decides what comes back: another customer's rows, supplier costs, staff notes and internal
 * payment references are not in the tables this client can see, and they are not requested here.
 *
 * No function takes a customer id from the browser. The one lookup that needs an id uses the user id that the auth
 * service verified, and the database would return nothing for anyone else's even if it were wrong.
 */
import type {
  CustomerRow,
  LoyaltyBalanceRow,
  LoyaltyLedgerRow,
  OrderItemRow,
  OrderRefundRow,
  OrderRow,
  OrderStatusRow,
  OrderWorkflowStageRow,
  OrderPackageEventRow,
  CustomerPackageRow,
  OrderTrackingEventRow,
  PaymentRow,
} from "@/lib/platform/database.types";
import type { DatedOrder } from "@/lib/platform/customer-since";
import type { AppSupabaseClient } from "./client";

/** A read failed. The message is generic on purpose; the detail is not shown to the customer. */
export class AccountsDataError extends Error {
  constructor() {
    super("account data could not be loaded");
    this.name = "AccountsDataError";
  }
}

function fail(label: string, error: { code?: string } | null): never {
  // Only the failing step and the error code are logged: never the query, the row data or the customer's details.
  console.error(`[accounts] ${label} failed${error?.code ? ` (${error.code})` : ""}`);
  throw new AccountsDataError();
}

/**
 * The display name of the account's main customer record (its oldest link) and nothing else: what the public header shows. The record is found
 * with the verified session and row level security, exactly like loadCustomers, and only the one column is read.
 */
export async function loadCustomerDisplayName(supabase: AppSupabaseClient, userId: string): Promise<string | null> {
  const link = await supabase.from("customer_accounts").select("customer_id").eq("user_id", userId).order("linked_at", { ascending: true }).limit(1);
  if (link.error) fail("customer link", link.error);
  const customerId = link.data?.[0]?.customer_id;
  if (!customerId) return null;
  const customer = await supabase.from("customers").select("full_name").eq("id", customerId).maybeSingle();
  if (customer.error) fail("customer name", customer.error);
  return customer.data?.full_name ?? null;
}

/**
 * Every customer record linked to this account, oldest link first. An account normally has one; it can have several
 * when staff issued claim codes for older WhatsApp-managed records (the database allows up to five). Nothing here picks
 * a record from the browser: the links are read with the verified session and row level security.
 */
export async function loadCustomers(supabase: AppSupabaseClient, userId: string, options: { fresh?: boolean } = {}): Promise<CustomerRow[]> {
  // `fresh`: read again within the same page render, after something was written. Next.js answers an identical GET request of one render from memory, so the second read carries a harmless extra
  // condition (every link is newer than 1970) and is therefore a different request.
  let query = supabase.from("customer_accounts").select("customer_id, linked_at").eq("user_id", userId);
  if (options.fresh) query = query.gte("linked_at", "1970-01-01T00:00:00Z");
  const links = await query.order("linked_at", { ascending: true });
  if (links.error) fail("customer links", links.error);
  if (!links.data || links.data.length === 0) return [];
  const customers = await supabase.from("customers").select("*").in("id", links.data.map((l) => l.customer_id));
  if (customers.error) fail("customer profiles", customers.error);
  const byId = new Map((customers.data ?? []).map((c) => [c.id, c]));
  return links.data.map((l) => byId.get(l.customer_id)).filter((c): c is CustomerRow => Boolean(c));
}

/**
 * The earliest historical purchase of ONE customer record (its `order_date`: the day the purchase was completed), or null, for "Customer since" on the profile:
 * a record created by the owner's import is only as old as the import, but the customer has been buying since that first purchase. One row, read with the
 * customer's own session: row level security returns only their own orders, so the id (of a record this server already loaded for them) cannot reach anyone else's.
 * Showing a date is not worth a broken page: if the read fails (or the database predates the import and has no such column), the profile falls back to the
 * creation date, and only the error code is logged.
 */
export async function loadEarliestHistoricalOrder(supabase: AppSupabaseClient, customerId: string): Promise<DatedOrder | null> {
  const result = await supabase
    .from("orders")
    .select("origin, order_date")
    .eq("customer_id", customerId)
    .eq("origin", "historical_import")
    .order("order_date", { ascending: true })
    .limit(1);
  if (result.error) {
    console.error(`[accounts] earliest historical order failed${result.error.code ? ` (${result.error.code})` : ""}`);
    return null;
  }
  return result.data?.[0] ?? null;
}

export async function loadStatuses(supabase: AppSupabaseClient): Promise<OrderStatusRow[]> {
  const result = await supabase.from("order_statuses").select("*").order("sort_order", { ascending: true });
  if (result.error) fail("order statuses", result.error);
  return result.data ?? [];
}

/**
 * The stages each workflow follows. Tolerant on purpose: a database that has not been given the stage table yet (an earlier
 * release) answers with an error here, and the customer pages then show the order the way they always did, from the status list.
 * Only the failing step is logged, never data.
 */
export async function loadWorkflowStages(supabase: AppSupabaseClient): Promise<OrderWorkflowStageRow[]> {
  const result = await supabase.from("order_workflow_stages").select("*").order("position", { ascending: true });
  if (result.error) {
    console.error(`[accounts] workflow stages unavailable${result.error.code ? ` (${result.error.code})` : ""}; using the status list`);
    return [];
  }
  return result.data ?? [];
}

export async function loadOrders(supabase: AppSupabaseClient): Promise<OrderRow[]> {
  const result = await supabase.from("orders").select("*").order("created_at", { ascending: false }).limit(200);
  if (result.error) fail("orders", result.error);
  return result.data ?? [];
}

/** A shared file of one of the customer's own orders (metadata only; the database checks ownership and visibility on every call). */
export interface AttachmentMeta {
  id: string;
  order_id: string;
  file_name: string;
  category: string;
  size_bytes: number;
  uploaded_at: string;
}

/** The files staff chose to share, for one order or for all of the customer's orders. A database without the attachment function reads as none. */
export async function loadAttachments(supabase: AppSupabaseClient, orderId: string | null = null): Promise<AttachmentMeta[]> {
  const result = await supabase.rpc("my_attachments", orderId ? { p_order_id: orderId } : {});
  if (result.error) {
    if (!(result.error.code === "42883" || result.error.code === "PGRST202")) fail("attachments", result.error);
    return [];
  }
  return (result.data ?? []) as AttachmentMeta[];
}

/** The rows the customer's items list needs for the orders table: the first line's description of each order. */
export async function loadOrderDescriptions(supabase: AppSupabaseClient, orderIds: string[]): Promise<Map<string, string>> {
  const map = new Map<string, string>();
  if (orderIds.length === 0) return map;
  const result = await supabase.from("order_items").select("order_id, description, position").in("order_id", orderIds).order("position", { ascending: true });
  if (result.error) fail("order items", result.error);
  for (const row of result.data ?? []) if (!map.has(row.order_id)) map.set(row.order_id, row.description);
  return map;
}

export interface OrderDetail {
  order: OrderRow;
  items: OrderItemRow[];
  events: OrderTrackingEventRow[];
  payments: PaymentRow[];
  /** The packages of this order with their updates, newest update first (empty for an order that has none). */
  packages: { pack: CustomerPackageRow; events: OrderPackageEventRow[] }[];
  /** The refunds of this order the customer may see (recorded or returned), oldest first. Empty on a database that has no refund table yet. */
  refunds: OrderRefundRow[];
}

/** One order by its reference. A reference that is not the signed-in customer's own finds nothing: the same as one that does not exist. */
export async function loadOrderDetail(supabase: AppSupabaseClient, ref: string): Promise<OrderDetail | null> {
  const found = await supabase.from("orders").select("*").eq("order_ref", ref).maybeSingle();
  if (found.error) fail("order", found.error);
  const order = found.data;
  if (!order) return null;
  const [items, events, payments, refunds] = await Promise.all([
    supabase.from("order_items").select("*").eq("order_id", order.id).order("position", { ascending: true }),
    supabase.from("order_tracking_events").select("*").eq("order_id", order.id).order("published_at", { ascending: true }),
    supabase.from("payments").select("*").eq("order_id", order.id).order("received_at", { ascending: true }),
    supabase.from("order_refunds").select("*").eq("order_id", order.id).order("refund_date", { ascending: true }).order("created_at", { ascending: true }),
  ]);
  // Packages are read with the customer's own session: the database returns only those of an order that is theirs. A database that has no package table yet reads as none.
  const packs = await supabase.from("order_packages").select("id, order_id, position, status, created_at, updated_at, shared_tracking_number, shared_carrier").eq("order_id", order.id).order("position", { ascending: true });
  const missing = (e: { code?: string } | null) => e?.code === "42P01" || e?.code === "PGRST205";
  if (packs.error && !missing(packs.error)) fail("order packages", packs.error);
  const packRows = packs.error ? [] : (packs.data ?? []);
  const packEvents = packRows.length
    ? await supabase.from("order_package_events").select("id, package_id, status, message, location, event_kind, created_at").in("package_id", packRows.map((p) => p.id)).order("created_at", { ascending: false })
    : { data: [] as OrderPackageEventRow[], error: null };
  if (packEvents.error) fail("package updates", packEvents.error);
  const packages = packRows.map((pack) => ({ pack, events: (packEvents.data ?? []).filter((e) => e.package_id === pack.id) }));
  if (items.error) fail("order items", items.error);
  if (events.error) fail("order tracking", events.error);
  if (payments.error) fail("order payments", payments.error);
  // Only "the refund table does not exist yet" (a database that has not been given the refund migration) reads as no refunds. Any other failure is a failure: a customer
  // is never shown an order as if it had no refund when the refunds could not be read.
  if (refunds.error && !(refunds.error.code === "42P01" || refunds.error.code === "PGRST205")) fail("order refunds", refunds.error);
  return { order, items: items.data ?? [], events: events.data ?? [], payments: payments.data ?? [], packages, refunds: refunds.error ? [] : (refunds.data ?? []) };
}

export async function loadPayments(supabase: AppSupabaseClient): Promise<PaymentRow[]> {
  const result = await supabase.from("payments").select("*").order("received_at", { ascending: false }).limit(500);
  if (result.error) fail("payments", result.error);
  return result.data ?? [];
}

/** Loyalty across every linked record. With several records the balances are listed per record and added up for display. */
export async function loadLoyalty(supabase: AppSupabaseClient): Promise<{ balances: LoyaltyBalanceRow[]; ledger: LoyaltyLedgerRow[] }> {
  const [balance, ledger] = await Promise.all([
    supabase.from("loyalty_balances").select("*"),
    supabase.from("loyalty_ledger").select("*").order("created_at", { ascending: true }).limit(500),
  ]);
  if (balance.error) fail("loyalty balance", balance.error);
  if (ledger.error) fail("loyalty ledger", ledger.error);
  return { balances: balance.data ?? [], ledger: ledger.data ?? [] };
}
