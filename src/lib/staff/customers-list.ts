/**
 * The Customers list's choices, read from the address bar and written back into it. Pure: no server code, no database, so the rules are unit-tested and
 * both the page and its links use the same ones. The address is the single source of truth: a refresh, the Back button, a bookmark or a link sent to
 * someone shows exactly the same list.
 *
 *   q      the search text (name, customer code, phone, email or an order number), as before
 *   sort   historical_first (default) | oldest | newest | name_asc | name_desc | spent_desc | spent_asc
 *   page   1-based; only meaningful when more customers match than one page holds
 *
 * Every default is left out of the address, so the plain page is just /admin/customers.
 */
import type { CustomersSort } from "./types";

/** The sorts, in the order the Sort by menu lists them. The two total-spent sorts reveal how large order prices are, so (like the Orders page's profit sorts) they are only offered to, and only accepted from, a person who may read orders. */
export const CUSTOMER_SORTS: readonly { value: CustomersSort; label: string; needsSpend: boolean }[] = [
  { value: "historical_first", label: "Historical first (oldest first)", needsSpend: false },
  { value: "oldest", label: "Oldest customers first", needsSpend: false },
  { value: "newest", label: "Newest customers first", needsSpend: false },
  { value: "name_asc", label: "Customer name: A–Z", needsSpend: false },
  { value: "name_desc", label: "Customer name: Z–A", needsSpend: false },
  { value: "spent_desc", label: "Highest total spent", needsSpend: true },
  { value: "spent_asc", label: "Lowest total spent", needsSpend: true },
];
export const DEFAULT_SORT: CustomersSort = "historical_first";
/** The sorts a person is offered. */
export const sortsFor = (canSeeSpend: boolean): readonly { value: CustomersSort; label: string; needsSpend: boolean }[] => CUSTOMER_SORTS.filter((s) => canSeeSpend || !s.needsSpend);
/** The Sort by button's wording: always the label of the sort in force, never a fixed phrase. */
export const sortLabel = (sort: CustomersSort): string => CUSTOMER_SORTS.find((s) => s.value === sort)?.label ?? CUSTOMER_SORTS[0].label;
/** True for the two sorts the page explains with a Total spent column. */
export const isSpendSort = (sort: CustomersSort): boolean => sort === "spent_desc" || sort === "spent_asc";

/** Customers shown at once. The page has always shown up to 50; more only appear (Previous / Next) when more than 50 customers match. */
export const PAGE_SIZE = 50;
const MAX_PAGE = 100_000;

export interface CustomersListQuery {
  q: string;
  sort: CustomersSort;
  page: number;
}
export type RawParams = Readonly<Record<string, string | readonly string[] | undefined>>;
export const DEFAULT_QUERY: CustomersListQuery = { q: "", sort: DEFAULT_SORT, page: 1 };

const first = (value: string | readonly string[] | undefined): string => (Array.isArray(value) ? (value[0] ?? "") : ((value as string | undefined) ?? ""));

/**
 * Reads the choices. Anything unreadable falls back to its default (an unknown sort, a page that is not a positive whole number). A total-spent sort in
 * the address of a person who may not read orders also falls back to the default: the database would refuse it, and the page never shows an error for it.
 */
export function parseCustomersListQuery(raw: RawParams, options: { canSeeSpend?: boolean } = {}): CustomersListQuery {
  const q = first(raw.q).trim().slice(0, 80);
  const sortText = first(raw.sort);
  const sort = sortsFor(options.canSeeSpend ?? true).find((s) => s.value === sortText)?.value ?? DEFAULT_SORT;
  const pageText = first(raw.page);
  const page = /^[0-9]{1,6}$/.test(pageText) && Number(pageText) >= 1 ? Math.min(Number(pageText), MAX_PAGE) : 1;
  return { q, sort, page };
}

/** The address query for a set of choices; every default is left out. */
export function customersQueryString(query: CustomersListQuery, overrides: Partial<CustomersListQuery> = {}): string {
  const o = { ...query, ...overrides };
  const params = new URLSearchParams();
  if (o.q) params.set("q", o.q);
  if (o.sort !== DEFAULT_SORT) params.set("sort", o.sort);
  if (o.page > 1) params.set("page", String(o.page));
  return params.toString();
}
export function customersHref(query: CustomersListQuery, overrides: Partial<CustomersListQuery> = {}): string {
  const qs = customersQueryString(query, overrides);
  return `/admin/customers${qs ? `?${qs}` : ""}`;
}

/** "Showing 1–50 of 120 customers", or "No customers match" when nothing does. */
export function summaryText(page: { total: number; first: number; last: number }): string {
  if (page.total === 0) return "No customers match";
  if (page.first === 1 && page.last === page.total) return `${page.total} ${page.total === 1 ? "customer" : "customers"}`;
  return `Showing ${page.first}–${page.last} of ${page.total} customers`;
}

/** The two group headings of the default sort. */
export const GROUP_LABELS = { historical: "Historical Customers", website: "Website Customers" } as const;
