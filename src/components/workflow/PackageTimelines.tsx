/**
 * The shipment events of the order's packages, nested in the Live Tracking stage: one tab per package ("Package 1 of 3"), and inside each the tracking number, the carrier (a link when
 * staff entered one) and a connected timeline of the events staff actually entered for THAT package: each with its place, its description and its time, the newest highlighted.
 * Nothing is invented: a package with no event says so. The same markup serves the staff page and the customer's page (the author of an update is shown to staff only).
 */
import type { ReactNode } from "react";
import type { PackageNode } from "@/lib/workflow/timeline";
import { carrierDisplay } from "@/lib/workflow/carrier";
import { PackageTabs } from "./PackageTabs";
import { UpdateNode } from "./timeline-parts";

/** Staff only: the "+" button drawn right after the tabs, and what is drawn under the selected package (the Delete package action). */
export interface PackageStaffExtras {
  afterTabs?: ReactNode;
  panelExtras?: (pack: PackageNode) => ReactNode;
}

function PackagePanel({ pack, formatTime, audience, extras }: { pack: PackageNode; formatTime: (iso: string) => string; audience: "staff" | "customer"; extras?: PackageStaffExtras }) {
  const carrier = carrierDisplay(pack.carrier);
  return (
    <div className="flex flex-col gap-3" data-testid="package-timeline" data-updates={pack.updates.length}>
      <p className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-text-secondary" data-testid="package-number">
        {/* The details row exists only when there is something to show: nothing is shown for a missing tracking number (and the customer is never sent a private one). */}
        {pack.trackingNumber ? (
          <span data-testid="package-tracking-number">
            Tracking number: <span className="font-mono text-white">{pack.trackingNumber}</span>
          </span>
        ) : null}
        {carrier ? (
          <span data-testid="package-carrier">
            {carrier.href ? (
              <a href={carrier.href} target="_blank" rel="noopener noreferrer" className="break-all text-accent hover:underline">{carrier.text}</a>
            ) : (
              carrier.text
            )}
          </span>
        ) : null}
        {audience === "staff" && (pack.trackingNumber || carrier) && !pack.shared ? (
          <span className="rounded-full border border-warning/40 px-2 py-0.5 text-[10px] font-bold uppercase tracking-[0.12em] text-warning" data-testid="package-private">Private: not shown to the customer</span>
        ) : null}
        <span className="rounded-full border border-border-strong px-2 py-0.5 text-[10px] font-bold uppercase tracking-[0.12em] text-text-muted" data-testid="package-status">{pack.statusLabel}</span>
        {/* The contents label is the owner's own note: it is drawn for staff only (a customer's page is never given it). */}
        {audience === "staff" && pack.contents ? (
          <span className="text-xs text-text-secondary" data-testid="package-contents">
            Contents: <span className="font-semibold text-white">{pack.contents}</span>
          </span>
        ) : null}
      </p>
      {pack.updates.length === 0 ? (
        <p className="text-sm text-text-secondary" data-testid="package-empty">No update has been entered for this package yet.</p>
      ) : (
        <ol className="flex flex-col" data-testid="package-events" aria-label={`Shipment updates of package ${pack.position}, oldest first`}>
          {pack.updates.map((node) => (
            <UpdateNode key={node.id} node={node} formatTime={formatTime} audience={audience} />
          ))}
        </ol>
      )}
      {audience === "staff" && extras?.panelExtras ? extras.panelExtras(pack) : null}
    </div>
  );
}

export function PackageTimelines({ packages, formatTime, audience, extras }: { packages: PackageNode[]; formatTime: (iso: string) => string; audience: "staff" | "customer"; extras?: PackageStaffExtras }) {
  return (
    <PackageTabs
      afterTabs={audience === "staff" ? (extras?.afterTabs ?? null) : null}
      tabs={packages.map((p) => ({ id: p.id, position: p.position, content: <PackagePanel pack={p} formatTime={formatTime} audience={audience} extras={extras} /> }))}
    />
  );
}
