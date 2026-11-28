/**
 * Previous / Next under the Customers table, shown only when more customers match than one page holds (more than 50). Plain links that carry the search and
 * the sort, so a page is bookmarkable and nothing here can change data. With 50 customers or fewer the page looks exactly as it always did.
 */
import Link from "next/link";
import { customersHref, type CustomersListQuery } from "@/lib/staff/customers-list";
import type { CustomersPage } from "@/lib/staff/types";

const LINK = "btn-sheen btn-glass inline-flex min-h-[2.5rem] items-center justify-center rounded-full px-4 text-sm font-semibold";
const OFF = "inline-flex min-h-[2.5rem] items-center justify-center rounded-full border border-border px-4 text-sm font-semibold text-text-muted opacity-60";

export function CustomersPager({ query, page }: { query: CustomersListQuery; page: Pick<CustomersPage, "page" | "pages"> }) {
  if (page.pages <= 1) return null;
  return (
    <nav aria-label="Customers pages" className="mt-4 flex items-center justify-between gap-3" data-testid="customers-pager">
      {page.page > 1 ? (
        <Link href={customersHref(query, { page: page.page - 1 })} rel="prev" className={LINK} data-testid="customers-prev">
          Previous
        </Link>
      ) : (
        <span aria-disabled="true" className={OFF} data-testid="customers-prev">
          Previous
        </span>
      )}
      <span className="text-sm text-text-secondary" data-testid="customers-page-of">
        Page {page.page} of {page.pages}
      </span>
      {page.page < page.pages ? (
        <Link href={customersHref(query, { page: page.page + 1 })} rel="next" className={LINK} data-testid="customers-next">
          Next
        </Link>
      ) : (
        <span aria-disabled="true" className={OFF} data-testid="customers-next">
          Next
        </span>
      )}
    </nav>
  );
}
