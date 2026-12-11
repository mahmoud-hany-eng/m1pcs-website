/**
 * The customer's orders table: search, status filter, sorting and paging over the customer's OWN order summaries (the database only ever returned those). Pure functions, so the
 * table and its tests share one definition. Nothing here knows a cost, a margin, a supplier or a private note: the summaries do not contain them.
 */
import type { OrderSummaryView } from "./view-models";

export const ORDER_SORTS = ["date_desc", "date_asc", "total_desc", "total_asc", "status"] as const;
export type OrderSort = (typeof ORDER_SORTS)[number];
export const PAGE_SIZES = [10, 25, 50] as const;

export interface OrderRowView {
  summary: OrderSummaryView;
  description: string;
  /** ISO instant used for ordering (the placement date, or the completion date of a historical order). */
  sortDate: string;
  /** Minor units, for ordering only. */
  totalMinor: number;
  attachments: { id: string; file_name: string; category: string }[];
}

export interface OrdersQuery {
  q: string;
  status: string;
  sort: OrderSort;
  page: number;
  size: number;
}

export function parseOrdersQuery(rawParams: Record<string, string | string[] | undefined> | null | undefined): OrdersQuery {
  const params = rawParams ?? {};
  const one = (k: string) => {
    const v = params[k];
    return (Array.isArray(v) ? v[0] : v) ?? "";
  };
  const sort = (ORDER_SORTS as readonly string[]).includes(one("sort")) ? (one("sort") as OrderSort) : "date_desc";
  const size = Number(one("size"));
  const page = Number(one("page"));
  return {
    q: one("q").trim().slice(0, 80),
    status: one("status").trim().slice(0, 60),
    sort,
    page: Number.isInteger(page) && page >= 1 ? page : 1,
    size: (PAGE_SIZES as readonly number[]).includes(size) ? size : 10,
  };
}

export function applyOrdersQuery(rows: readonly OrderRowView[], query: OrdersQuery): { rows: OrderRowView[]; total: number; pages: number; page: number } {
  const needle = query.q.toLowerCase();
  const filtered = rows.filter((r) => {
    if (query.status && r.summary.status.code !== query.status) return false;
    if (!needle) return true;
    return r.summary.ref.toLowerCase().includes(needle) || r.description.toLowerCase().includes(needle) || r.summary.status.label.toLowerCase().includes(needle);
  });
  const sorted = [...filtered].sort((a, b) => {
    switch (query.sort) {
      case "date_asc":
        return a.sortDate.localeCompare(b.sortDate) || a.summary.ref.localeCompare(b.summary.ref);
      case "total_desc":
        return b.totalMinor - a.totalMinor || b.sortDate.localeCompare(a.sortDate);
      case "total_asc":
        return a.totalMinor - b.totalMinor || b.sortDate.localeCompare(a.sortDate);
      case "status":
        return a.summary.status.label.localeCompare(b.summary.status.label) || b.sortDate.localeCompare(a.sortDate);
      default:
        return b.sortDate.localeCompare(a.sortDate) || b.summary.ref.localeCompare(a.summary.ref);
    }
  });
  const pages = Math.max(1, Math.ceil(sorted.length / query.size));
  const page = Math.min(query.page, pages);
  return { rows: sorted.slice((page - 1) * query.size, page * query.size), total: sorted.length, pages, page };
}
