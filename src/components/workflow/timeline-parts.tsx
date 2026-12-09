/**
 * The small pieces the order timeline and the per-package shipment timelines share: the check mark, the pin, the stage dot (completed / current / upcoming) and one tracking update
 * (a connected node with its place, its time and its description). Pure markup, no state.
 */
import type { ReactNode } from "react";
import type { StageNode, TrackingNode } from "@/lib/workflow/timeline";

export function Check({ className = "h-3.5 w-3.5" }: { className?: string }) {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true" className={className} fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round">
      <path d="M3.5 8.5l3 3 6-7" />
    </svg>
  );
}

export function Chevron() {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true" className="h-4 w-4 shrink-0 text-text-muted transition-transform duration-200 group-open:rotate-180" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M3.5 6l4.5 4.5L12.5 6" />
    </svg>
  );
}

export function Pin() {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true" className="h-3.5 w-3.5 shrink-0" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
      <path d="M8 14s4.5-3.9 4.5-7.5a4.5 4.5 0 10-9 0C3.5 10.1 8 14 8 14z" />
      <circle cx="8" cy="6.5" r="1.5" />
    </svg>
  );
}

export function StageDot({ stage }: { stage: Pick<StageNode, "state" | "held"> }) {
  if (stage.state === "done") {
    return (
      <span className="flex h-7 w-7 items-center justify-center rounded-full bg-primary text-white" data-dot="done">
        <Check />
      </span>
    );
  }
  if (stage.state === "current") {
    const tone = stage.held ? "border-warning bg-warning/15 text-warning" : "border-primary bg-primary/15 text-primary";
    return (
      <span className={`flex h-7 w-7 items-center justify-center rounded-full border-2 shadow-[0_0_0_4px_rgba(255,255,255,0.04)] ${tone}`} data-dot="current">
        <span className="h-2.5 w-2.5 rounded-full bg-current" />
      </span>
    );
  }
  return <span className="flex h-7 w-7 items-center justify-center rounded-full border border-border-strong text-text-muted" data-dot="upcoming" />;
}

export function UpdateNode({ node, formatTime, audience, extras }: { node: TrackingNode; formatTime: (iso: string) => string; audience: "staff" | "customer"; extras?: (node: TrackingNode) => ReactNode }) {
  const retracted = node.retracted;
  return (
    <li
      className="group/update relative flex gap-3 pb-5 last:pb-0"
      data-testid="tracking-update"
      data-latest={node.isLatest ? "true" : "false"}
      data-kind={node.kind}
      data-retracted={retracted ? "true" : "false"}
    >
      <span aria-hidden="true" className="absolute bottom-0 left-[9px] top-5 w-px bg-border-strong/80 group-last/update:hidden" data-rail />
      <span className="relative z-10 mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center">
        {node.isLatest ? (
          <span className="flex h-5 w-5 items-center justify-center rounded-full border-2 border-primary bg-primary/20 shadow-[0_0_0_3px_rgba(220,38,38,0.12)]" data-dot="latest">
            <span className="h-2 w-2 rounded-full bg-primary" />
          </span>
        ) : retracted ? (
          <span className="h-3.5 w-3.5 rounded-full border border-border-strong bg-transparent" data-dot="withdrawn" />
        ) : (
          <span className="flex h-4 w-4 items-center justify-center rounded-full bg-primary/80 text-white" data-dot="update">
            <Check className="h-2.5 w-2.5" />
          </span>
        )}
      </span>
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <p className={`text-sm font-semibold ${retracted ? "text-text-muted line-through" : "text-white"}`}>{node.title}</p>
          {node.isLatest ? <span className="rounded-full border border-primary/50 bg-primary/10 px-2 py-0.5 text-[10px] font-bold uppercase tracking-[0.14em] text-primary">Latest</span> : null}
          {node.kind === "correction" ? <span className="rounded-full border border-warning/50 bg-warning/10 px-2 py-0.5 text-[10px] font-bold uppercase tracking-[0.14em] text-warning">Correction</span> : null}
        </div>
        <p className="mt-0.5 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-text-muted">
          <time dateTime={node.at}>{formatTime(node.at)}</time>
          {node.location ? (
            <span className="inline-flex items-center gap-1 text-text-secondary" data-testid="tracking-location">
              <Pin />
              {node.location}
            </span>
          ) : null}
        </p>
        {node.message ? <p className="mt-1 text-sm text-text-secondary">{node.message}</p> : null}
        {node.correctsTitle ? <p className="mt-1 text-xs text-text-muted">Corrects: {node.correctsTitle}</p> : null}
        {audience === "staff" ? (
          <div className="mt-1 flex flex-col gap-1 text-xs text-text-muted">
            <p>
              Published by {node.by ?? "—"}
              {node.at !== node.recordedAt ? ` at ${formatTime(node.recordedAt)}` : ""}
            </p>
            {node.correctionReason ? <p>Reason for the correction: {node.correctionReason}</p> : null}
            {retracted ? <p className="text-warning">Withdrawn{node.retractionReason ? `: ${node.retractionReason}` : ""}. The customer no longer sees it.</p> : null}
          </div>
        ) : null}
        {audience === "staff" && !retracted && extras ? <div className="mt-2">{extras(node)}</div> : null}
      </div>
    </li>
  );
}

