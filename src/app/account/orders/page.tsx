import { AccountShell } from "@/components/account/AccountShell";
import { OrdersTable } from "@/components/account/orders-table";
import { EmptyState } from "@/components/account/ui";
import { loadAttachments, loadOrderDescriptions, loadOrders, loadStatuses, loadWorkflowStages } from "@/lib/accounts/server/data";
import { requireLinkedCustomer } from "@/lib/accounts/server/guard";
import { applyOrdersQuery, parseOrdersQuery, type OrderRowView } from "@/lib/accounts/shared/orders-table";
import { buildOrderSummary } from "@/lib/accounts/shared/view-models";

/** The customer's orders: a compact table with search, status filter, sorting, paging and the files staff shared. Everything comes from the customer's own session. */
export default async function OrdersPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const { user, supabase } = await requireLinkedCustomer("/account/orders");
  const query = parseOrdersQuery(await searchParams);
  const [statuses, orders, stageRows, files] = await Promise.all([loadStatuses(supabase), loadOrders(supabase), loadWorkflowStages(supabase), loadAttachments(supabase)]);
  const descriptions = await loadOrderDescriptions(supabase, orders.map((o) => o.id));
  const rows: OrderRowView[] = orders.map((order) => {
    const summary = buildOrderSummary(order, statuses, stageRows);
    return {
      summary,
      description: descriptions.get(order.id) ?? "",
      sortDate: (order.origin === "historical_import" && order.completed_at ? order.completed_at : order.created_at) ?? "",
      totalMinor: order.net_payable_minor ?? order.total_minor,
      attachments: files.filter((f) => f.order_id === order.id).map((f) => ({ id: f.id, file_name: f.file_name, category: f.category })),
    };
  });
  const seen = new Map<string, string>();
  for (const r of rows) seen.set(r.summary.status.code, r.summary.status.label);
  const result = applyOrdersQuery(rows, query);

  return (
    <AccountShell active="orders" email={user.email} title="My orders" description="Every order M1 has placed for you. Open one to see its payments, files and tracking.">
      {rows.length === 0 ? (
        <EmptyState title="No orders yet" claim action={{ href: "/build-my-pc", label: "Request a quote" }}>
          <p>
            You do not have any orders with M1 yet. Request a quote any time, no account needed. If your orders were placed through WhatsApp, use a claim code to link them to this account.
          </p>
        </EmptyState>
      ) : (
        <OrdersTable rows={result.rows} total={result.total} pages={result.pages} page={result.page} query={query} statuses={[...seen].map(([code, label]) => ({ code, label }))} />
      )}
    </AccountShell>
  );
}
