/**
 * Refund pieces drawn on the server: the badge that says how an order stands against refunds, the refund history of one order, and the table of refunds. Presentational:
 * every figure arrives from the database already worked out. "Pending" is never drawn as money paid out.
 */
import Link from "next/link";
import { Badge, DataTable, Empty, LinkButton, Money, Section } from "@/components/admin/ui";
import { formatDay } from "@/lib/staff/format";
import { orderRefundLabel, orderRefundTone, recoveryAmountText, recoveryStateLabel, refundMethodLabel, refundScopeLabel, refundStatusLabel, refundStatusTone } from "@/lib/staff/refunds";
import { formatQar } from "@/lib/platform/money";
import type { OrderRefunds, OrderRefundStatus, RefundListRow, RefundStatus } from "@/lib/staff/refund-types";

export function RefundStatusBadge({ status }: { status: RefundStatus }) {
  return <Badge tone={refundStatusTone(status)}>{refundStatusLabel(status)}</Badge>;
}

/** "Partially refunded" / "Fully refunded" / "Refund pending": a separate fact from the order's fulfilment status. Nothing for an order with no refund. */
export function OrderRefundBadge({ status }: { status: OrderRefundStatus | string | null | undefined }) {
  const label = orderRefundLabel(status);
  if (!label) return null;
  return (
    <span data-testid="order-refund-badge">
      <Badge tone={orderRefundTone(status)}>{label}</Badge>
    </span>
  );
}

export function OrderRefundsSection({ data, orderId, canManage }: { data: OrderRefunds; orderId: string; canManage: boolean }) {
  const e = data.eligibility;
  return (
    <Section
      title="Refunds"
      id="refunds"
      aside={
        <div className="flex flex-wrap items-center gap-2">
          <OrderRefundBadge status={e.refund_status} />
          {canManage && e.eligible ? <LinkButton href={`/admin/orders/${orderId}/refund`} variant="red">Issue refund</LinkButton> : null}
        </div>
      }
    >
      <dl className="mb-4 grid grid-cols-2 gap-3 text-sm lg:grid-cols-4" data-testid="order-refund-summary">
        <div className="flex flex-col gap-0.5">
          <dt className="text-[11px] font-semibold uppercase tracking-[0.14em] text-text-muted">{e.basis === "historical_revenue" ? "Revenue recorded" : "Total paid"}</dt>
          <dd className="text-white"><Money minor={e.ceiling_minor ?? 0} /></dd>
        </div>
        <div className="flex flex-col gap-0.5">
          <dt className="text-[11px] font-semibold uppercase tracking-[0.14em] text-text-muted">Refunded (confirmed)</dt>
          <dd className="text-white" data-testid="refund-confirmed-total"><Money minor={e.confirmed_minor} /></dd>
        </div>
        <div className="flex flex-col gap-0.5">
          <dt className="text-[11px] font-semibold uppercase tracking-[0.14em] text-text-muted">Pending</dt>
          <dd className="text-white" data-testid="refund-pending-total"><Money minor={e.pending_minor} /></dd>
        </div>
        <div className="flex flex-col gap-0.5">
          <dt className="text-[11px] font-semibold uppercase tracking-[0.14em] text-text-muted">Remaining refundable</dt>
          <dd className="text-white" data-testid="refund-remaining-total"><Money minor={e.remaining_minor} /></dd>
        </div>
      </dl>
      {data.financials && data.financials.recognised ? (
        <dl className="mb-4 grid grid-cols-2 gap-3 rounded-glass-sm border border-border bg-white/[0.025] p-4 text-sm lg:grid-cols-3" data-testid="order-recovery-summary">
          <div className="flex flex-col gap-0.5">
            <dt className="text-[11px] font-semibold uppercase tracking-[0.14em] text-text-muted">Net revenue after refunds</dt>
            <dd className="text-white" data-testid="order-net-revenue">{data.financials.net_revenue_minor === null ? "—" : <Money minor={data.financials.net_revenue_minor} />}</dd>
          </div>
          <div className="flex flex-col gap-0.5">
            <dt className="text-[11px] font-semibold uppercase tracking-[0.14em] text-text-muted">Recorded direct costs</dt>
            <dd className="text-white" data-testid="order-original-costs">{data.financials.original_costs_minor === null ? "No cost recorded" : <Money minor={data.financials.original_costs_minor} />}</dd>
          </div>
          <div className="flex flex-col gap-0.5">
            <dt className="text-[11px] font-semibold uppercase tracking-[0.14em] text-text-muted">Recovered product cost</dt>
            <dd className="text-white" data-testid="order-recovered-costs"><Money minor={data.financials.recovered_costs_minor} /></dd>
          </div>
          <div className="flex flex-col gap-0.5">
            <dt className="text-[11px] font-semibold uppercase tracking-[0.14em] text-text-muted">Adjusted direct costs</dt>
            <dd className="text-white" data-testid="order-adjusted-costs">{data.financials.adjusted_costs_minor === null ? "—" : <Money minor={data.financials.adjusted_costs_minor} />}</dd>
          </div>
          <div className="flex flex-col gap-0.5">
            <dt className="text-[11px] font-semibold uppercase tracking-[0.14em] text-text-muted">Adjusted profit</dt>
            <dd className="text-white" data-testid="order-adjusted-profit">{data.financials.adjusted_profit_minor === null ? "—" : <Money minor={data.financials.adjusted_profit_minor} />}</dd>
          </div>
          <div className="flex flex-col gap-0.5">
            <dt className="text-[11px] font-semibold uppercase tracking-[0.14em] text-text-muted">Profit reduction from refunds</dt>
            <dd className="text-white" data-testid="order-profit-reduction">{data.financials.profit_reduction_minor === null ? "—" : <Money minor={data.financials.profit_reduction_minor} />}</dd>
          </div>
          {data.financials.proposed_recovery_minor > 0 || data.financials.recoveries_not_stated > 0 ? (
            <p className="col-span-full text-xs text-text-muted" data-testid="order-recovery-pending-note">
              {data.financials.proposed_recovery_minor > 0 ? `${formatQar(data.financials.proposed_recovery_minor)} of recovered cost is proposed on pending refunds and counts once they are confirmed. ` : ""}
              {data.financials.recoveries_not_stated > 0 ? `${data.financials.recoveries_not_stated} confirmed refund${data.financials.recoveries_not_stated === 1 ? "" : "s"} ha${data.financials.recoveries_not_stated === 1 ? "s" : "ve"} no recovered cost stated (nothing is credited for ${data.financials.recoveries_not_stated === 1 ? "it" : "them"}).` : ""}
            </p>
          ) : null}
        </dl>
      ) : null}
      {!e.eligible && e.reason ? <p className="mb-4 rounded-glass-sm border border-border bg-white/[0.03] px-4 py-3 text-sm text-text-secondary" data-testid="refund-ineligible">{e.reason}</p> : null}
      {data.refunds.length === 0 ? (
        <Empty>No refund has been recorded for this order.</Empty>
      ) : (
        <DataTable
          rows={data.refunds}
          rowKey={(r) => r.id}
          rowHref={(r) => `/admin/refunds/${r.id}`}
          empty="No refunds."
          columns={[
            { key: "ref", header: "Refund", cell: (r) => <span className="font-mono text-xs">{r.refund_ref}</span>, primary: true },
            { key: "scope", header: "Kind", cell: (r) => refundScopeLabel(r.scope) },
            { key: "amount", header: "Amount", cell: (r) => <Money minor={r.amount_minor} />, align: "right" },
            { key: "method", header: "Method", cell: (r) => refundMethodLabel(r.method) },
            { key: "recovery", header: "Recovered cost", cell: (r) => <span data-testid="order-refund-recovery">{recoveryAmountText(r.recovery_minor ?? null, formatQar)}</span>, align: "right" },
            { key: "date", header: "Date", cell: (r) => formatDay(r.refund_date) },
            { key: "state", header: "State", cell: (r) => <RefundStatusBadge status={r.status} />, hideOnCard: true },
          ]}
        />
      )}
      <p className="mt-3 text-xs text-text-muted">A refund is a record of money given back after a sale. It never changes the order amount, its payments, its items or its costs.</p>
    </Section>
  );
}

export function RefundsTable({ rows, empty = "No refund matches." }: { rows: RefundListRow[]; empty?: string }) {
  return (
    <DataTable
      rows={rows}
      rowKey={(r) => r.id}
      rowHref={(r) => `/admin/refunds/${r.id}`}
      empty={empty}
      cardsBelow="xl"
      columns={[
        { key: "ref", header: "Refund", cell: (r) => <span className="font-mono text-xs">{r.refund_ref}</span>, primary: true },
        {
          key: "order",
          header: "Original order",
          cell: (r) =>
            r.order_id ? (
              <Link href={`/admin/orders/${r.order_id}`} className="text-accent hover:underline">
                {r.order_ref}
              </Link>
            ) : (
              <Badge tone="paused">Unallocated</Badge>
            ),
        },
        { key: "customer", header: "Customer", cell: (r) => r.customer_name ?? (r.import_customer_name ? `${r.import_customer_name} (import)` : "—") },
        { key: "kind", header: "Kind", cell: (r) => (r.allocation === "unallocated" ? "Historical" : refundScopeLabel(r.scope)) },
        { key: "amount", header: "Amount", cell: (r) => <Money minor={r.amount_minor} />, align: "right" },
        { key: "recovery", header: "Recovered cost", cell: (r) => <span title={recoveryStateLabel(r.recovery_state)} data-testid="refund-row-recovery">{recoveryAmountText(r.recovery_minor ?? null, formatQar)}</span>, align: "right" },
        { key: "method", header: "Method", cell: (r) => refundMethodLabel(r.method) },
        { key: "date", header: "Refund date", cell: (r) => formatDay(r.refund_date) },
        { key: "state", header: "State", cell: (r) => <RefundStatusBadge status={r.status} />, hideOnCard: true },
      ]}
    />
  );
}
