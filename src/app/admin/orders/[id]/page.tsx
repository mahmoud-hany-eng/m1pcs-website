import { randomUUID } from "node:crypto";
import Link from "next/link";
import { AdminShell } from "@/components/admin/AdminShell";
import { AdminMissing } from "@/components/admin/Missing";
import { Badge, DataTable, Money, Section, StatusBadge } from "@/components/admin/ui";
import {
  AdoptWorkflowForm,
  FulfillmentTypeForm,
  RetractTrackingForm,
  TrackingCorrectionForm,
  TrackingForm,
  TransitionForm,
} from "@/components/admin/forms";
import { CompletionBanner } from "@/components/admin/finance";
import { CostsPanel, OrderSummaryCards, PaymentsPanel } from "@/components/admin/order-sections";
import { AddPackageButton, DeletePackageButton, MoneySections, PackageUpdateCompactForm, TestOrderToggle } from "@/components/admin/simple-forms";
import { orderTypeLabel } from "@/lib/staff/simplify";
import { CompleteServiceForm } from "@/components/admin/service-forms";
import { HistoricalOrderNote, HistoricalOrderPanel } from "@/components/admin/historical-review";
import { OrderRefundBadge, OrderRefundsSection } from "@/components/admin/refund-panels";
import { AssignReferenceForm } from "@/components/admin/reference-form";
import { Notice } from "@/components/account/ui";
import { WorkflowTimeline } from "@/components/workflow/WorkflowTimeline";
import { PackageTimelines, type PackageStaffExtras } from "@/components/workflow/PackageTimelines";
import { PackageSelectionProvider } from "@/components/workflow/package-selection";
import { fulfillmentLabel } from "@/lib/workflow/labels";
import { orderStatement } from "@/lib/platform/pricing";
import { buildPackageNodes, buildWorkflowTimeline, type PackageInput } from "@/lib/workflow/timeline";
import { UNSTAGED_STATUSES } from "@/lib/workflow/journey";
import { packageStatusLabel } from "@/lib/platform/packages";
import { formatDay, formatWhen, percentLabel } from "@/lib/staff/format";
import { StaffOperationError } from "@/lib/staff/gateway";
import { isUuid } from "@/lib/staff/validation";
import { requireStaff } from "@/lib/staff/session";
import { settle } from "@/lib/staff/settle";
import type { OrderDetail } from "@/lib/staff/types";

export default async function OrderPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const { staff, api, can } = await requireStaff(`/admin/orders/${isUuid(id) ? id : ""}`);
  if (!isUuid(id) || !can("orders.read")) return <AdminMissing active="orders" email={staff.email} can={can} />;
  let order: OrderDetail;
  try {
    order = await api.getOrder(id);
  } catch (error) {
    if (error instanceof StaffOperationError) return <AdminMissing active="orders" email={staff.email} can={can} />;
    throw error;
  }
  // The completion date is shown to anyone who can read orders; the private costs only to a person who may read finance (the database refuses the rest).
  const [completion, costs, origin, refunds] = await Promise.all([
    settle(() => api.orderCompletion(id)),
    can("finance.read") ? settle(() => api.orderCosts(id)) : null,
    // A historical WhatsApp order (a purchase made before the website existed) has no tracking, no deposit step and no payment records: the page says so instead of showing empty ones.
    settle(() => api.orderOrigin(id)),
    // Refunds (owner only: refunds.read). A failure here never hides the order.
    can("refunds.read") ? settle(() => api.orderRefunds(id)) : null,
  ]);
  const historical = origin.ok && origin.value.origin === "historical_import";
  // Packages (one tracking record each), the vendor of each cost, and the PayLater approvals (not money received). A failure of any never hides the order.
  const [packagesResult, labelsResult, vendorsResult, payLaterResult, cashbackResult, paidNowResult, testMarkResult] = await Promise.all([
    historical ? null : settle(() => api.orderPackages(id)),
    // The owner's own "Package contents" notes. A failure only leaves the labels out; the packages themselves are untouched.
    historical ? null : settle(() => api.orderPackageLabels(id)),
    can("finance.read") ? settle(() => api.orderCostVendors(id)) : null,
    can("payments.read") ? settle(() => api.orderPayLater(id)) : null,
    // Cashback received (a separate credit that nets into the direct costs). A failure never hides the order; the costs then show without it.
    can("finance.read") ? settle(() => api.orderCashback(id)) : null,
    // The owner's private "Amount paid now" tracker. Only read for a person with finance access (the database checks again); nothing else on the page uses it.
    can("finance.read") ? settle(() => api.orderPaidNow(id)) : null,
    // DEV test database only: whether the owner can designate this order as a test order (the database answers false everywhere else)
    can("records.delete") ? settle(() => api.orderTestMark(id)) : null,
  ]);
  const testMark = testMarkResult?.ok ? testMarkResult.value : null;
  const labels = labelsResult?.ok ? labelsResult.value : {};
  const packages = (packagesResult?.ok ? packagesResult.value.packages : []).map((p) => ({ ...p, contents: labels[p.id] ?? null }));
  const vendors = vendorsResult?.ok ? vendorsResult.value : {};
  const payLater = payLaterResult?.ok ? payLaterResult.value : [];
  const cashback = cashbackResult?.ok ? cashbackResult.value : null;
  const paidNow = paidNowResult?.ok ? paidNowResult.value : null;
  // PLAT-0031: a one-time service has no packages, tracking, delivery, deposit step or fulfilment branch.
  const isService = packagesResult?.ok ? packagesResult.value.order_type === "service" : false;
  const owedMinor = Math.max(0, order.total_minor - (order.discount_minor ?? 0) - (order.loyalty_credit_minor ?? 0) - order.amount_paid_minor);
  const statusLabel = isService ? (order.status === "delivered" ? "Completed" : order.status === "cancelled" ? "Cancelled" : "Open service") : order.status_label;
  const historicalInfo = historical && can("import.manage") ? await settle(() => api.histOrderInfo(id)) : null;
  const historicalPayments = historical && can("import.manage") ? await settle(() => api.histPayments(id)) : null;
  const fixed = order.deposit_fixed_at !== null;
  const payments = order.payments;
  // A discount or redeemed points make the amount payable differ from the order total (the gross value, which never changes).
  const adjusted = (order.discount_minor ?? 0) > 0 || (order.loyalty_credit_minor ?? 0) > 0;
  const statement = orderStatement(order);
  // The staff dashboard and the customer tracker draw the SAME model (src/lib/workflow/timeline.ts) from the same stage data.
  // An earlier database that has not been given the stage data yet returns no stages: the page then shows the flat list it always did.
  // The journey of the current workflow starts at "Awaiting deposit": the "Order received" status before it is a state, not a step (the same rule as the customer's page).
  const stages = (order.stages ?? []).filter((stage) => !((order.workflow_version ?? 1) >= 2 && UNSTAGED_STATUSES.includes(stage.code)));
  const onCurrentWorkflow = (order.workflow_version ?? 1) >= 2 && stages.length > 0;
  // The packages' own shipment events, worded for the timeline. They are nested in the Live Tracking stage of an order on the current workflow.
  const packageInputs: PackageInput[] = packages.map((p) => ({
    id: p.id,
    position: p.position,
    trackingNumber: p.tracking_number,
    carrier: p.carrier,
    shared: p.share_tracking ?? true,
    statusLabel: packageStatusLabel(p.status),
    contents: p.contents ?? null,
    events: p.events.map((e) => ({ id: e.id, title: packageStatusLabel(e.status), message: e.message, location: e.location, created_at: e.created_at, kind: e.kind, by: e.by })),
  }));
  const timeline = stages.length > 0
    ? buildWorkflowTimeline({
        stages,
        status: { code: order.status, label: order.status_label, isTerminal: order.status_is_terminal === true },
        stoppedAt: order.held_from ?? null,
        events: order.tracking,
        includeRetracted: true,
        packages: onCurrentWorkflow ? packageInputs : [],
      })
    : null;
  const packageChoices = packages.map((p) => ({ id: p.id, position: p.position, share: p.share_tracking ?? true, trackingNumber: p.tracking_number, carrier: p.carrier, status: p.status, contents: p.contents ?? null }));
  const notArrived = packages.filter((p) => !["arrived_in_qatar", "out_for_delivery", "delivered"].includes(p.status)).length;
  const phase = order.tracking_phase ?? null;
  const type = order.fulfillment_type ?? null;
  const correctable = order.tracking.filter((event) => !event.retracted && event.event_kind !== "correction").map((event) => ({ id: event.id, title: event.title }));
  const canPublish = can("tracking.publish");
  // The "+" button after the package tabs and "Delete package" under the selected one: only where a package can be added now (the same condition the old bottom button had).
  const canEditPackages = canPublish && order.status !== "cancelled" && (phase === "live" || phase === null);
  const packageExtras: PackageStaffExtras | undefined = canEditPackages
    ? {
        afterTabs: <AddPackageButton orderId={order.id} />,
        panelExtras: (pack) => <DeletePackageButton orderId={order.id} packageId={pack.id} position={pack.position} total={packages.length} contents={pack.contents} />,
      }
    : undefined;
  // The shipment-update form of an order that has packages: while the order is in Live Tracking it adds an event to the chosen package and never changes the order's status.
  const packageFooter = packages.length === 0 ? null : phase === "live" || phase === null ? (
    order.status === "cancelled" ? (
      <p className="text-sm text-text-muted" data-testid="tracking-closed">This order was cancelled. No further tracking updates can be added.</p>
    ) : canPublish ? (
      <PackageUpdateCompactForm orderId={order.id} packages={packageChoices} mode="live" />
    ) : (
      <p className="text-sm text-text-muted">Your role cannot publish tracking updates.</p>
    )
  ) : phase === "not_started" ? (
    <p className="text-sm text-text-muted" data-testid="tracking-closed">Tracking updates open when the order reaches Live Tracking. None can be added before then.</p>
  ) : phase === "cancelled" ? (
    <p className="text-sm text-text-muted" data-testid="tracking-closed">This order was cancelled. No further tracking updates can be added.</p>
  ) : (
    <div className="flex flex-col gap-4">
      <p className="text-sm text-text-muted" data-testid="tracking-closed">
        {phase === "paused" ? "This order is on hold, so tracking updates wait until it returns to Live Tracking. " : "Live Tracking has ended for this order, so its shipment history is read-only. "}
        Adding to it now is a correction, made by the owner with a reason.
      </p>
      {can("tracking.correct") ? <PackageUpdateCompactForm orderId={order.id} packages={packageChoices} mode="correction" /> : null}
    </div>
  );
  const trackingFooter = packages.length > 0 ? packageFooter : !onCurrentWorkflow ? null : phase === "live" ? (
    can("tracking.publish") ? <TrackingForm orderId={order.id} /> : <p className="text-sm text-text-muted">Your role cannot publish tracking updates.</p>
  ) : phase === "not_started" ? (
    <p className="text-sm text-text-muted" data-testid="tracking-closed">Tracking updates open when the order reaches Live tracking. None can be published before then.</p>
  ) : phase === "cancelled" ? (
    <p className="text-sm text-text-muted" data-testid="tracking-closed">This order was cancelled. No further tracking updates can be added.</p>
  ) : (
    <div className="flex flex-col gap-4">
      <p className="text-sm text-text-muted" data-testid="tracking-closed">
        {phase === "paused" ? "This order is on hold, so tracking updates wait until it returns to Live tracking. " : "Live tracking has ended for this order, so the history is read-only. "}
        Adding to it now is a correction, made by the owner with a reason.
      </p>
      {can("tracking.correct") ? <TrackingCorrectionForm orderId={order.id} corrects={correctable} /> : null}
    </div>
  );
  const recovered = refunds?.ok ? (refunds.value.financials?.recovered_costs_minor ?? 0) : 0;
  const refundedMinor = refunds?.ok ? refunds.value.eligibility.confirmed_minor : 0;
  const description = order.items[0]?.description ?? "";
  const canTransition = can("orders.transition") && !historical;
  return (
    <AdminShell
      active="orders"
      email={staff.email}
      can={can}
      title={order.order_ref}
      description={historical && origin.ok ? `${order.customer.full_name} · completed ${formatDay(origin.value.order_date)} · Historical WhatsApp order` : `${order.customer.full_name} · placed ${formatDay(order.created_at)}`}
      previewLabel={process.env.CUSTOMER_ACCOUNTS_PREVIEW_LABEL?.slice(0, 160) ?? null}
      actions={
        <div className="flex flex-wrap items-center gap-2">
          {historical ? <Badge tone="neutral">Historical WhatsApp order</Badge> : null}
          {testMark?.marked ? <Badge tone="paused">Test order</Badge> : null}
          <StatusBadge code={order.status} label={statusLabel} />
          {refunds?.ok ? <OrderRefundBadge status={refunds.value.eligibility.refund_status} /> : null}
          {refunds?.ok && can("refunds.manage") && refunds.value.eligibility.eligible ? (
            <Link href={`/admin/orders/${order.id}/refund`} className="btn-sheen btn-red inline-flex min-h-[2.75rem] items-center justify-center rounded-full px-5 text-sm font-semibold" data-testid="issue-refund-button">
              Issue refund
            </Link>
          ) : null}
        </div>
      }
    >
      <section className="glass glass-flat grid gap-4 p-4 sm:p-5 lg:grid-cols-[1.2fr_1fr]" aria-label="Order summary" data-testid="order-summary">
        <div className="flex min-w-0 flex-col gap-1.5">
          <p className="text-[11px] font-semibold uppercase tracking-[0.16em] text-text-muted">{orderTypeLabel(packagesResult?.ok ? packagesResult.value.order_type : null)}</p>
          <p className="break-words text-base font-semibold text-white" data-testid="order-description">{description || "—"}</p>
          <p className="text-sm text-text-secondary">
            <Link href={`/admin/customers/${order.customer.id}`} className="text-accent hover:underline">{order.customer.full_name}</Link>
            {order.customer.phone ? ` · ${order.customer.phone}` : ""}
            {order.customer.email ? ` · ${order.customer.email}` : ""}
          </p>
        </div>
        {canTransition ? (
          <div className="min-w-0" data-testid="status-actions">
            <TransitionForm orderId={order.id} next={order.next_statuses} packageGuard={onCurrentWorkflow && order.status === "live_tracking" && packages.length > 0 ? { notArrived, canOverride: can("tracking.correct") } : null} />
          </div>
        ) : null}
      </section>

      {testMark?.available ? <TestOrderToggle orderId={order.id} marked={testMark.marked} /> : null}

      {historical ? null : (
        <OrderSummaryCards order={order} costs={costs?.ok ? costs.value : null} cashback={cashback} refundedMinor={refundedMinor} recoveredMinor={recovered} payLaterMinor={payLater.reduce((n, l) => n + l.amount_minor, 0)} />
      )}
      {costs && !costs.ok ? <Notice tone="error">{costs.error} The order costs could not be loaded. Nothing was changed.</Notice> : null}

      {isService ? (
        <Section title="Service">
          {order.status === "pending_confirmation" ? (
            can("orders.transition") ? <CompleteServiceForm orderId={order.id} owedMinor={owedMinor} canTakePayment={can("payments.record")} /> : <p className="text-sm text-text-muted">Your role cannot complete orders.</p>
          ) : (
            <p className="text-sm text-text-secondary" data-testid="service-state">{order.status === "delivered" ? "This service is completed." : "This service was cancelled."} {owedMinor > 0 && order.status === "delivered" ? "An amount is still owed." : ""}</p>
          )}
        </Section>
      ) : null}

      {historical || isService ? null : (
        <Section title={onCurrentWorkflow ? "Order progress" : "Package tracking"} aside={onCurrentWorkflow || packages.length > 0 ? undefined : <Badge tone="paused">Earlier workflow</Badge>}>
          <PackageSelectionProvider initialId={packages[0]?.id ?? null}>
          {timeline && (onCurrentWorkflow || packages.length === 0) ? (
            <div className="flex flex-col gap-5" data-testid="legacy-tracking">
              {packages.length === 0 ? (
                <p className="flex flex-wrap items-center gap-2 text-xs text-text-muted">
                  Package 1 of 1 · the order&apos;s earlier tracking, as it was recorded. {onCurrentWorkflow ? null : <Badge tone="paused">Earlier workflow</Badge>}
                </p>
              ) : null}
              <WorkflowTimeline
                timeline={timeline}
                formatTime={formatWhen}
                audience="staff"
                updateExtras={onCurrentWorkflow && can("tracking.publish") ? (node) => <RetractTrackingForm orderId={order.id} eventId={node.id} /> : undefined}
                trackingFooter={trackingFooter}
                packageExtras={packageExtras}
                branchNote={
                  onCurrentWorkflow && type === null ? (
                    <p className="rounded-glass-sm border border-warning/40 bg-warning/10 p-3 text-sm text-warning" data-testid="branch-note">
                      The steps after “Carrier delivering order to M1” depend on the fulfilment type (Custom PC build or Parts only). It has not been chosen yet. Choose it under More.
                    </p>
                  ) : null
                }
              />
              {onCurrentWorkflow ? null : (
                <div data-testid="flat-tracking">
                  <h3 className="mb-3 font-display text-base font-semibold text-white">Tracking updates shown to the customer</h3>
                  {order.tracking.length === 0 ? (
                    <p className="text-sm text-text-muted">No update has been published yet.</p>
                  ) : (
                    <ol className="flex flex-col gap-3">
                      {order.tracking.map((event) => (
                        <li key={event.id} className="rounded-glass-sm border border-border bg-white/[0.025] p-3.5">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <p className={`text-sm font-semibold ${event.retracted ? "text-text-muted line-through" : "text-white"}`}>{event.title}</p>
                            <span className="text-xs text-text-muted">{formatWhen(event.occurred_at ?? event.published_at)}</span>
                          </div>
                          {event.location ? <p className="mt-1 text-xs text-text-secondary">Location: {event.location}</p> : null}
                          {event.message ? <p className="mt-1 text-sm text-text-secondary">{event.message}</p> : null}
                          {event.retracted ? <p className="mt-2 text-xs text-warning">Withdrawn{event.retraction_reason ? `: ${event.retraction_reason}` : ""}. The customer no longer sees it.</p> : null}
                          {!event.retracted && can("tracking.publish") ? (
                            <div className="mt-2">
                              <RetractTrackingForm orderId={order.id} eventId={event.id} />
                            </div>
                          ) : null}
                        </li>
                      ))}
                    </ol>
                  )}
                  {can("tracking.publish") ? (
                    <div className="mt-5 border-t border-border pt-5">
                      <TrackingForm orderId={order.id} />
                    </div>
                  ) : null}
                </div>
              )}
            </div>
          ) : packages.length > 0 ? (
            <div className="flex flex-col gap-4" data-testid="package-tracking">
              <PackageTimelines packages={packageInputs.map(buildPackageNodes)} formatTime={formatWhen} audience="staff" extras={packageExtras} />
              <div className="border-t border-border pt-4">{packageFooter}</div>
            </div>
          ) : (
            <p className="text-sm text-text-muted">No tracking has been recorded for this order.</p>
          )}
          </PackageSelectionProvider>
        </Section>
      )}

      {historical ? null : (
        <MoneySections
          costs={costs?.ok ? <CostsPanel view={costs.value} vendors={vendors} cashback={cashback} paidNow={paidNow} entryId={randomUUID()} /> : null}
          payments={payments !== undefined ? <PaymentsPanel order={order} payLater={payLater} canRecord={can("payments.record")} canReverse={can("payments.reverse")} idempotencyKey={randomUUID()} /> : null}
        />
      )}

      <details className="glass glass-flat p-4 sm:p-5" data-testid="more-details">
        <summary className="cursor-pointer text-sm font-semibold text-white">More: refunds, completion, items, history</summary>
        <div className="mt-5 flex flex-col gap-6">
          {can("references.manage") && !/^\d{2}1\d{3,}$/.test(order.order_ref) ? <AssignReferenceForm orderId={order.id} currentRef={order.order_ref} /> : null}
          {completion.ok ? <CompletionBanner completion={completion.value} orderId={order.id} /> : <Notice tone="error">{completion.error} The completion date could not be loaded.</Notice>}
          {historical && origin.ok ? (
            historicalInfo?.ok && historicalInfo.value ? <HistoricalOrderPanel info={historicalInfo.value} orderId={order.id} netMinor={order.net_payable_minor ?? order.total_minor} payments={historicalPayments?.ok ? historicalPayments.value : null} /> : <HistoricalOrderNote completedIso={origin.value.order_date} />
          ) : null}
          {historicalInfo && !historicalInfo.ok ? <Notice tone="error">{historicalInfo.error} The import details could not be loaded.</Notice> : null}
          {refunds?.ok ? <OrderRefundsSection data={refunds.value} orderId={order.id} canManage={can("refunds.manage")} /> : refunds ? <Notice tone="error">{refunds.error} The refunds could not be loaded.</Notice> : null}
          {onCurrentWorkflow && !historical && !isService ? (
            <Section title="Fulfilment type">
              {can("orders.transition") ? <FulfillmentTypeForm orderId={order.id} current={type} locked={order.fulfillment_locked === true || order.status === "cancelled"} /> : <p className="text-sm text-text-secondary">{fulfillmentLabel(type)}</p>}
            </Section>
          ) : null}
          {order.adoption_options && order.adoption_options.length > 0 && can("orders.adopt") && !historical && !isService ? (
            <Section title="Move to the current workflow">
              <AdoptWorkflowForm orderId={order.id} options={order.adoption_options} />
            </Section>
          ) : null}
          <Section title="Items">
            <DataTable
              rows={order.items}
              rowKey={(i) => String(i.position)}
              empty="No items."
              columns={[
                { key: "desc", header: "Item", cell: (i) => i.description, primary: true },
                { key: "qty", header: "Qty", cell: (i) => i.quantity, align: "right" },
                { key: "line", header: "Line total", cell: (i) => <Money minor={i.line_total_minor} />, align: "right" },
              ]}
            />
          </Section>
          {adjusted ? (
            <Section title="Price breakdown">
              <dl className="flex flex-col divide-y divide-white/10 text-sm" data-testid="price-breakdown">
                {statement.map((line) => (
                  <div key={line.key} className={`flex items-baseline justify-between gap-4 py-2 ${line.emphasis ? "font-semibold text-white" : "text-text-secondary"}`}>
                    <dt className="min-w-0">{line.label}{line.note ? <span className="block text-xs font-normal text-text-muted">{line.note}</span> : null}</dt>
                    <dd className="shrink-0 tabular-nums text-white" data-testid={`price-${line.key}`}><Money minor={line.amountMinor} /></dd>
                  </div>
                ))}
              </dl>
              {order.discount_record ? (
                <p className="mt-3 text-xs text-text-muted" data-testid="discount-record">
                  Discount {order.discount_record.mode === "percent" && order.discount_record.percent_bps !== null ? `of ${percentLabel(order.discount_record.percent_bps)} ` : ""}authorized by{" "}
                  <span className="text-text-secondary">{order.discount_record.authorized_by ?? "the owner"}</span> on {formatWhen(order.discount_record.authorized_at)}. Reason: {order.discount_record.reason}
                </p>
              ) : null}
              {order.redemption_record ? (
                <p className="mt-2 text-xs text-text-muted" data-testid="redemption-record">
                  {order.redemption_record.points.toLocaleString("en-US")} loyalty points redeemed when the order was created.{" "}
                  {order.redemption_record.returned ? "The order was cancelled and the points were returned to the customer." : "They are returned to the customer if the order is cancelled."}
                </p>
              ) : null}
              <p className="mt-2 text-xs text-text-muted">
                The original order total sets the rate. The deposit is calculated on the total after discount. After the deposit,{" "}
                <span className="text-text-secondary"><Money minor={order.cash_balance_after_deposit_minor ?? 0} /></span> is still to pay in cash or Fawran.
              </p>
            </Section>
          ) : null}
          {historical || isService ? null : (
            <Section title="Deposit">
              <p className="text-sm text-text-secondary">
                {fixed ? <>Recommended deposit <span className="font-semibold text-white"><Money minor={order.deposit_required_minor} /></span>{order.deposit_rate_bps !== null ? ` (${percentLabel(order.deposit_rate_bps)} of the total after discount, rate set by the original total)` : ""}.</> : <>Recommended deposit (provisional): <span className="font-semibold text-white"><Money minor={order.deposit_required_minor} /></span>, fixed when the order is confirmed.</>}{" "}
                {order.deposit_received ? <Badge tone="done">Deposit received</Badge> : order.amount_paid_minor > 0 ? <Badge tone="paused">Deposit partly received</Badge> : <Badge tone="paused">Deposit not received yet</Badge>}
              </p>
              {order.amount_paid_minor > 0 && order.amount_paid_minor < order.deposit_required_minor && order.status !== "cancelled" ? (
                <p className="mt-1.5 text-xs text-text-muted" data-testid="deposit-shortfall-note">
                  Received <Money minor={order.amount_paid_minor} />, <Money minor={order.deposit_required_minor - order.amount_paid_minor} /> below the recommended deposit. This does not stop you confirming the deposit and moving the order on;
                  the remaining balance follows what was actually received.
                </p>
              ) : null}
            </Section>
          )}
          {isService ? null : (
            <Section title="Delivery">
              <p className="text-sm text-text-secondary">{order.delivery_method ? order.delivery_method : "Not decided"}{order.delivery_address ? ` · ${order.delivery_address}` : ""}</p>
            </Section>
          )}
          {historical ? null : (
            <Section title="Status history">
              <DataTable
                rows={order.history}
                rowKey={(h) => `${h.at}-${h.to_status}`}
                empty="No history."
                columns={[
                  { key: "to", header: "Status", cell: (h) => h.to_status.replace(/_/g, " "), primary: true },
                  { key: "at", header: "When", cell: (h) => formatWhen(h.at) },
                  { key: "by", header: "By", cell: (h) => h.by ?? "—" },
                  { key: "reason", header: "Reason", cell: (h) => h.reason ?? "—" },
                ]}
              />
            </Section>
          )}
        </div>
      </details>
    </AdminShell>
  );
}
