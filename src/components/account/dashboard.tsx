/**
 * Dashboard sections. Server components that draw display text from the view models; they contain no price, status,
 * rule or customer data of their own.
 */
import Link from "next/link";
import type {
  LoyaltyView,
  OrderItemView,
  OrderSummaryView,
  PaymentView,
  RefundSummaryView,
  TimelineEntryView,
} from "@/lib/accounts/shared/view-models";
import { ProgressSteps, StatusPill } from "./ui";

export function OrderCard({ order }: { order: OrderSummaryView }) {
  return (
    <article className="glass glass-flat glass-interactive relative flex cursor-pointer flex-col gap-4 p-5 focus-within:ring-2 focus-within:ring-accent sm:p-6" data-testid="order-card">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          {/* The order's link covers the whole card (a stretched link): one link, so nothing is nested inside another link or button. */}
          <h3 className="font-display text-lg font-semibold text-white">
            <Link href={order.href} aria-label={`Open order ${order.ref}`} className="after:absolute after:inset-0 after:content-[''] focus-visible:outline-none" data-testid="order-card-link">Order {order.ref}</Link>
          </h3>
          <p className="text-sm text-text-muted">
            {order.dateLabel} {order.placedOn}
            {order.isHistorical ? " · Historical WhatsApp order" : ""}
          </p>
        </div>
        <StatusPill status={order.status} />
      </div>
      {/* A historical WhatsApp order has no tracking stages to show: it is shown as completed, never as a journey that did not happen on this system. */}
      {order.isHistorical || order.isService ? null : <ProgressSteps status={order.status} />}
      <dl className="grid grid-cols-3 gap-3 text-sm">
        <div>
          <dt className="text-text-muted">{order.adjusted ? "Total payable" : "Total"}</dt>
          <dd className="font-semibold text-white">{order.adjusted ? order.netPayable : order.total}</dd>
        </div>
        <div>
          <dt className="text-text-muted">Paid</dt>
          <dd className="font-semibold text-white">{order.paid}</dd>
        </div>
        <div>
          <dt className="text-text-muted">Balance</dt>
          <dd className={`font-semibold ${order.fullyPaid ? "text-success" : "text-white"}`}>{order.fullyPaid ? "Paid in full" : order.balanceDue}</dd>
        </div>
      </dl>
      {order.depositOutstanding ? <p className="text-sm text-warning">Recommended deposit still to pay: {order.depositOutstanding}</p> : null}
    </article>
  );
}

export function MoneySummary({ order }: { order: OrderSummaryView }) {
  // An order with a discount or redeemed points is shown as a STATEMENT: the order value, what was taken off and why it is not a payment,
  // what is payable, what has been received and what is left. The deposit is calculated on the total after the discount.
  if (order.adjusted) {
    return (
      <div className="flex flex-col gap-4" data-testid="order-statement">
        <dl className="flex flex-col divide-y divide-border text-sm">
          {order.statement.map((line) => (
            <div key={line.key} className="flex items-baseline justify-between gap-4 py-2.5 first:pt-0 last:pb-0">
              <dt className={`min-w-0 ${line.emphasis ? "font-semibold text-white" : "text-text-secondary"}`}>
                {line.label}
                {line.note ? <span className="block text-xs font-normal text-text-muted">{line.note}</span> : null}
              </dt>
              <dd className={`shrink-0 tabular-nums ${line.emphasis ? "font-display text-lg font-semibold text-white" : "text-white"} ${line.key === "balance" && order.fullyPaid ? "!text-success" : ""}`} data-testid={`statement-${line.key}`}>
                {line.key === "balance" && order.fullyPaid ? "Paid in full" : line.amount}
              </dd>
            </div>
          ))}
        </dl>
        <p className="text-sm text-text-secondary" data-testid="statement-deposit">
          Recommended deposit: <span className="font-semibold text-white">{order.depositRequired}</span>. The original order total sets the rate, and the deposit is calculated on the total after the discount. Loyalty credit does not lower it. It is a guide: M1 confirms your deposit by hand, and the remaining balance always follows what you have actually paid.
        </p>
      </div>
    );
  }
  if (order.isHistorical) {
    // A purchase settled on WhatsApp before the website existed: there was no deposit step on this system, so none is shown.
    return (
      <dl className="grid grid-cols-2 gap-x-6 gap-y-3 text-sm sm:grid-cols-3" data-testid="historical-money">
        <div>
          <dt className="text-text-muted">Order total</dt>
          <dd className="mt-0.5 font-display text-lg font-semibold text-white">{order.adjusted ? order.netPayable : order.total}</dd>
        </div>
        <div>
          <dt className="text-text-muted">Paid</dt>
          <dd className="mt-0.5 font-display text-lg font-semibold text-white">{order.paid}</dd>
        </div>
        <div>
          <dt className="text-text-muted">Balance</dt>
          <dd className={`mt-0.5 font-display text-lg font-semibold ${order.fullyPaid ? "text-success" : "text-accent"}`}>{order.fullyPaid ? "Paid in full" : order.balanceDue}</dd>
        </div>
      </dl>
    );
  }
  return (
    <dl className="grid grid-cols-2 gap-x-6 gap-y-3 text-sm sm:grid-cols-4">
      <div>
        <dt className="text-text-muted">Order total</dt>
        <dd className="mt-0.5 font-display text-lg font-semibold text-white">{order.total}</dd>
      </div>
      <div>
        <dt className="text-text-muted">Recommended deposit</dt>
        <dd className="mt-0.5 font-display text-lg font-semibold text-white">{order.depositRequired}</dd>
      </div>
      <div>
        <dt className="text-text-muted">Paid so far</dt>
        <dd className="mt-0.5 font-display text-lg font-semibold text-white">{order.paid}</dd>
      </div>
      <div>
        <dt className="text-text-muted">Remaining balance</dt>
        <dd className={`mt-0.5 font-display text-lg font-semibold ${order.fullyPaid ? "text-success" : "text-accent"}`}>{order.fullyPaid ? "Paid in full" : order.balanceDue}</dd>
      </div>
    </dl>
  );
}

export function ItemsTable({ items }: { items: OrderItemView[] }) {
  if (items.length === 0) return <p className="text-sm text-text-secondary">The items on this order have not been listed yet.</p>;
  return (
    <>
      {/* On a phone each item is a short stacked row, so the price is never off-screen; the table is for wider screens. */}
      <ul className="flex flex-col divide-y divide-border sm:hidden">
        {items.map((item, index) => (
          <li key={`${item.description}-${index}`} className="flex items-start justify-between gap-4 py-3 first:pt-0 last:pb-0">
            <div className="min-w-0">
              <p className="text-sm text-white">{item.description}</p>
              <p className="text-xs text-text-secondary">
                {item.quantity} × {item.unitPrice}
              </p>
            </div>
            <p className="shrink-0 text-sm font-semibold text-white">{item.lineTotal}</p>
          </li>
        ))}
      </ul>
      <div className="hidden overflow-x-auto sm:block">
        <table className="w-full min-w-[28rem] text-left text-sm">
          <thead className="text-xs uppercase tracking-[0.14em] text-text-muted">
            <tr>
              <th className="pb-2 font-semibold">Item</th>
              <th className="pb-2 text-right font-semibold">Qty</th>
              <th className="pb-2 text-right font-semibold">Unit price</th>
              <th className="pb-2 text-right font-semibold">Total</th>
            </tr>
          </thead>
          <tbody>
            {items.map((item, index) => (
              <tr key={`${item.description}-${index}`} className="border-t border-border align-top">
                <td className="py-3 pr-3 text-white">{item.description}</td>
                <td className="py-3 text-right text-text-secondary">{item.quantity}</td>
                <td className="py-3 text-right text-text-secondary">{item.unitPrice}</td>
                <td className="py-3 text-right font-semibold text-white">{item.lineTotal}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}

/** The story of an order, oldest first, with the latest update marked. Updates are written by M1 staff by hand. */
export function Timeline({ entries }: { entries: TimelineEntryView[] }) {
  return (
    <ol className="relative flex flex-col gap-6 border-l border-border-strong pl-6">
      {entries.map((entry) => (
        <li key={entry.id} className="relative">
          <span
            aria-hidden="true"
            className={`absolute -left-[1.95rem] top-1.5 h-3 w-3 rounded-full border-2 border-background ${
              entry.isLatest ? "bg-primary shadow-[0_0_12px_rgb(231_50_37/0.85)]" : "bg-border-strong"
            }`}
          />
          <div className="flex flex-wrap items-baseline justify-between gap-x-4">
            <h3 className="font-display text-base font-semibold text-white">{entry.title}</h3>
            <time className="text-xs text-text-muted">{entry.when}</time>
          </div>
          {entry.message ? <p className="mt-1 text-sm text-text-secondary">{entry.message}</p> : null}
          {entry.statusLabel ? <p className="mt-1 text-xs text-accent">Stage: {entry.statusLabel}</p> : null}
        </li>
      ))}
    </ol>
  );
}

export function PaymentList({ payments }: { payments: PaymentView[] }) {
  return (
    <ul className="flex flex-col divide-y divide-border">
      {payments.map((payment) => (
        <li key={payment.id} className="flex flex-wrap items-center justify-between gap-3 py-3 text-sm first:pt-0 last:pb-0">
          <div>
            <p className="font-semibold capitalize text-white">{payment.title}</p>
            <p className="text-text-muted">
              {payment.when} · {payment.method}
              {payment.receipt ? ` · Receipt ${payment.receipt}` : ""}
            </p>
          </div>
          <p className={`font-display text-base font-semibold ${payment.reducesPaid ? "text-error" : "text-white"}`}>{payment.amount}</p>
        </li>
      ))}
    </ul>
  );
}

/**
 * The refunds of one order, as the customer sees them: what was returned, by which method and on which date, and, for a refund the business has only recorded, a plain
 * statement that the money has not been returned yet. Nothing here is an internal note or a reason: the customer's session cannot read those.
 */
export function RefundList({ summary, orderRef }: { summary: RefundSummaryView; orderRef: string }) {
  return (
    <div className="flex flex-col gap-4" data-testid="customer-refunds">
      <ul className="flex flex-col divide-y divide-border">
        {summary.refunds.map((refund) => (
          <li key={refund.id} className="flex flex-wrap items-center justify-between gap-3 py-3 text-sm first:pt-0 last:pb-0" data-testid="customer-refund">
            <div>
              <p className="font-semibold text-white">
                {refund.scopeLabel} · {refund.ref}
              </p>
              <p className="text-text-muted">
                {refund.returned ? refund.statusLabel : <span className="text-warning">{refund.statusLabel}</span>} · {refund.returned ? "Returned" : "Planned"} {refund.when} · {refund.method}
                {refund.reference ? ` · Reference ${refund.reference}` : ""}
              </p>
              <Link
                href={`/account/orders/${encodeURIComponent(orderRef)}/refunds/${encodeURIComponent(refund.ref)}/receipt`}
                className="mt-1 inline-block text-sm font-semibold text-accent underline-offset-2 hover:underline"
                prefetch={false}
              >
                {refund.returned ? "Download the refund receipt (PDF)" : "Download the refund record (PDF)"}
              </Link>
            </div>
            <p className={`font-display text-base font-semibold ${refund.returned ? "text-white" : "text-text-secondary"}`}>{refund.returned ? `− ${refund.amount}` : refund.amount}</p>
          </li>
        ))}
      </ul>
      <dl className="grid grid-cols-2 gap-3 text-sm sm:grid-cols-3">
        <div>
          <dt className="text-text-muted">Refunded so far</dt>
          <dd className="font-display text-base font-semibold text-white" data-testid="customer-refunded">
            {summary.returned}
          </dd>
        </div>
        {summary.pendingMinor > 0 ? (
          <div>
            <dt className="text-text-muted">Recorded, not returned yet</dt>
            <dd className="font-display text-base font-semibold text-warning" data-testid="customer-refund-pending">
              {summary.pending}
            </dd>
          </div>
        ) : null}
        {summary.net ? (
          <div>
            <dt className="text-text-muted">Your order after refunds</dt>
            <dd className="font-display text-base font-semibold text-white">{summary.net}</dd>
          </div>
        ) : null}
      </dl>
      <p className="text-xs text-text-muted">A refund receipt is a simple record of money returned to you. It is not a tax document.</p>
    </div>
  );
}

export function LoyaltyHistory({ loyalty }: { loyalty: LoyaltyView }) {
  return (
    <ul className="flex flex-col divide-y divide-border">
      {loyalty.entries.map((entry) => (
        <li key={entry.id} className="flex flex-wrap items-center justify-between gap-3 py-3 text-sm first:pt-0 last:pb-0">
          <div>
            <p className="font-semibold text-white">{entry.label}</p>
            <p className="text-text-muted">
              {entry.when} · {entry.description}
            </p>
          </div>
          <div className="text-right">
            <p className={`font-display text-base font-semibold ${entry.points < 0 ? "text-error" : "text-success"}`}>{entry.pointsText}</p>
            <p className="text-xs text-text-muted">Balance {entry.runningBalance}</p>
          </div>
        </li>
      ))}
    </ul>
  );
}
