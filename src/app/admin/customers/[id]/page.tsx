import { serviceIds, serviceStatusLabel } from "@/lib/staff/service-labels";
import { AdminShell } from "@/components/admin/AdminShell";
import { AdminMissing } from "@/components/admin/Missing";
import { Badge, DataTable, Empty, KeyValues, LinkButton, Money, Section, StatusBadge } from "@/components/admin/ui";
import { CustomerOrderHistory } from "@/components/admin/finance";
import { IssueClaimCodeForm, RevokeClaimCodeForm } from "@/components/admin/forms";
import { LinkedAccounts } from "@/components/admin/linked-accounts";
import { CustomerMerges } from "@/components/admin/customer-merges";
import { Notice } from "@/components/account/ui";
import { formatDay, formatWhen, orderDateParts, sourceLabel } from "@/lib/staff/format";
import { effectiveCustomerSince } from "@/lib/platform/customer-since";
import { StaffOperationError } from "@/lib/staff/gateway";
import { isUuid } from "@/lib/staff/validation";
import { requireStaff } from "@/lib/staff/session";
import { settle } from "@/lib/staff/settle";
import { RefundStatusBadge } from "@/components/admin/refund-panels";
import { recoveryAmountText, refundScopeLabel } from "@/lib/staff/refunds";
import { formatQar } from "@/lib/platform/money";
import { SYNTHETIC_CLEANUP_PERMISSION, isSyntheticCleanupAvailable } from "@/lib/staff/synthetic-cleanup";
import type { ClaimCodeRow, CustomerDetail, CustomerMergeOverview, LinkedAccount } from "@/lib/staff/types";

const CODE_TONE = { active: "progress", used: "done", revoked: "cancelled", expired: "neutral" } as const;

export default async function CustomerPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const { staff, api, can } = await requireStaff(`/admin/customers/${isUuid(id) ? id : ""}`);
  if (!isUuid(id) || !can("customers.read")) return <AdminMissing active="customers" email={staff.email} can={can} />;
  let customer: CustomerDetail;
  try {
    customer = await api.getCustomer(id);
  } catch (error) {
    if (error instanceof StaffOperationError) return <AdminMissing active="customers" email={staff.email} can={can} />;
    throw error;
  }
  const manage = can("customers.manage");
  const codes: ClaimCodeRow[] = manage ? await api.claimCodes(id) : [];
  const accounts: LinkedAccount[] = manage ? await api.customerAccounts(id) : [];
  const merges: CustomerMergeOverview | null = manage ? await settle(() => api.customerMergeOverview(id)).then((r) => (r.ok ? r.value : null)) : null;
  const orders = customer.orders ?? [];
  // The same "customer since" the Customers list shows: the first historical purchase for an imported customer, the profile's creation otherwise.
  // (The orders are only sent to a person who may read orders; without them the profile's creation date is shown.)
  const since = effectiveCustomerSince(customer.created_at, orders);
  // The full history (final net payable, payments, items with the discount and credit spread over them, tracking) needs the right to read orders.
  // A person without it keeps the summary table the page always had. Neither ever carries a cost, a margin or a supplier.
  const history = can("orders.read") ? await settle(() => api.customerOrders(id, 25, 0)) : null;
  // A one-time service says "Completed" and "Service", never a delivery or a fulfilment type (PLAT-0031).
  const services = await serviceIds(api, [...orders.map((o) => o.id), ...(history?.ok ? history.value.orders.map((o) => o.id) : [])]);
  const relabel = <T extends { id: string; status: string; status_label: string }>(rows: readonly T[]): T[] => rows.map((o) => (services.has(o.id) ? { ...o, status_label: serviceStatusLabel(o.status) } : o));
  // Refunds and net spending (owner only: refunds.read). A failure never hides the profile.
  const refunds = can("refunds.read") ? await settle(() => api.customerRefunds(id)) : null;
  // SYNTHETIC DEV ONLY: the owner's way into the deletion preview (never shown on Production, and never to anyone without synthetic.cleanup).
  const deletable = can(SYNTHETIC_CLEANUP_PERMISSION) && isSyntheticCleanupAvailable(process.env);
  return (
    <AdminShell
      active="customers"
      email={staff.email}
      can={can}
      title={customer.full_name}
      description={`Customer ${customer.customer_code}`}
      previewLabel={process.env.CUSTOMER_ACCOUNTS_PREVIEW_LABEL?.slice(0, 160) ?? null}
      actions={
        can("orders.create") || deletable ? (
          <>
            {deletable ? <LinkButton href={`/admin/test-data/customers/${customer.id}`}>Delete test customer…</LinkButton> : null}
            {can("orders.create") ? (
              <LinkButton href={`/admin/orders/new?customer=${customer.id}`} variant="red">
                New order
              </LinkButton>
            ) : null}
          </>
        ) : undefined
      }
    >
      <div className="grid gap-6 xl:grid-cols-[1.1fr_1fr]">
        <Section title="Profile">
          <KeyValues
            items={[
              { label: "Phone", value: customer.phone ?? "—" },
              { label: "Email", value: customer.email ?? "—" },
              { label: "Source", value: sourceLabel(customer.source) },
              { label: "Language", value: customer.preferred_language === "ar" ? "Arabic" : "English" },
              { label: "Delivery address", value: customer.delivery_address ?? "—" },
              { label: "Customer since", value: formatDay(since) },
              { label: "Website account", value: customer.linked_accounts > 0 ? <Badge tone="done">Linked ({customer.linked_accounts})</Badge> : <Badge>Not linked</Badge> },
              { label: "Loyalty points", value: customer.loyalty_points ?? "—" },
            ]}
          />
        </Section>

        {manage && accounts.length > 0 ? (
          <Section title="Linked Website Account">
            <LinkedAccounts
              accounts={accounts}
              customerId={customer.id}
              customerName={customer.full_name}
              customerCode={customer.customer_code}
              canUnlink={can("customers.unlink")}
              formatWhen={Object.fromEntries(accounts.map((a) => [a.user_id, formatWhen(a.linked_at)]))}
            />
          </Section>
        ) : null}

        {manage && merges && (merges.duplicates.length > 0 || merges.merges.length > 0) ? (
          <Section title="Customer profiles">
            <CustomerMerges
              overview={merges}
              customerId={customer.id}
              customerName={customer.full_name}
              canAct={can("customers.unlink")}
              whens={Object.fromEntries(merges.merges.map((m) => [m.merge_id, formatWhen(m.merged_at)]))}
            />
          </Section>
        ) : null}

        {manage ? (
          <Section title="Claim code">
            <p className="mb-4 text-sm text-text-secondary">
              To link this customer&apos;s earlier orders to their website account, give them a claim code. They enter it after signing in. A code works once, expires, and can be revoked. Nothing is ever linked by matching an email address or a phone number.
            </p>
            <IssueClaimCodeForm customerId={customer.id} customerName={customer.full_name} customerCode={customer.customer_code} phone={customer.phone} />
            <div className="mt-5">
              <h3 className="mb-2 text-xs font-semibold uppercase tracking-[0.14em] text-text-muted">Codes issued</h3>
              {codes.length === 0 ? (
                <Empty>No codes have been issued for this customer.</Empty>
              ) : (
                <ul className="flex flex-col gap-2">
                  {codes.map((code) => (
                    <li key={code.id} className="rounded-glass-sm border border-border bg-white/[0.025] px-3 py-2.5 text-sm">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="text-text-secondary">Issued {formatWhen(code.created_at)}</span>
                        <Badge tone={CODE_TONE[code.status]}>{code.status}</Badge>
                      </div>
                      <p className="mt-1 text-xs text-text-muted">
                        {code.status === "active" ? `Expires ${formatWhen(code.expires_at)}` : code.used_at ? `Used ${formatWhen(code.used_at)}` : code.revoked_at ? `Revoked ${formatWhen(code.revoked_at)}` : `Expired ${formatWhen(code.expires_at)}`}
                      </p>
                      {code.status === "active" ? (
                        <div className="mt-2">
                          <RevokeClaimCodeForm customerId={customer.id} codeId={code.id} />
                        </div>
                      ) : null}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </Section>
        ) : null}
      </div>

      <Section title="Order history" aside={history?.ok ? <span className="text-xs text-text-muted">{history.value.total} {history.value.total === 1 ? "order" : "orders"}</span> : null}>
        {history ? (
          history.ok ? (
            <CustomerOrderHistory orders={relabel(history.value.orders)} serviceIds={services} total={history.value.total} canSeePayments={can("payments.read")} />
          ) : (
            <Notice tone="error">{history.error} The order history could not be loaded.</Notice>
          )
        ) : (
          <DataTable
            rows={relabel(orders)}
            rowKey={(o) => o.id}
            rowHref={(o) => `/admin/orders/${o.id}`}
            empty="This customer has no orders yet."
            columns={[
              { key: "ref", header: "Order", cell: (o) => o.order_ref, primary: true },
              { key: "status", header: "Status", cell: (o) => <StatusBadge code={o.status} label={o.status_label} /> },
              { key: "total", header: "Order value", cell: (o) => <Money minor={o.total_minor} />, align: "right" },
              { key: "paid", header: "Paid", cell: (o) => <Money minor={o.amount_paid_minor} />, align: "right" },
              { key: "balance", header: "Balance due", cell: (o) => <Money minor={o.balance_due_minor} />, align: "right" },
              {
                key: "date",
                header: "Placed",
                cell: (o) => {
                  const d = orderDateParts(o);
                  return d.historical ? `Completed ${formatDay(d.iso)} · Historical WhatsApp order` : formatDay(d.iso);
                },
                hideOnCard: true,
              },
            ]}
          />
        )}
      </Section>
      {refunds ? (
        <Section title="Refunds and net spending" id="refunds" aside={refunds.ok ? <span className="text-xs text-text-muted">{refunds.value.refunds.length} refund{refunds.value.refunds.length === 1 ? "" : "s"}</span> : null}>
          {refunds.ok ? (
            <>
              <dl className="mb-4 grid grid-cols-2 gap-3 text-sm lg:grid-cols-4" data-testid="customer-refund-summary">
                <div className="flex flex-col gap-0.5">
                  <dt className="text-[11px] font-semibold uppercase tracking-[0.14em] text-text-muted">Purchases</dt>
                  <dd className="text-white" data-testid="customer-purchases"><Money minor={refunds.value.purchases_minor} /></dd>
                </div>
                <div className="flex flex-col gap-0.5">
                  <dt className="text-[11px] font-semibold uppercase tracking-[0.14em] text-text-muted">Total refunded</dt>
                  <dd className="text-white" data-testid="customer-refunded"><Money minor={refunds.value.refunded_minor} /></dd>
                </div>
                <div className="flex flex-col gap-0.5">
                  <dt className="text-[11px] font-semibold uppercase tracking-[0.14em] text-text-muted">Net spending</dt>
                  <dd className="text-white" data-testid="customer-net-spending"><Money minor={refunds.value.net_spending_minor} /></dd>
                </div>
                <div className="flex flex-col gap-0.5">
                  <dt className="text-[11px] font-semibold uppercase tracking-[0.14em] text-text-muted">Pending (not yet returned)</dt>
                  <dd className="text-white"><Money minor={refunds.value.pending_minor} /></dd>
                </div>
                {refunds.value.recovered_minor !== undefined ? (
                  <div className="flex flex-col gap-0.5">
                    <dt className="text-[11px] font-semibold uppercase tracking-[0.14em] text-text-muted">Product cost recovered (staff only)</dt>
                    <dd className="text-white" data-testid="customer-recovered"><Money minor={refunds.value.recovered_minor} /></dd>
                  </div>
                ) : null}
              </dl>
              <DataTable
                rows={refunds.value.refunds}
                rowKey={(r) => r.id}
                rowHref={(r) => `/admin/refunds/${r.id}`}
                empty="No refund has been recorded for this customer."
                columns={[
                  { key: "ref", header: "Refund", cell: (r) => <span className="font-mono text-xs">{r.refund_ref}</span>, primary: true },
                  { key: "order", header: "Order", cell: (r) => r.order_ref },
                  { key: "kind", header: "Kind", cell: (r) => refundScopeLabel(r.scope) },
                  { key: "amount", header: "Amount", cell: (r) => <Money minor={r.amount_minor} />, align: "right" },
                  { key: "recovery", header: "Recovered cost", cell: (r) => recoveryAmountText(r.recovery_minor ?? null, formatQar), align: "right" },
                  { key: "date", header: "Date", cell: (r) => formatDay(r.refund_date) },
                  { key: "state", header: "State", cell: (r) => <RefundStatusBadge status={r.status} />, hideOnCard: true },
                ]}
              />
              <p className="mt-3 text-xs text-text-muted">Net spending is what the customer bought less the refunds that were confirmed. Pending refunds are shown beside it, never taken off.</p>
            </>
          ) : (
            <Notice tone="error">{refunds.error} The refunds could not be loaded.</Notice>
          )}
        </Section>
      ) : null}
    </AdminShell>
  );
}
