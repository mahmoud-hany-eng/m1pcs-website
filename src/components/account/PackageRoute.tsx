/**
 * One package's tracking, drawn with the order tracking's ROUTE design (components/workflow/WorkflowTimeline.tsx, whose dots and update nodes it reuses): a connected
 * progress route where completed stages carry a check, the current stage is highlighted (red ring, "Current"; amber and "Held up here" when a problem was reported),
 * and upcoming stages are muted. Under the route: the tracking number, the latest update with its place and time, and the full history in a native <details>.
 *
 * No state and no hooks: it draws what it is given. The same component serves the staff order page and the customer's order page; the author of an update is shown
 * to staff only (the customer's data does not carry it at all).
 */
import type { ReactNode } from "react";
import { PACKAGE_ROUTE, packageRoute, packageStatusLabel, type RouteStage } from "@/lib/platform/packages";
import type { TrackingNode } from "@/lib/workflow/timeline";
import { Chevron, Pin, StageDot, UpdateNode } from "@/components/workflow/WorkflowTimeline";

export interface RoutePackage {
  status: string;
  tracking_number: string | null;
  carrier: string | null;
  /** Newest first. */
  events: { id: string; status: string; message: string | null; location: string | null; created_at: string; by?: string | null }[];
}

function StageRow({ stage, last, formatTime }: { stage: RouteStage; last: boolean; formatTime: (iso: string) => string }) {
  const e = stage.event;
  return (
    <li
      className="group relative flex gap-3 pb-4 last:pb-0"
      data-testid="route-stage"
      data-stage={stage.code}
      data-state={stage.state}
      data-current={stage.isCurrent ? "true" : "false"}
      data-held={stage.held ? "true" : "false"}
      aria-current={stage.isCurrent ? "step" : undefined}
    >
      {last ? null : <span aria-hidden="true" className={`absolute bottom-0 left-[13px] top-7 w-px ${stage.state === "done" ? "bg-primary/70" : "bg-border-strong/70"}`} data-rail />}
      <span className="relative z-10 shrink-0">
        <StageDot stage={stage} />
      </span>
      <div className="min-w-0 flex-1 pt-0.5">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <p className={`font-display text-sm font-semibold ${stage.state === "upcoming" ? "text-text-muted" : "text-white"}`}>{stage.label}</p>
          {stage.isCurrent ? (
            <span className={`rounded-full border px-2 py-0.5 text-[10px] font-bold uppercase tracking-[0.14em] ${stage.held ? "border-warning/50 bg-warning/10 text-warning" : "border-primary/50 bg-primary/10 text-primary"}`} data-testid="route-current-mark">
              {stage.held ? "Held up here" : "Current"}
            </span>
          ) : null}
        </div>
        {e && stage.state !== "upcoming" ? (
          <p className="mt-0.5 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-text-muted" data-testid="route-stage-meta">
            <time dateTime={e.created_at}>{formatTime(e.created_at)}</time>
            {e.location ? (
              <span className="inline-flex items-center gap-1 text-text-secondary">
                <Pin />
                {e.location}
              </span>
            ) : null}
          </p>
        ) : null}
      </div>
    </li>
  );
}

export function PackageRoute({ pack, formatTime, audience, children }: { pack: RoutePackage; formatTime: (iso: string) => string; audience: "staff" | "customer"; children?: ReactNode }) {
  const stages = packageRoute(pack.status, pack.events);
  const latest = pack.events[0] ?? null;
  // oldest first, as the order tracking's history reads, with the newest marked "Latest"
  const history: TrackingNode[] = [...pack.events].reverse().map((e, i, all) => ({
    id: e.id,
    title: packageStatusLabel(e.status),
    message: e.message,
    location: e.location,
    at: e.created_at,
    recordedAt: e.created_at,
    kind: "update" as const,
    correctsTitle: null,
    retracted: false,
    retractionReason: null,
    correctionReason: null,
    by: audience === "staff" ? (e.by ?? null) : null,
    isLatest: i === all.length - 1,
  }));
  return (
    <div className="flex flex-col gap-4" data-testid="package-route" data-status={pack.status}>
      <div className="min-w-0">
        <p className="flex flex-wrap items-center gap-2 text-sm font-semibold text-white" data-testid="package-status">
          {packageStatusLabel(pack.status)}
          {pack.status === "issue" ? <span className="rounded-full border border-warning/50 bg-warning/10 px-2 py-0.5 text-[10px] font-bold uppercase tracking-[0.14em] text-warning">Needs attention</span> : null}
        </p>
        <p className="mt-1 break-words text-xs text-text-secondary" data-testid="package-number">
          {pack.tracking_number ? `Tracking number: ${pack.tracking_number}` : "No tracking number yet"}
          {pack.carrier ? ` · ${pack.carrier}` : ""}
        </p>
      </div>
      <ol className="flex flex-col" aria-label="Shipment progress" data-testid="package-route-stages" data-stages={PACKAGE_ROUTE.length}>
        {stages.map((stage, i) => (
          <StageRow key={stage.code} stage={stage} last={i === stages.length - 1} formatTime={formatTime} />
        ))}
      </ol>
      <div className="rounded-glass-sm border border-border bg-white/[0.025] p-3" data-testid="package-latest">
        {latest ? (
          <>
            <p className="text-[11px] font-semibold uppercase tracking-[0.16em] text-text-muted">Latest update</p>
            <p className="mt-1 text-sm font-semibold text-white">{latest.message ?? packageStatusLabel(latest.status)}</p>
            <p className="mt-0.5 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-text-muted">
              <time dateTime={latest.created_at}>{formatTime(latest.created_at)}</time>
              {latest.location ? (
                <span className="inline-flex items-center gap-1 text-text-secondary" data-testid="package-latest-location">
                  <Pin />
                  {latest.location}
                </span>
              ) : null}
            </p>
          </>
        ) : (
          <p className="text-sm text-text-secondary">No update yet.</p>
        )}
      </div>
      {pack.events.length > 0 ? (
        <details className="group rounded-glass-sm border border-border bg-white/[0.025]" data-testid="package-history-details" data-updates={pack.events.length}>
          <summary className="flex cursor-pointer list-none items-center justify-between gap-3 rounded-glass-sm p-3 marker:hidden [&::-webkit-details-marker]:hidden" data-testid="package-history-toggle">
            <span className="text-sm font-semibold text-white">
              View Full Tracking History <span className="font-normal text-text-muted">· {pack.events.length} {pack.events.length === 1 ? "update" : "updates"}</span>
            </span>
            <Chevron />
          </summary>
          <div className="border-t border-border p-3.5">
            <ol className="flex flex-col" data-testid="package-history" aria-label="Tracking updates, oldest first">
              {history.map((node) => (
                <UpdateNode key={node.id} node={node} formatTime={formatTime} audience={audience} />
              ))}
            </ol>
          </div>
        </details>
      ) : null}
      {children}
    </div>
  );
}
