import Link from "next/link";
import { notFound } from "next/navigation";
import { AccountShell } from "@/components/account/AccountShell";
import { ItemsTable, MoneySummary, PaymentList, RefundList, Timeline } from "@/components/account/dashboard";
import { EmptyState, Panel, ProgressSteps, StatusPill } from "@/components/account/ui";
import { WorkflowTimeline } from "@/components/workflow/WorkflowTimeline";
import { loadAttachments, loadOrderDetail, loadStatuses, loadWorkflowStages } from "@/lib/accounts/server/data";
import { requireLinkedCustomer } from "@/lib/accounts/server/guard";
import { buildItems, buildOrderSummary, buildPayments, buildRefunds, buildTimeline, formatDateTime, isOrderRef } from "@/lib/accounts/shared/view-models";
import { packageStatusLabel } from "@/lib/platform/packages";
import { UNSTAGED_STATUSES } from "@/lib/workflow/journey";
import { buildPackageNodes, buildWorkflowTimeline, stagesForOrder, type PackageInput } from "@/lib/workflow/timeline";
import { PackageTimelines } from "@/components/workflow/PackageTimelines";

/**
 * One order. The reference in the address is only a lookup key: the database returns the order only if it belongs to
 * the signed-in customer, so an order that is someone else's is indistinguishable from one that does not exist.
 */
export default async function OrderDetailPage({ params }: { params: Promise<{ ref: string }> }) {
  const { ref: rawRef } = await params;
  const ref = decodeURIComponent(rawRef);
  const { user, supabase } = await requireLinkedCustomer(isOrderRef(ref) ? `/account/orders/${ref}` : "/account/orders");
  if (!isOrderRef(ref)) notFound();

  const [detail, statuses, stageRows] = await Promise.all([loadOrderDetail(supabase, ref), loadStatuses(supabase), loadWorkflowStages(supabase)]);
  if (!detail) notFound();

  const summary = buildOrderSummary(detail.order, statuses, stageRows);
  const timeline = buildTimeline(detail.events, statuses);
  // An order on the owner-defined workflow is drawn as ONE timeline with the shipment updates nested in Live tracking: the same
  // model the staff dashboard draws. An order on the earlier workflow (or a database without the stage data) keeps the page it always had.
  const stages = stagesForOrder(detail.order, stageRows, statuses, UNSTAGED_STATUSES);
  // The customer's own packages (the database returns only those of their own orders), each with the shipment events staff entered for it. Staff names are not part of this data.
  const packageInputs: PackageInput[] = detail.packages.map(({ pack, events }) => ({
    id: pack.id,
    position: pack.position,
    trackingNumber: pack.shared_tracking_number,
    carrier: pack.shared_carrier,
    statusLabel: packageStatusLabel(pack.status),
    events: events.map((e) => ({ id: e.id, title: packageStatusLabel(e.status), message: e.message, location: e.location, created_at: e.created_at, kind: e.event_kind })),
  }));
  const workflow =
    (detail.order.workflow_version ?? 1) >= 2 && stages.length > 0
      ? buildWorkflowTimeline({
          stages,
          status: { code: summary.status.code, label: summary.status.label, description: summary.status.description, isTerminal: statuses.find((s) => s.code === summary.status.code)?.is_terminal === true },
          events: detail.events,
          packages: packageInputs,
        })
      : null;
  // An order on the earlier workflow that has packages (created before this journey existed) has no nested stage: its packages are shown as their own section, never hidden.
  const loosePackages = workflow ? [] : packageInputs.map(buildPackageNodes);
  const payments = buildPayments(detail.payments);
  const refunds = buildRefunds(detail.refunds, detail.order.net_payable_minor ?? null);
  const items = buildItems(detail.items);
  const latest = timeline.length > 0 ? timeline[timeline.length - 1] : null;

  const files = await loadAttachments(supabase, detail.order.id);
  const description = detail.items[0]?.description ?? "";

  return (
    <AccountShell active="orders" email={user.email} title={`Order ${summary.ref}`} description={`${summary.dateLabel} ${summary.placedOn}${summary.isHistorical ? " · Historical WhatsApp order" : ""}`}>
      <Link href="/account/orders" className="text-sm font-semibold text-accent underline-offset-2 hover:underline">
        ← All orders
      </Link>

      {/* A. The order itself: a compact heading, the description and what was bought. Not a card. */}
      <section aria-label="Order details" className="flex flex-col gap-3" data-testid="order-details">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
          <StatusPill status={summary.status} />
          {description ? <p className="min-w-0 break-words text-base font-semibold text-white" data-testid="order-description">{description}</p> : null}
        </div>
        <ItemsTable items={items} />
      </section>

      {/* B. Payments and balance */}
      <Panel title="Payments and balance">
        <div className="flex flex-col gap-6">
          <MoneySummary order={summary} />
          {summary.depositOutstanding ? (
            <p className="text-sm text-warning">The deposit is not fully paid yet: {summary.depositOutstanding} to go. M1 confirms each payment by hand once it is received.</p>
          ) : null}
          {payments.length > 0 ? (
            <PaymentList payments={payments} />
          ) : summary.isHistorical ? (
            <p className="text-sm text-text-secondary">This purchase was settled before the website existed, so there are no individual payment records to list here.</p>
          ) : (
            <p className="text-sm text-text-secondary">No payment has been recorded on this order yet. A payment appears here only after M1 confirms it was received.</p>
          )}
          {refunds.refunds.length > 0 ? (
            <div className="flex flex-col gap-3 border-t border-border pt-4">
              <h3 className="font-display text-base font-semibold text-white">Refunds</h3>
              <RefundList summary={refunds} orderRef={summary.ref} />
            </div>
          ) : null}
        </div>
      </Panel>

      {/* C. Receipts and attachments: only what staff shared, checked again on every download */}
      <Panel title="Receipts and attachments">
        {files.length === 0 ? (
          <p className="text-sm text-text-secondary" data-testid="attachments-empty">No receipts or documents have been shared on this order yet. They appear here as soon as M1 adds them.</p>
        ) : (
          <ul className="flex flex-col divide-y divide-border/60" data-testid="attachments-list">
            {files.map((f) => (
              <li key={f.id} className="flex flex-wrap items-center justify-between gap-3 py-3 text-sm" data-testid="attachment">
                <span className="min-w-0">
                  <span className="block truncate font-medium text-white" title={f.file_name}>{f.file_name}</span>
                  <span className="text-xs text-text-muted">{ATTACHMENT_KIND[f.category] ?? "Document"} · {formatDateTime(f.uploaded_at)}</span>
                </span>
                <span className="flex shrink-0 gap-2">
                  <a href={`/account/orders/${encodeURIComponent(summary.ref)}/attachments/${f.id}`} target="_blank" rel="noopener noreferrer" className="btn-glass inline-flex min-h-[2.5rem] items-center rounded-full px-4 text-xs font-semibold text-white">View</a>
                  <a href={`/account/orders/${encodeURIComponent(summary.ref)}/attachments/${f.id}?download=1`} download className="btn-sheen btn-red inline-flex min-h-[2.5rem] items-center rounded-full px-4 text-xs font-semibold">Download</a>
                </span>
              </li>
            ))}
          </ul>
        )}
      </Panel>

      {/* D. Order tracking, exactly as it was: the status journey, the nested Live Tracking and the package tabs */}
      {summary.isHistorical ? (
        <Panel title="Order tracking" aside={<StatusPill status={summary.status} />}>
          <p className="text-sm text-text-secondary" data-testid="historical-note">
            You bought this from M1 on WhatsApp, before our website existed. It was completed on {summary.placedOn}. Tracking updates were not recorded for it, and nothing is outstanding.
          </p>
        </Panel>
      ) : (
        <Panel title="Order tracking">
          <div className="flex flex-col gap-4">
            {workflow ? null : <ProgressSteps status={summary.status} />}
            {workflow ? null : <p className="text-sm text-text-secondary">{summary.status.description}</p>}
            {workflow ? <WorkflowTimeline timeline={workflow} formatTime={formatDateTime} audience="customer" /> : null}
            {!workflow && latest ? (
              <div className="glass-subtle rounded-glass-sm p-4">
                <p className="text-xs font-semibold uppercase tracking-[0.18em] text-text-muted">Latest update · {latest.when}</p>
                <p className="mt-1 font-display text-base font-semibold text-white">{latest.title}</p>
                {latest.message ? <p className="mt-1 text-sm text-text-secondary">{latest.message}</p> : null}
              </div>
            ) : null}
            {loosePackages.length > 0 ? (
              <div data-testid="customer-packages">
                <PackageTimelines packages={loosePackages} formatTime={formatDateTime} audience="customer" />
              </div>
            ) : null}
            {workflow ? null : timeline.length > 0 ? (
              <div>
                <h3 className="mb-3 font-display text-base font-semibold text-white">Tracking timeline</h3>
                <Timeline entries={timeline} />
              </div>
            ) : (
              <EmptyState title="No updates yet">
                <p>M1 posts an update here at each important step, such as sourcing, arrival and building. The first one will appear soon.</p>
              </EmptyState>
            )}
          </div>
        </Panel>
      )}
    </AccountShell>
  );
}

const ATTACHMENT_KIND: Record<string, string> = { deposit_receipt: "Deposit receipt", final_receipt: "Final receipt", customer_invoice: "Invoice", warranty: "Warranty document", other: "Document" };
