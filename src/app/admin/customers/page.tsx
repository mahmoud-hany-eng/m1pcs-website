import { CodeNotice, loadCodeNotice } from "@/components/admin/code-notice";
import { AdminShell } from "@/components/admin/AdminShell";
import { AdminMissing } from "@/components/admin/Missing";
import { CustomersPager } from "@/components/admin/customers-pager";
import { CustomersToolbar } from "@/components/admin/customers-toolbar";
import { DeletionHost, RowDelete, RowSelect, ScopeGuard, SelectModeButton, SelectPageBox, SelectableRegion, SelectionBar } from "@/components/admin/selection/controls";
import { DataTable, LinkButton, Money, Section, type Column } from "@/components/admin/ui";
import { GROUP_LABELS, PAGE_SIZE, isSpendSort, parseCustomersListQuery, summaryText } from "@/lib/staff/customers-list";
import { formatDay, sourceLabel } from "@/lib/staff/format";
import { deletionControlsAvailable, deletionControlsNotice } from "@/lib/staff/deletion-controls";
import { customersScopeKey } from "@/lib/staff/selection";
import { requireStaff } from "@/lib/staff/session";
import type { CustomerListEntry } from "@/lib/staff/types";

export default async function CustomersPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const { staff, api, can } = await requireStaff("/admin/customers");
  if (!can("customers.read")) return <AdminMissing active="customers" email={staff.email} can={can} />;
  // The choices (search, sort, page) come from the address bar and are answered by the database: searched, sorted across ALL matching customers, counted and
  // cut to one page there, never loaded whole and sliced here. A total-spent sort is only accepted from a person who may read orders.
  const query = parseCustomersListQuery(await searchParams, { canSeeSpend: can("orders.read") });
  const page = await api.listCustomersPage({ search: query.q || null, sort: query.sort, page: query.page, pageSize: PAGE_SIZE });
  const codeNotice = await loadCodeNotice(api, query.q);
  const showSpend = isSpendSort(page.sort) && page.can_see_spend;
  // Select and the delete icons are drawn only for the owner, on the synthetic DEV database, while the cleanup is switched on. Anywhere else this page is exactly what it was.
  const deletable = await deletionControlsAvailable({ api, can });
  const deletionNotice = deletable ? null : await deletionControlsNotice({ api, can });
  const pageIds = page.rows.map((r) => r.id);
  // The default sort shows two quiet headings inside the one table; every other sort is one combined list with none.
  const grouped = page.sort === "historical_first";

  const columns: Column<CustomerListEntry>[] = [
    { key: "name", header: "Customer", cell: (r) => r.full_name, primary: true },
    { key: "code", header: "Code", cell: (r) => <span className="font-mono text-xs">{r.customer_code.slice(0, 3)}<wbr />{r.customer_code.slice(3)}</span> }, // a soft break after C + the year, so a narrow table can wrap the code as it could the older C-YYMM-NNNNN
    { key: "phone", header: "Phone", cell: (r) => r.phone ?? "—" },
    { key: "source", header: "Source", cell: (r) => sourceLabel(r.source) },
    { key: "orders", header: "Orders", cell: (r) => r.order_count, align: "right" },
    // Only while sorting by total spent, so the figure that decides the order is on screen; the default page keeps its columns exactly.
    ...(showSpend ? [{ key: "spent", header: "Total spent", cell: (r: CustomerListEntry) => <Money minor={r.total_spent_minor ?? 0} />, align: "right" as const }] : []),
    { key: "account", header: "Website account", cell: (r) => (r.linked_accounts > 0 ? "Linked" : "Not linked") },
    // The effective "customer since": a historical customer's first purchase (the day it was completed), everyone else's profile creation.
    { key: "since", header: "Since", cell: (r) => formatDay(r.customer_since) },
  ];

  const table = (
    <DataTable
      rows={page.rows}
      rowKey={(r) => r.id}
      rowHref={(r) => `/admin/customers/${r.id}`}
      empty={query.q ? "No customer matches that search." : "No customers yet."}
      columns={columns}
      // Eight columns (with Total spent) need the room of a desktop; below 1280px that sort shows one card per customer, like the Orders page. The default keeps its table from 768px.
      cardsBelow={showSpend ? "xl" : "md"}
      groupOf={grouped ? (r) => (r.is_historical ? { key: "historical", label: GROUP_LABELS.historical } : { key: "website", label: GROUP_LABELS.website }) : undefined}
      rowSelect={deletable ? (r) => <RowSelect kind="customers" id={r.id} label={`${r.full_name} (${r.customer_code})`} /> : undefined}
      selectHeader={deletable ? <SelectPageBox kind="customers" pageIds={pageIds} /> : undefined}
      rowActions={deletable ? (r) => <RowDelete kind="customers" id={r.id} label={`${r.full_name} (${r.customer_code})`} /> : undefined}
    />
  );

  return (
    <AdminShell
      active="customers"
      email={staff.email}
      can={can}
      title="Customers"
      description="Search by name, code, phone or email."
      previewLabel={process.env.CUSTOMER_ACCOUNTS_PREVIEW_LABEL?.slice(0, 160) ?? null}
      actions={
        deletable || can("customers.manage") ? (
          <>
            {can("records.delete") ? <LinkButton href="/admin/accounts">Website logins without a customer</LinkButton> : null}
            {deletable ? <SelectModeButton kind="customers" /> : null}
            {can("customers.manage") ? <LinkButton href="/admin/customers/new" variant="red">New customer</LinkButton> : null}
          </>
        ) : undefined
      }
    >
      <Section title={query.q ? `Results for “${query.q}”` : "All customers"} aside={<span className="text-xs text-text-muted" data-testid="customers-summary">{summaryText(page)}</span>}>
        <div className="mb-4">
          <CustomersToolbar query={query} canSeeSpend={page.can_see_spend} />
        </div>
        <div className="mb-3 empty:hidden"><CodeNotice notice={codeNotice} /></div>
        {deletionNotice ? <p className="mb-3 rounded-md border border-line bg-surface-2 px-3 py-2 text-xs text-text-secondary" data-testid="deletion-controls-notice" role="status">{deletionNotice}</p> : null}
        {deletable ? <ScopeGuard kind="customers" scope={customersScopeKey(query)} /> : null}
        {deletable ? <SelectionBar kind="customers" pageIds={pageIds} total={page.total} filters={{ q: query.q }} /> : null}
        {deletable ? <SelectableRegion kind="customers">{table}</SelectableRegion> : table}
        <CustomersPager query={query} page={page} />
        {deletable ? <DeletionHost kind="customers" /> : null}
      </Section>
    </AdminShell>
  );
}
