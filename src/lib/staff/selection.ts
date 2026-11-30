/**
 * The Customers and Orders pages' SELECTION: what may be ticked, how much at once, and what makes a selection stop being the same selection. Pure (no server code,
 * no browser code), so the server actions and the client components use the same rules and a test can check them.
 *
 * What is selected is always an explicit list of record ids the owner ticked (or that "Select all N matching" resolved on the server at the moment it was pressed, and
 * showed back as a number). Nothing is ever selected by a rule that is re-evaluated later: a deletion names its ids, and the database re-checks every one of them.
 */
import { isUuid } from "./validation";

/** The most customers (and the most orders) one deletion may name. The database refuses more; the pages say so before it gets that far. */
export const MAX_SELECTION = 500;
/** Records resolved per database call when "Select all matching" collects ids (the list functions cap a page at 100). */
export const RESOLVE_PAGE_SIZE = 100;

export type SelectionKind = "customers" | "orders";

export interface SelectionIds {
  customers: string[];
  orders: string[];
}

/**
 * A list of ids as it arrives from a browser: every entry must be a UUID, duplicates are dropped (first wins, order kept) and more than MAX_SELECTION is refused.
 * Anything else is `null`: the caller refuses the whole request, never "most of it".
 */
export function cleanIds(value: unknown, max: number = MAX_SELECTION): string[] | null {
  if (!Array.isArray(value) || value.length > max * 2) return null;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of value) {
    if (typeof entry !== "string" || !isUuid(entry)) return null;
    const id = entry.toLowerCase();
    if (!seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return out.length > max ? null : out;
}

/** The two lists of a deletion request, or `null` when either is malformed, too long, or both are empty. */
export function cleanSelection(customers: unknown, orders: unknown): SelectionIds | null {
  const c = cleanIds(customers ?? []);
  const o = cleanIds(orders ?? []);
  if (!c || !o || c.length + o.length === 0) return null;
  return { customers: c, orders: o };
}

/**
 * What a selection belongs to. A selection is kept while the person only changes the page or the sort (the same records, another view), and is dropped when they
 * change what they are LOOKING AT: another search, another status, another period. The key is built only from the choices that decide WHICH records match.
 */
export function customersScopeKey(query: { q: string }): string {
  return `customers|${query.q}`;
}
export function ordersScopeKey(query: { q: string; status: string; year: number | null; month: number | null; from: string | null; to: string | null }): string {
  return ["orders", query.q, query.status, query.year ?? "", query.month ?? "", query.from ?? "", query.to ?? ""].join("|");
}

const plural = (n: number, one: string, many: string): string => `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;
/** "3 orders and 2 customers" for a headline or a button. */
export function selectionText(customers: number, orders: number): string {
  const parts: string[] = [];
  if (orders > 0) parts.push(plural(orders, "order", "orders"));
  if (customers > 0) parts.push(plural(customers, "customer", "customers"));
  return parts.join(" and ");
}

/** The sentence the bar shows. Says exactly what is ticked and, when more match than are ticked, how many do. */
export function counterText(kind: SelectionKind, selected: number, matching: number | null): string {
  const noun = kind === "customers" ? plural(selected, "customer", "customers") : plural(selected, "order", "orders");
  if (selected === 0) return `Nothing selected`;
  if (matching !== null && matching > selected) return `${noun} selected of ${matching.toLocaleString("en-US")} matching`;
  return `${noun} selected`;
}
