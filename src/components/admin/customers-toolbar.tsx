/**
 * The Customers page's two controls, and nothing else above the table: the Search field (as before) and one compact "Sort by" menu at its right.
 * The same pattern, look and behaviour as the Orders page's Sort menu (components/admin/orders-toolbar.tsx): a server component with a plain GET form and a
 * <details> dropdown, closed until clicked, so everything works without scripts, nothing here can change data, and the address bar always shows exactly what is
 * on screen (lib/staff/customers-list.ts). The button always says which sort is in force.
 *
 * Phone: the search field has its own row, the Sort by button takes the full width of the next one, and an open menu takes the full width below it.
 * From the small breakpoint: both sit on one row and the open menu hangs under its own button, at the right edge.
 */
import Link from "next/link";
import { customersHref, DEFAULT_SORT, sortLabel, sortsFor, type CustomersListQuery } from "@/lib/staff/customers-list";
import { MenuDismiss } from "./MenuDismiss";

const MENU_BUTTON =
  "btn-glass inline-flex h-11 w-full min-w-0 cursor-pointer select-none list-none items-center justify-between gap-2 rounded-full px-4 text-sm font-semibold text-white sm:w-auto sm:justify-start [&::-webkit-details-marker]:hidden";
// An OPAQUE surface (not the frosted glass): the menu opens over the table, and anything showing through it would make its choices hard to read.
const PANEL = "absolute inset-x-0 top-full z-30 mt-2 rounded-glass-lg border border-border-strong bg-surface-elevated p-2 shadow-[0_24px_48px_-16px_rgb(0_0_0/0.85)] sm:inset-x-auto sm:right-0";

const Chevron = () => (
  <svg aria-hidden="true" viewBox="0 0 20 20" className="h-3.5 w-3.5 shrink-0 text-text-muted transition-transform group-open:rotate-180" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <path d="m5 7.5 5 5 5-5" />
  </svg>
);

export function CustomersToolbar({ query, canSeeSpend }: { query: CustomersListQuery; canSeeSpend: boolean }) {
  // A menu is re-created whenever the address changes, so it is always closed after a choice (a <details> keeps its open state across a client navigation otherwise).
  const address = customersHref(query);
  const label = sortLabel(query.sort);
  return (
    <div className="relative flex flex-col gap-2 sm:flex-row sm:items-center" data-testid="customers-toolbar">
      <MenuDismiss />

      <form action="/admin/customers" method="get" role="search" className="flex min-w-0 flex-1 flex-col gap-2 sm:flex-row" data-testid="customers-search">
        {/* A search keeps the sort; it always starts again from the first page. */}
        {query.sort !== DEFAULT_SORT ? <input type="hidden" name="sort" value={query.sort} /> : null}
        <label className="sr-only" htmlFor="customers-search-q">
          Search customers
        </label>
        <input id="customers-search-q" type="search" name="q" defaultValue={query.q} placeholder="Search customers" maxLength={80} className="glass-input min-h-[2.75rem] min-w-0 flex-1 px-4 py-2 text-sm" />
        <button type="submit" className="btn-sheen btn-glass inline-flex min-h-[2.75rem] items-center justify-center rounded-full px-5 text-sm font-semibold">
          Search
        </button>
      </form>

      {/* SORT BY: one link per choice; the button says which one is in force. */}
      <details key={`sort:${address}`} name="customers-menu" data-menu className="group sm:relative" data-testid="customers-sort-menu">
        <summary className={MENU_BUTTON} data-testid="customers-sort-button" aria-label={`Sort by: ${label}`}>
          <span className="flex min-w-0 items-center gap-2">
            <span className="shrink-0 text-text-muted">Sort by</span>
            <span className="min-w-0 truncate font-semibold text-white sm:max-w-[13rem]" data-testid="customers-sort-current" title={label}>
              {label}
            </span>
          </span>
          <Chevron />
        </summary>
        <div className={`${PANEL} sm:w-72`} data-testid="customers-sort-panel">
          <ul className="flex flex-col">
            {sortsFor(canSeeSpend).map((sort) => {
              const current = sort.value === query.sort;
              return (
                <li key={sort.value}>
                  <Link
                    href={customersHref(query, { sort: sort.value, page: 1 })}
                    aria-current={current ? "true" : undefined}
                    data-testid={`customers-sort-${sort.value}`}
                    className={`flex min-h-[2.5rem] items-center justify-between gap-3 rounded-2xl px-3.5 py-2 text-sm font-medium transition-colors ${current ? "bg-white/[0.06] text-accent" : "text-text-primary/90 hover:bg-white/[0.05] hover:text-white"}`}
                  >
                    {sort.label}
                    {current ? (
                      <svg aria-hidden="true" viewBox="0 0 20 20" className="h-4 w-4 shrink-0" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                        <path d="m4.5 10.5 3.5 3.5 7.5-8" />
                      </svg>
                    ) : null}
                  </Link>
                </li>
              );
            })}
          </ul>
        </div>
      </details>
    </div>
  );
}
