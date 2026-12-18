/**
 * The sections of the simplified order page (PLAT-0013). Server components: they lay out data the page already loaded (through the staff gateway, with the
 * database deciding who may see what) and mount the compact client forms. Nothing here reads a cost, a profit or a payment the person may not see: a section
 * is only rendered when its data was returned.
 */
import type { ReactNode } from "react";
import { CostsCompleteForm } from "@/components/admin/forms";
import { ConfirmRemove, CostsViewToggle, SimpleCostForm, SimplePaymentForm } from "@/components/admin/simple-forms";
import { Badge, DataTable, Money } from "@/components/admin/ui";
import { describeRevision } from "@/lib/staff/finance";
import { formatQar } from "@/lib/platform/money";
import { formatWhen } from "@/lib/staff/format";
import { orderMoney, paymentMethodLabel, paymentTypeLabel, vendorCell, type OrderMoney } from "@/lib/staff/simplify";
import type { OrderCashbackView, OrderCostsView, OrderDetail, OrderPaidNowView, PayLaterRow } from "@/lib/staff/types";

function Card({ label, children, hint, tone = "default", testId }: { label: string; children: ReactNode; hint?: ReactNode; tone?: "default" | "red"; testId: string }) {
  return (
    <div className={`glass glass-flat ${tone === "red" ? "glass-tint-red" : ""} flex min-w-0 flex-col gap-1 p-4`} data-testid={testId}>
      <span className="text-[11px] font-semibold uppercase tracking-[0.16em] text-text-muted">{label}</span>
      <span className="font-display text-xl font-semibold text-white">{children}</span>
      {hint ? <span className="text-xs text-text-secondary">{hint}</span> : null}
    </div>
  );
}

/** Four compact cards: the value, the direct costs, what is still to pay, and the profit (an estimate until the costs are declared complete). */
export function OrderSummaryCards({ order, costs, cashback = null, refundedMinor, recoveredMinor, payLaterMinor }: {
  order: OrderDetail;
  costs: OrderCostsView | null;
  /** Cashback received on this order. The recorded cost in `costs` is already NET of it (the database totals it that way); this only explains the figure. */
  cashback?: OrderCashbackView | null;
  refundedMinor: number;
  recoveredMinor: number;
  payLaterMinor: number;
}) {
  const value = order.net_payable_minor ?? order.total_minor;
  const s = costs?.summary ?? null;
  const money: OrderMoney = orderMoney({
    orderValueMinor: value,
    costsMinor: s && s.entries > 0 ? s.recorded_cost_minor : null,
    costsComplete: s?.costs_complete === true && s.cost_state === "complete",
    refundedMinor,
    recoveredMinor,
    outstandingMinor: Math.max(order.balance_due_minor, 0),
  });
  return (
    <div className={`grid grid-cols-2 gap-3 ${costs ? "xl:grid-cols-4" : "xl:grid-cols-2"}`} data-testid="order-money">
      <Card label="Order value" testId="card-value" hint={refundedMinor > 0 ? `${formatQar(refundedMinor)} refunded` : (order.discount_minor ?? 0) > 0 || (order.loyalty_credit_minor ?? 0) > 0 ? "Final amount payable, after the discount and loyalty credit" : undefined}>
        <Money minor={value} />
      </Card>
      {costs ? (
        <Card label="Total direct costs" testId="card-costs" hint={
          money.costsMinor === null
            ? "None entered yet"
            : cashback && cashback.cashback_minor > 0
              ? `Net: ${formatQar(cashback.purchase_minor)} purchases − ${formatQar(cashback.cashback_minor)} cashback received`
              : s && s.estimated_cost_minor > 0
                ? "Includes estimated amounts"
                : undefined
        }>
          {money.costsMinor === null ? <span className="text-text-muted">—</span> : <Money minor={money.costsMinor} />}
        </Card>
      ) : null}
      <Card label="Outstanding payment" testId="card-outstanding" tone="red" hint={payLaterMinor > 0 ? `${formatQar(payLaterMinor)} PayLater awaiting settlement` : undefined}>
        <Money minor={money.outstandingMinor} />
      </Card>
      {costs ? (
        <Card
          label={money.profitKind === "final" ? "Profit" : "Profit estimate"}
          testId="card-profit"
          hint={
            money.profitKind === "none"
              ? "Add the costs to see a profit"
              : money.profitKind === "estimate"
                ? "Estimate: more costs may still come"
                : `Final · margin ${money.marginBps === null ? "—" : `${(money.marginBps / 100).toFixed(1)}%`}`
          }
        >
          {money.profitMinor === null ? <span className="text-text-muted">—</span> : <Money minor={money.profitMinor} className={money.profitMinor < 0 ? "text-error" : undefined} />}
        </Card>
      ) : null}
    </div>
  );
}

/**
 * The costs area of an order. The two summary bars (Purchase costs | Cashback received | Net direct costs, then the owner's private Amount paid now) are always drawn; the toggle above the tables
 * only switches between the cost and cashback tables and the private entries. `paidNow` is null for anyone who cannot read it, and then nothing about it exists on the page.
 */
export function CostsPanel({ view, vendors, cashback = null, paidNow = null, entryId }: { view: OrderCostsView; vendors: Record<string, string>; cashback?: OrderCashbackView | null; paidNow?: OrderPaidNowView | null; entryId: string }) {
  const active = view.entries.filter((e) => e.status === "active");
  const s = view.summary;
  const complete = s.cost_state === "complete";
  const received = cashback?.entries.filter((k) => k.status === "active") ?? [];
  const blocked =
    s.entries === 0
      ? "Add at least one cost before declaring the costs complete."
      : s.estimated_entries > 0
        ? "An estimated entry remains. Remove it and add the actual amount."
        : cashback?.exceeds
          ? "The cashback received is more than the purchase costs. Correct the purchase costs or remove a cashback entry first."
          : null;
  const costsView = (
    <div className="flex flex-col gap-4">
        <DataTable
          rows={active}
          rowKey={(e) => e.id}
          empty="No cost has been recorded for this order. A missing cost is never counted as zero."
          columns={[
            { key: "vendor", header: "Vendor", cell: (e) => { const v = vendorCell(vendors[e.id], e.category); return v.legacy ? <span className="text-text-muted" title="Entered before vendors were recorded">{v.text}</span> : v.text; }, primary: true },
            { key: "description", header: "Description", cell: (e) => e.description },
            { key: "amount", header: "Amount (QAR)", cell: (e) => <Money minor={e.amount_minor} />, align: "right" },
            {
              key: "remove",
              header: "",
              cell: (e) =>
                view.can_edit ? (
                  <ConfirmRemove
                    action="cost"
                    label="Remove"
                    title={`Remove ${e.description}?`}
                    consequence={`The cost of ${formatQar(e.amount_minor)} stops counting in the order's profit and the reports. It stays in the order's history.`}
                    confirmLabel="Remove"
                    fields={{ order_id: view.order_id, cost_id: e.id, expected_version: String(e.version) }}
                  />
                ) : null,
              align: "right",
            },
          ]}
        />
      {cashback ? (
        <div className="flex flex-col gap-3" data-testid="cashback-section">
          <h4 className="text-sm font-semibold text-white">Cashback received</h4>
          <DataTable
            rows={received}
            rowKey={(k) => k.id}
            empty="No cashback has been received on this order."
            columns={[
              { key: "vendor", header: "Vendor", cell: (k) => k.vendor, primary: true },
              { key: "description", header: "Description", cell: (k) => k.description },
              { key: "at", header: "Received", cell: (k) => formatWhen(k.created_at) },
              { key: "amount", header: "Amount (QAR)", cell: (k) => <Money minor={k.amount_minor} />, align: "right" },
              {
                key: "remove",
                header: "",
                cell: (k) =>
                  cashback.can_edit ? (
                    <ConfirmRemove
                      action="cashback"
                      label="Remove"
                      title={`Remove the ${formatQar(k.amount_minor)} cashback?`}
                      consequence="The direct costs go back up by this amount. The entry stays in the order's history."
                      confirmLabel="Remove"
                      fields={{ order_id: view.order_id, cashback_id: k.id, expected_version: String(k.version) }}
                    />
                  ) : null,
                align: "right",
              },
            ]}
          />
        </div>
      ) : null}
    </div>
  );
  const paidRows = paidNow?.entries.filter((k) => k.status === "active") ?? [];
  const paidNowView = paidNow ? (
    <div className="flex flex-col gap-3" data-testid="paid-now-section">
      <h4 className="text-sm font-semibold text-white">Amount paid now</h4>
      <DataTable
        rows={paidRows}
        rowKey={(k) => k.id}
        empty="Nothing has been noted here for this order."
        columns={[
          { key: "description", header: "Description", cell: (k) => k.description, primary: true },
          { key: "at", header: "Date", cell: (k) => formatWhen(k.created_at) },
          { key: "amount", header: "Amount (QAR)", cell: (k) => <Money minor={k.amount_minor} />, align: "right" },
          {
            key: "remove",
            header: "",
            cell: (k) =>
              paidNow.can_edit ? (
                <ConfirmRemove
                  action="paid_now"
                  label="Remove"
                  title={`Remove the ${formatQar(k.amount_minor)} entry?`}
                  consequence="The Amount paid now total goes down by this amount. Nothing else changes. The entry stays in the order's history."
                  confirmLabel="Remove"
                  fields={{ order_id: view.order_id, paid_now_id: k.id, expected_version: String(k.version) }}
                />
              ) : null,
            align: "right",
          },
        ]}
      />
    </div>
  ) : null;
  return (
    <div className="glass glass-flat flex flex-col gap-4 p-4 sm:p-5" data-testid="costs-section">
      {paidNowView ? <CostsViewToggle costsView={costsView} paidNowView={paidNowView} /> : costsView}
      {cashback ? (
        <>
          <dl className="grid gap-2 rounded-glass-sm border border-border bg-black/20 p-3 text-sm sm:grid-cols-3" data-testid="cost-breakdown">
            <div>
              <dt className="text-xs text-text-muted">Purchase costs</dt>
              <dd className="font-semibold text-white" data-testid="breakdown-purchase"><Money minor={cashback.purchase_minor} /></dd>
            </div>
            <div>
              <dt className="text-xs text-text-muted">Cashback received</dt>
              <dd className="font-semibold text-white" data-testid="breakdown-cashback">{cashback.cashback_minor > 0 ? <>− <Money minor={cashback.cashback_minor} /></> : <Money minor={0} />}</dd>
            </div>
            <div>
              <dt className="text-xs text-text-muted">Net direct costs</dt>
              <dd className="font-display text-base font-semibold text-white" data-testid="breakdown-net"><Money minor={cashback.net_minor} /></dd>
            </div>
          </dl>
          {cashback.exceeds ? (
            <p className="rounded-glass-sm border border-warning/40 bg-warning/10 p-3 text-xs text-warning" role="status" data-testid="cashback-exceeds">
              The cashback received is more than the purchase costs recorded. The net cost is shown as the purchase costs minus the cashback, never below zero: check the entries.
            </p>
          ) : null}
        </>
      ) : null}
      {paidNow ? (
        <dl className="rounded-glass-sm border border-border bg-black/20 p-3 text-sm" data-testid="paid-now-bar">
          <div>
            <dt className="text-xs text-text-muted">Amount paid now</dt>
            <dd className="font-display text-base font-semibold text-white" data-testid="paid-now-total"><Money minor={paidNow.total_minor} /></dd>
          </div>
        </dl>
      ) : null}
      {view.can_edit ? (
        <>
          <SimpleCostForm orderId={view.order_id} entryId={entryId} entries={view.entries.length + (cashback?.entries.length ?? 0) + (paidNow?.entries.length ?? 0)} allowPaidNow={paidNow !== null && paidNow.can_edit} />
          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border pt-4">
            <p className="text-xs text-text-muted">{complete ? "Costs declared complete: the profit is final." : "Declare the costs complete once every cost of this order is entered."}</p>
            <CostsCompleteForm orderId={view.order_id} complete={complete} blockedReason={blocked} />
          </div>
        </>
      ) : (
        <p className="text-xs text-text-muted">Your role can read the costs but not change them.</p>
      )}
      {cashback && cashback.entries.length > 0 ? (
        <details className="border-t border-border pt-3" data-testid="cashback-history">
          <summary className="cursor-pointer text-xs font-semibold text-text-secondary">Cashback history ({cashback.entries.length})</summary>
          <ol className="mt-3 flex flex-col gap-2">
            {cashback.entries.map((k) => (
              <li key={k.id} className="rounded-glass-sm border border-border bg-white/[0.02] p-2.5 text-xs" data-status={k.status}>
                <span className="text-text-muted">
                  {k.by ?? "System"} · {formatWhen(k.created_at)}
                </span>
                <p className={`mt-1 ${k.status === "voided" ? "text-text-muted line-through" : "text-text-secondary"}`}>
                  {k.vendor}: {k.description} · {formatQar(k.amount_minor)} received
                </p>
                {k.status === "voided" ? (
                  <p className="mt-1 text-text-muted">
                    Removed by {k.voided_by ?? "the owner"}
                    {k.voided_at ? ` · ${formatWhen(k.voided_at)}` : ""}
                  </p>
                ) : null}
              </li>
            ))}
          </ol>
        </details>
      ) : null}
      <details className="border-t border-border pt-3" data-testid="cost-history">
        <summary className="cursor-pointer text-xs font-semibold text-text-secondary">Cost history ({view.revisions.length})</summary>
        <ol className="mt-3 flex flex-col gap-2">
          {view.revisions.map((rev) => (
            <li key={rev.id} className="rounded-glass-sm border border-border bg-white/[0.02] p-2.5 text-xs">
              <span className="text-text-muted">{rev.by ?? "System"} · {formatWhen(rev.at)}</span>
              {describeRevision(rev).map((line) => (
                <p key={line} className="mt-1 text-text-secondary">{line}</p>
              ))}
              {rev.reason ? <p className="mt-1 text-text-muted">Reason: {rev.reason}</p> : null}
            </li>
          ))}
        </ol>
      </details>
    </div>
  );
}

export function PaymentsPanel({ order, payLater, canRecord, canReverse, idempotencyKey }: {
  order: OrderDetail;
  payLater: PayLaterRow[];
  canRecord: boolean;
  canReverse: boolean;
  idempotencyKey: string;
}) {
  const payments = order.payments ?? [];
  type Row = { id: string; type: string; receipt?: string | null; method: string; amountMinor: number; kind: "payment" | "reversal" | "paylater"; reversed: boolean };
  const rows: Row[] = [
    ...payments.map((p) => ({ id: p.id, receipt: p.receipt_number, type: p.entry_type === "payment" ? paymentTypeLabel(p.purpose) : "Reversal", method: paymentMethodLabel(p.method), amountMinor: p.amount_minor, kind: (p.entry_type === "payment" ? "payment" : "reversal") as Row["kind"], reversed: p.reversed })),
    ...payLater.map((l) => ({ id: l.id, type: "PayLater", method: paymentMethodLabel(l.method), amountMinor: l.amount_minor, kind: "paylater" as const, reversed: false })),
  ];
  return (
    <div className="glass glass-flat flex flex-col gap-4 p-4 sm:p-5" data-testid="payments-section">
      <DataTable
        rows={rows}
        rowKey={(r) => r.id}
        empty="No payment has been recorded for this order."
        columns={[
          {
            key: "type",
            header: "Payment type",
            cell: (r) => (
              <span className="flex flex-wrap items-center gap-2">
                {r.type}
                {r.receipt ? <span className="font-mono text-[11px] text-text-muted">{r.receipt}</span> : null}
                {r.kind === "paylater" ? <Badge tone="paused">Awaiting settlement</Badge> : null}
                {r.reversed ? <Badge tone="cancelled">Reversed</Badge> : null}
              </span>
            ),
            primary: true,
          },
          { key: "method", header: "Payment method", cell: (r) => r.method },
          { key: "amount", header: "Amount (QAR)", cell: (r) => <Money minor={r.amountMinor} />, align: "right" },
          {
            key: "reverse",
            header: "",
            cell: (r) =>
              r.kind === "payment" && !r.reversed && canReverse ? (
                <ConfirmRemove
                  action="payment"
                  label="Reverse"
                  title={`Reverse this ${formatQar(r.amountMinor)} payment?`}
                  consequence="The balance due goes back up. The original entry stays in the history and an opposite entry is added."
                  confirmLabel="Reverse"
                  fields={{ order_id: order.id, payment_id: r.id }}
                />
              ) : null,
            align: "right",
          },
        ]}
      />
      {canRecord ? <SimplePaymentForm orderId={order.id} idempotencyKey={idempotencyKey} expectedPaidMinor={order.amount_paid_minor} /> : null}
    </div>
  );
}
