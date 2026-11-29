/**
 * The effective "customer since" date, in ONE place so every screen that shows it agrees (the Customers list, the staff's customer page and the customer's
 * own profile).
 *
 *   a customer with an imported historical purchase: the date of their EARLIEST historical purchase (the day it was completed: a historical order's
 *     `order_date`), because the profile itself was only created when the owner imported the order;
 *   everyone else: the profile's own creation date.
 *
 * `customers.created_at` is never changed or backdated: this only chooses which date to SHOW. The database computes the same rule for the Customers list
 * (admin.list_customers_page: min(completed_at) of the customer's historical orders, else created_at), and a test holds the two to the same answer.
 */
export interface DatedOrder {
  origin?: string | null;
  /** The date an order is listed by: the completion date of a historical order, the creation date of every other order. */
  order_date?: string | null;
  completed_at?: string | null;
}

/** The timestamp to show as "customer since": the earliest historical purchase, else `createdAt`. Returned as the original ISO text. */
export function effectiveCustomerSince(createdAt: string, orders: readonly DatedOrder[] | null | undefined): string {
  let best: { at: number; iso: string } | null = null;
  for (const order of orders ?? []) {
    if (order.origin !== "historical_import") continue;
    const iso = order.order_date ?? order.completed_at ?? null;
    if (!iso) continue;
    const at = Date.parse(iso);
    if (Number.isNaN(at)) continue;
    if (!best || at < best.at) best = { at, iso };
  }
  return best ? best.iso : createdAt;
}
