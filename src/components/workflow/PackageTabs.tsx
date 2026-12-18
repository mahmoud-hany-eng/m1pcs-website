"use client";

/**
 * The tabs of an order's packages ("Package 1 of 3", "Package 2 of 3") inside the nested Live Tracking stage: every package is its own panel with its own tracking number and its own
 * shipment events, and only the chosen one is visible. All panels are rendered by the server (so a package's content never depends on another's); this only switches which one is shown.
 * On the staff page the choice is shared with the tracking form (see package-selection.tsx) and `afterTabs` (the "+" button) sits right after the last tab.
 */
import { useState, type ReactNode } from "react";
import { usePackageSelection } from "./package-selection";

export interface PackageTab {
  id: string;
  position: number;
  content: ReactNode;
}

export function PackageTabs({ tabs, afterTabs = null }: { tabs: PackageTab[]; afterTabs?: ReactNode }) {
  const shared = usePackageSelection();
  const [local, setLocal] = useState(0);
  // A shared choice that is not (or no longer) one of these packages falls back to the first one, never to a blank panel.
  const sharedIndex = shared?.selectedId ? tabs.findIndex((t) => t.id === shared.selectedId) : -1;
  const active = shared ? Math.max(sharedIndex, 0) : Math.min(local, tabs.length - 1);
  return (
    <div className="flex flex-col gap-3" data-testid="package-tabs">
      <div role="tablist" aria-label="Packages" className="flex flex-wrap items-center gap-2">
        {tabs.map((t, i) => (
          <button
            key={t.id}
            type="button"
            role="tab"
            id={`pkg-tab-${t.id}`}
            aria-selected={i === active}
            aria-controls={`pkg-panel-${t.id}`}
            onClick={() => (shared ? shared.select(t.id) : setLocal(i))}
            className={`inline-flex min-h-[2.25rem] items-center rounded-full px-3.5 text-xs font-semibold ${i === active ? "btn-red" : "btn-glass"}`}
            data-testid={`package-tab-${t.position}`}
          >
            Package {t.position} of {tabs.length}
          </button>
        ))}
        {afterTabs}
      </div>
      {tabs.map((t, i) => (
        <div key={t.id} role="tabpanel" id={`pkg-panel-${t.id}`} aria-labelledby={`pkg-tab-${t.id}`} hidden={i !== active} data-testid={`package-panel-${t.position}`} data-package={t.position}>
          {t.content}
        </div>
      ))}
    </div>
  );
}
