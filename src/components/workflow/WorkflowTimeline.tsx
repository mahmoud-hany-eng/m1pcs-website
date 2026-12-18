/**
 * The order's main timeline: ONE component drawn for the staff dashboard and for the customer tracker, from the same
 * model (src/lib/workflow/timeline.ts), so the two cannot show different workflows. Completed stages carry a check, the
 * current stage is highlighted, later stages are muted.
 *
 * Live tracking is ONE stage. Its shipment updates are nested inside it, in a vertical timeline of connected dots (a check for
 * each earlier update, a ring and a "Latest" mark for the newest), inside a native <details> element: it expands and collapses
 * with a click or the keyboard, needs no script, and is open while the order is in Live tracking.
 *
 * A server component with no state. Staff-only controls are not part of it: the staff page hands them in through the three
 * slots below, and the customer page hands in none, so a customer's page has nothing staff-only to hide.
 */
import type { ReactNode } from "react";
import type { StageNode, TrackingNode, WorkflowTimeline as TimelineModel } from "@/lib/workflow/timeline";
import { Chevron, StageDot, UpdateNode } from "./timeline-parts";
import { PackageTimelines, type PackageStaffExtras } from "./PackageTimelines";

// kept for the pages that imported them from here
export { Check, Chevron, Pin, StageDot, UpdateNode } from "./timeline-parts";

export interface WorkflowTimelineProps {
  timeline: TimelineModel;
  /** Formats an ISO instant for display (each area has its own formatter; both use Qatar time). */
  formatTime: (iso: string) => string;
  audience: "staff" | "customer";
  /** Staff only: what is drawn under one update (for example the withdraw control). */
  updateExtras?: (node: TrackingNode) => ReactNode;
  /** Staff only: drawn at the bottom of the Live tracking section (the publish form, or why it is closed). */
  trackingFooter?: ReactNode;
  /** Staff only: drawn after the last common stage when the order's type has not been chosen yet. */
  branchNote?: ReactNode;
  /** Staff only: the "+" button after the package tabs and the Delete package action under the selected package. */
  packageExtras?: PackageStaffExtras;
}

function TrackingSection({ stage, timeline, formatTime, audience, updateExtras, trackingFooter, packageExtras }: { stage: StageNode; timeline: TimelineModel } & Omit<WorkflowTimelineProps, "timeline" | "branchNote">) {
  const updates = stage.updates;
  const packages = stage.packages;
  const latest = timeline.latest;
  // Open while the order is in Live tracking (that is where updates arrive); a person can open or close it at any time. After the order has moved on, the whole shipment history stays here.
  const open = timeline.trackingLive;
  // An order's own earlier updates (before packages existed) are the ones that are not a package's: they stay a list of their own, never mixed into a package.
  const own = stage.ownUpdates;
  return (
    <details className="group mt-3 rounded-glass-sm border border-border bg-white/[0.025]" open={open} data-testid="live-tracking-section" data-updates={updates.length}>
      <summary className="flex cursor-pointer list-none items-center justify-between gap-3 rounded-glass-sm p-3.5 marker:hidden [&::-webkit-details-marker]:hidden" data-testid="live-tracking-toggle">
        <span className="min-w-0">
          <span className="block text-sm font-semibold text-white">
            Tracking updates <span className="font-normal text-text-muted">· {updates.length === 0 ? "none yet" : `${updates.length} ${updates.length === 1 ? "update" : "updates"}`}</span>
          </span>
          {latest ? (
            <span className="mt-0.5 block truncate text-xs text-text-secondary" data-testid="live-tracking-latest">
              Latest: {latest.title}
              {latest.location ? ` · ${latest.location}` : ""} · {formatTime(latest.at)}
            </span>
          ) : null}
        </span>
        <Chevron />
      </summary>
      <div className="border-t border-border p-3.5">
        {packages.length > 0 ? (
          <div className="flex flex-col gap-4">
            <PackageTimelines packages={packages} formatTime={formatTime} audience={audience} extras={packageExtras} />
            {own.length > 0 ? (
              <div data-testid="order-level-updates">
                <p className="mb-2 text-xs font-semibold uppercase tracking-[0.14em] text-text-muted">Earlier updates of the order</p>
                <ol className="flex flex-col" aria-label="Earlier updates of the order, oldest first">
                  {own.map((node) => (
                    <UpdateNode key={node.id} node={node} formatTime={formatTime} audience={audience} extras={updateExtras} />
                  ))}
                </ol>
              </div>
            ) : null}
          </div>
        ) : updates.length === 0 ? (
          <p className="text-sm text-text-secondary" data-testid="tracking-empty">
            {timeline.trackingLive ? "No update has been published yet. The first one will appear here." : "No tracking updates were published for this order."}
          </p>
        ) : (
          <ol className="flex flex-col" data-testid="tracking-updates" aria-label="Tracking updates, oldest first">
            {updates.map((node) => (
              <UpdateNode key={node.id} node={node} formatTime={formatTime} audience={audience} extras={updateExtras} />
            ))}
          </ol>
        )}
        {audience === "staff" && trackingFooter ? <div className="mt-4 border-t border-border pt-4">{trackingFooter}</div> : null}
      </div>
    </details>
  );
}

export function WorkflowTimeline(props: WorkflowTimelineProps) {
  const { timeline, formatTime, audience, branchNote } = props;
  return (
    <div data-testid="workflow-timeline" data-audience={audience}>
      {timeline.exceptional ? (
        <div
          className={`mb-4 rounded-glass-sm border p-3.5 text-sm ${timeline.exceptional.code === "cancelled" ? "border-error/40 bg-error/10 text-error" : "border-warning/40 bg-warning/10 text-warning"}`}
          role="status"
          data-testid="workflow-exception"
          data-code={timeline.exceptional.code}
        >
          <p className="font-semibold">{timeline.exceptional.label}</p>
          {timeline.exceptional.description ? <p className="mt-0.5 text-text-secondary">{timeline.exceptional.description}</p> : null}
        </div>
      ) : null}
      <ol className="flex flex-col" aria-label="Order progress">
        {timeline.stages.map((stage, index) => {
          const last = index === timeline.stages.length - 1;
          const linkDone = stage.state === "done";
          return (
            <li
              key={stage.code}
              className="group relative flex gap-4 pb-6 last:pb-0"
              data-testid="workflow-stage"
              data-stage={stage.code}
              data-state={stage.state}
              data-held={stage.held ? "true" : "false"}
              aria-current={stage.state === "current" ? "step" : undefined}
            >
              {last ? null : <span aria-hidden="true" className={`absolute bottom-0 left-[13px] top-7 w-px ${linkDone ? "bg-primary/70" : "bg-border-strong/70"}`} data-rail />}
              <span className="relative z-10 shrink-0">
                <StageDot stage={stage} />
              </span>
              <div className="min-w-0 flex-1 pt-0.5">
                <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                  <p className={`font-display text-sm font-semibold sm:text-base ${stage.state === "upcoming" ? "text-text-muted" : "text-white"}`}>{stage.label}</p>
                  {stage.state === "current" ? (
                    <span className={`rounded-full border px-2 py-0.5 text-[10px] font-bold uppercase tracking-[0.14em] ${stage.held ? "border-warning/50 bg-warning/10 text-warning" : "border-primary/50 bg-primary/10 text-primary"}`}>
                      {stage.held ? "Paused here" : "Current"}
                    </span>
                  ) : null}
                </div>
                {stage.state === "current" && stage.description ? <p className="mt-0.5 text-sm text-text-secondary">{stage.description}</p> : null}
                {stage.isTrackingStage ? <TrackingSection stage={stage} timeline={timeline} formatTime={formatTime} audience={audience} updateExtras={props.updateExtras} trackingFooter={props.trackingFooter} packageExtras={props.packageExtras} /> : null}
              </div>
            </li>
          );
        })}
      </ol>
      {audience === "staff" && branchNote ? <div className="mt-4">{branchNote}</div> : null}
    </div>
  );
}
