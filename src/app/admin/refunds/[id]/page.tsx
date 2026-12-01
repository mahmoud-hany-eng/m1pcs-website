import { randomUUID } from "node:crypto";
import Link from "next/link";
import { AdminShell } from "@/components/admin/AdminShell";
import { AdminMissing } from "@/components/admin/Missing";
import { AllocateRefundForm, CancelRefundForm, ConfirmRefundForm, CorrectRefundForm, LoyaltyDecisionForm, RecordRecoveryForm } from "@/components/admin/refund-forms";
import { RefundStatusBadge } from "@/components/admin/refund-panels";
import { Badge, KeyValues, Money, Section } from "@/components/admin/ui";
import { formatDay, formatWhen } from "@/lib/staff/format";
import { StaffOperationError } from "@/lib/staff/gateway";
import { NOT_A_TRANSFER, RECOVERY_NO_RESTOCK, recoveryAmountText, recoveryEventText, recoveryInputText, recoveryStateLabel, refundLoyaltyLabel, refundMethodLabel, refundScopeLabel, refundStatusMeaning } from "@/lib/staff/refunds";
import { formatQar } from "@/lib/platform/money";
import { requireStaff } from "@/lib/staff/session";
import { isUuid } from "@/lib/staff/validation";
import type { RefundDetail } from "@/lib/staff/refund-types";

const EVENT_LABEL: Record<string, string> = {
  requested: "Recorded as pending",
  issued_on_record: "Recorded as already returned",
  confirmed: "Confirmed: the money was returned",
  cancelled: "Cancelled",
  failed: "Marked as failed",
  corrected: "Withdrawn as recorded in error",
  allocated: "Tied to an order",
  imported: "Imported from a historical file",
  loyalty_applied: "Points taken back",
  loyalty_waived: "Points left unchanged",
  loyalty_blocked: "Points could not be taken back",
  loyalty_reversed: "Points given back",
  cost_recovery: "Recoverable product cost",
};

export default async function RefundPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const { staff, api, can } = await requireStaff(`/admin/refunds/${isUuid(id) ? id : ""}`);
  if (!isUuid(id) || !can("refunds.read")) return <AdminMissing active="payments" email={staff.email} can={can} />;
  let detail: RefundDetail;
  try {
    detail = await api.refund(id);
  } catch (error) {
    if (error instanceof StaffOperationError) return <AdminMissing active="payments" email={staff.email} can={can} />;
    throw error;
  }
  const r = detail.refund;
  const manage = can("refunds.manage");
  const loyalty = detail.loyalty;
  const plan = detail.loyalty_plan;
  const loyaltyOpen = r.status === "confirmed" && (loyalty?.status === "pending_review" || loyalty?.status === "blocked") && plan?.applicable === true;
  const hasReceipt = r.status === "confirmed" || r.status === "pending";
  const recovery = detail.recovery ?? null;
  const headroom = detail.recovery_headroom ?? null;
  const fin = detail.financials ?? null;
  const canRecord = manage && (r.status === "pending" || r.status === "confirmed") && r.allocation === "order" && r.revenue_effect === true;
  return (
    <AdminShell
      active="payments"
      email={staff.email}
      can={can}
      title={r.refund_ref}
      description={`${detail.customer?.full_name ?? detail.provenance?.customer_name ?? "Unallocated historical refund"} · ${detail.order ? `order ${detail.order.order_ref}` : "not tied to an order"}`}
      previewLabel={process.env.CUSTOMER_ACCOUNTS_PREVIEW_LABEL?.slice(0, 160) ?? null}
      actions={
        <div className="flex flex-wrap items-center gap-2">
          <RefundStatusBadge status={r.status} />
          {hasReceipt ? (
            <a href={`/admin/refunds/${r.id}/receipt`} target="_blank" rel="noreferrer" className="btn-glass inline-flex items-center justify-center rounded-full px-4 py-2 text-sm font-semibold" data-testid="refund-receipt-link">
              {r.status === "confirmed" ? "Refund receipt (PDF)" : "Refund record (PDF)"}
            </a>
          ) : null}
          <Link href="/admin/payments?tab=refunds" className="btn-glass inline-flex items-center justify-center rounded-full px-4 py-2 text-sm font-semibold">
            All refunds
          </Link>
        </div>
      }
    >
      <p className="rounded-glass-sm border border-border bg-white/[0.03] px-4 py-3 text-sm text-text-secondary" data-testid="refund-status-meaning">
        <strong className="text-white">{r.status === "confirmed" ? "Confirmed." : r.status === "pending" ? "Pending." : r.status[0].toUpperCase() + r.status.slice(1) + "."}</strong> {refundStatusMeaning(r.status)}
      </p>

      <div className="grid gap-6 xl:grid-cols-[1.3fr_1fr]">
        <div className="flex min-w-0 flex-col gap-6">
          <Section title="Refund">
            <KeyValues
              items={[
                { label: "Amount", value: <span className="text-lg font-semibold"><Money minor={r.amount_minor} /></span> },
                { label: "Kind", value: r.allocation === "unallocated" ? "Historical (not tied to an order)" : refundScopeLabel(r.scope) },
                { label: r.status === "pending" ? "Planned date" : "Refund date", value: formatDay(r.refund_date) },
                { label: "Method", value: refundMethodLabel(r.method) },
                { label: "Transaction reference", value: r.reference ?? "—" },
                { label: "Effect on revenue", value: r.revenue_effect ? "Reduces net revenue (on the refund date)" : "Deposit returned: revenue unchanged" },
                { label: "Recorded", value: formatWhen(r.created_at) },
                { label: "Confirmed", value: r.confirmed_at ? formatWhen(r.confirmed_at) : "Not yet" },
                { label: "Source", value: r.source === "historical_import" ? `Historical import${detail.provenance ? `, file row ${detail.provenance.source_row_number}` : ""}` : "Recorded by staff" },
                { label: "Reason (private)", value: detail.details?.reason ?? "—" },
                { label: "Internal notes (private)", value: detail.details?.internal_notes ?? "—" },
              ]}
            />
            {detail.items.length > 0 ? (
              <div className="mt-4 border-t border-border pt-4">
                <h3 className="mb-2 text-xs font-semibold uppercase tracking-[0.14em] text-text-muted">Items this refund was calculated from</h3>
                <ul className="flex flex-col gap-1 text-sm text-text-secondary">
                  {detail.items.map((i) => (
                    <li key={i.item_id}>
                      {i.quantity} × {i.description} <span className="text-text-muted">(<Money minor={i.line_minor} />)</span>
                    </li>
                  ))}
                </ul>
                <p className="mt-2 text-xs text-text-muted">This is a record of how the amount was worked out. It does not return anything to stock and does not change a cost.</p>
              </div>
            ) : null}
          </Section>

          <Section title="Recoverable product cost (private)">
            <p className="mb-3 text-sm text-text-secondary" data-testid="refund-recovery-intro">
              The part of this order&apos;s recorded direct cost that came back to the business. It is private: customers never see it.
            </p>
            <KeyValues
              items={[
                { label: "Recoverable product cost", value: <span className="text-lg font-semibold" data-testid="refund-recovery-amount">{recoveryAmountText(recovery?.amount_minor ?? null, formatQar)}</span> },
                { label: "Status", value: <span data-testid="refund-recovery-state">{recoveryStateLabel(recovery?.state ?? "not_stated")}</span> },
                { label: "Counts in the reports from", value: recovery?.amount_minor !== null && recovery?.amount_minor !== undefined && r.status === "confirmed" ? formatDay(recovery.effective_date) : "—" },
                { label: "Entered by", value: recovery ? (recovery.basis === "imported_file" ? "The historical file" : recovery.basis === "import_review" ? "The owner, on the import review" : "The owner") : "—" },
                ...(recovery && r.allocation === "unallocated" && recovery.amount_minor !== null && recovery.amount_minor > 0 ? [{ label: "Verified by the owner", value: recovery.verified ? "Yes" : "No" }] : []),
              ]}
            />
            {fin && fin.recognised ? (
              <dl className="mt-4 grid grid-cols-2 gap-x-4 gap-y-1 border-t border-border pt-3 text-sm text-text-secondary" data-testid="refund-order-financials">
                <dt>Net revenue of the order</dt>
                <dd className="text-right tabular-nums text-white">{fin.net_revenue_minor === null ? "—" : <Money minor={fin.net_revenue_minor} />}</dd>
                <dt>Recorded direct costs</dt>
                <dd className="text-right tabular-nums text-white">{fin.original_costs_minor === null ? "No cost recorded" : <Money minor={fin.original_costs_minor} />}</dd>
                <dt>Recovered costs</dt>
                <dd className="text-right tabular-nums text-white"><Money minor={fin.recovered_costs_minor} /></dd>
                <dt>Adjusted direct costs</dt>
                <dd className="text-right tabular-nums text-white" data-testid="refund-adjusted-costs">{fin.adjusted_costs_minor === null ? "—" : <Money minor={fin.adjusted_costs_minor} />}</dd>
                <dt>Adjusted profit</dt>
                <dd className="text-right tabular-nums text-white" data-testid="refund-adjusted-profit">{fin.adjusted_profit_minor === null ? "—" : <Money minor={fin.adjusted_profit_minor} />}</dd>
                <dt>Profit reduction from refunds</dt>
                <dd className="text-right tabular-nums text-white" data-testid="refund-profit-reduction">{fin.profit_reduction_minor === null ? "—" : <Money minor={fin.profit_reduction_minor} />}</dd>
              </dl>
            ) : null}
            <p className="mt-3 text-xs text-text-muted">{RECOVERY_NO_RESTOCK}</p>
            {r.allocation === "unallocated" ? (
              <p className="mt-2 text-xs text-text-muted">An unallocated historical refund belongs to no order, so a recovered cost is verified on the import review screen, not here.</p>
            ) : null}
            {canRecord ? (
              <div className="mt-4 border-t border-border pt-4">
                <h3 className="mb-2 text-xs font-semibold uppercase tracking-[0.14em] text-text-muted">{recovery?.amount_minor === null || recovery?.amount_minor === undefined ? "Record the recoverable product cost" : "Correct the recoverable product cost"}</h3>
                <RecordRecoveryForm
                  refundId={r.id}
                  idempotencyKey={randomUUID()}
                  currentText={recoveryInputText(recovery?.amount_minor)}
                  headroom={headroom}
                  revenueEffect
                  confirmed={r.status === "confirmed"}
                  revision={recovery?.revision ?? 0}
                />
              </div>
            ) : null}
          </Section>

          {manage && r.status === "pending" ? (
            <Section title="Confirm that the money was returned">
              <p className="mb-3 text-sm text-text-secondary">{NOT_A_TRANSFER}</p>
              <ConfirmRefundForm
                refundId={r.id}
                idempotencyKey={randomUUID()}
                defaultMethod={r.method}
                defaultReference={r.reference}
                intent={loyalty?.intent ?? null}
                recoveryInitial={recoveryInputText(recovery?.amount_minor)}
                headroom={headroom}
                revenueEffect={r.revenue_effect === true && r.allocation === "order"}
              />
              <div className="mt-4">
                <CancelRefundForm refundId={r.id} idempotencyKey={randomUUID()} />
              </div>
            </Section>
          ) : null}

          {manage && r.status === "confirmed" && r.allocation === "unallocated" ? (
            <Section title="Tie this refund to its order">
              <AllocateRefundForm refundId={r.id} amountLabel={(r.amount_minor / 100).toFixed(2)} />
            </Section>
          ) : null}

          {manage && r.status === "confirmed" ? (
            <Section title="Recorded in error?">
              <CorrectRefundForm refundId={r.id} idempotencyKey={randomUUID()} />
            </Section>
          ) : null}

          <Section title="History">
            <ol className="flex flex-col gap-3" data-testid="refund-history">
              {detail.events.map((e, i) => (
                <li key={`${e.at}-${i}`} className="rounded-glass-sm border border-border bg-white/[0.025] p-3.5 text-sm">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-semibold text-white">{EVENT_LABEL[e.event] ?? e.event}</span>
                    <span className="text-xs text-text-muted">{formatWhen(e.at)}</span>
                  </div>
                  {e.event === "cost_recovery" ? <p className="mt-1 text-xs text-text-secondary" data-testid="refund-recovery-event">{recoveryEventText(e.details, formatQar)}</p> : null}
                  {e.reason ? <p className="mt-1 text-xs text-text-secondary">{e.reason}</p> : null}
                </li>
              ))}
            </ol>
          </Section>
        </div>

        <div className="flex min-w-0 flex-col gap-6">
          <Section title="Order and customer">
            <KeyValues
              items={[
                { label: "Order", value: detail.order ? <Link href={`/admin/orders/${detail.order.id}`} className="text-accent hover:underline">{detail.order.order_ref}</Link> : <Badge tone="paused">Unallocated</Badge> },
                { label: "Order amount", value: detail.order ? <Money minor={detail.order.net_payable_minor} /> : "—" },
                { label: "Customer", value: detail.customer ? <Link href={`/admin/customers/${detail.customer.id}`} className="text-accent hover:underline">{detail.customer.full_name}</Link> : (detail.provenance?.customer_name ?? "—") },
                { label: "Still refundable on the order", value: detail.eligibility ? <Money minor={detail.eligibility.remaining_minor} /> : "—" },
              ]}
            />
          </Section>

          <Section title="Loyalty points">
            <p className="mb-2 text-sm text-white" data-testid="refund-loyalty-status">{refundLoyaltyLabel(loyalty?.status)}</p>
            {loyalty?.status === "applied" ? <p className="text-sm text-text-secondary">{loyalty.points_applied} point{loyalty.points_applied === 1 ? "" : "s"} were taken back by an audited adjustment. The original award was not changed.</p> : null}
            {loyalty?.note ? <p className="text-xs text-text-muted">{loyalty.note}</p> : null}
            {loyaltyOpen && manage && plan ? (
              <div className="mt-3 border-t border-border pt-3">
                <LoyaltyDecisionForm refundId={r.id} idempotencyKey={randomUUID()} proposedPoints={plan.proposed_points} allowed={plan.allowed} explanation={plan.explanation} />
              </div>
            ) : null}
            {loyalty?.status === "not_applicable" && r.allocation === "unallocated" ? <p className="text-xs text-text-muted">An unallocated historical refund belongs to no customer, so no points are touched.</p> : null}
          </Section>
        </div>
      </div>
    </AdminShell>
  );
}
