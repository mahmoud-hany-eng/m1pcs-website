import { AdminShell } from "@/components/admin/AdminShell";
import { AdminMissing } from "@/components/admin/Missing";
import { CustomersPager } from "@/components/admin/customers-pager";
import { CustomersToolbar } from "@/components/admin/customers-toolbar";
import { DataTable, LinkButton, Money, Section, type Column } from "@/components/admin/ui";
import { GROUP_LABELS, PAGE_SIZE, isSpendSort, parseCustomersListQuery, summaryText } from "@/lib/staff/customers-list";
import { formatDay, sourceLabel } from "@/lib/staff/format";
import { requireStaff } from "@/lib/staff/session";
import type { CustomerListEntry } from "@/lib/staff/types";

export default async function CustomersPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const { staff, api, can } = await requireStaff("/admin/customers");
  if (!can("customers.read")) return <AdminMissing active="customers" email={staff.email} can={can} />;
  // The choices (search, sort, page) come from the address bar and are answered by the database: searched, sorted across ALL matching customers, counted and
  // cut to one page there, never loaded whole and sliced here. A total-spent sort is only accepted from a person who may read orders.
  const query = parseCustomersListQuery(await searchParams, { canSeeSpend: can("orders.read") });
  const page = await api.listCustomersPage({ search: query.q || null, sort: query.sort, page: query.page, pageSize: PAGE_SIZE });
  const showSpend = isSpendSort(page.sort) && page.can_see_spend;
  // The default sort shows two quiet headings inside the one table; every other sort is one combined list with none.
  const grouped = page.sort === "historical_first";

  const columns: Column<CustomerListEntry>[] = [
    { key: "name", header: "Customer", cell: (r) => r.full_name, primary: true },
    { key: "code", header: "Code", cell: (r) => <span className="font-mono text-xs">{r.customer_code}</span> },
    { key: "phone", header: "Phone", cell: (r) => r.phone ?? "—" },
    { key: "source", header: "Source", cell: (r) => sourceLabel(r.source) },
    { key: "orders", header: "Orders", cell: (r) => r.order_count, align: "right" },
    // Only while sorting by total spent, so the figure that decides the order is on screen; the default page keeps its columns exactly.
    ...(showSpend ? [{ key: "spent", header: "Total spent", cell: (r: CustomerListEntry) => <Money minor={r.total_spent_minor ?? 0} />, align: "right" as const }] : []),
    { key: "account", header: "Website account", cell: (r) => (r.linked_accounts > 0 ? "Linked" : "Not linked") },
    // The effective "customer since": a historical customer's first purchase (the day it was completed), everyone else's profile creation.
    { key: "since", header: "Since", cell: (r) => formatDay(r.customer_since) },
  ];

  return (
    <AdminShell
      active="customers"
      email={staff.email}
      can={can}
      title="Customers"
      description="Search by name, code, phone or email."
      previewLabel={process.env.CUSTOMER_ACCOUNTS_PREVIEW_LABEL?.slice(0, 160) ?? null}
      actions={can("customers.manage") ? <LinkButton href="/admin/customers/new" variant="red">New customer</LinkButton> : undefined}
    >
      <Section title={query.q ? `Results for “${query.q}”` : "All customers"} aside={<span className="text-xs text-text-muted" data-testid="customers-summary">{summaryText(page)}</span>}>
        <div className="mb-4">
          <CustomersToolbar query={query} canSeeSpend={page.can_see_spend} />
        </div>
        <DataTable
          rows={page.rows}
          rowKey={(r) => r.id}
          rowHref={(r) => `/admin/customers/${r.id}`}
          empty={query.q ? "No customer matches that search." : "No customers yet."}
          columns={columns}
          // Eight columns (with Total spent) need the room of a desktop; below 1280px that sort shows one card per customer, like the Orders page. The default keeps its table from 768px.
          cardsBelow={showSpend ? "xl" : "md"}
          groupOf={grouped ? (r) => (r.is_historical ? { key: "historical", label: GROUP_LABELS.historical } : { key: "website", label: GROUP_LABELS.website }) : undefined}
        />
        <CustomersPager query={query} page={page} />
      </Section>
    </AdminShell>
  );
}
