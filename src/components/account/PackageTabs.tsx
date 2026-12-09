"use client";

/**
 * The tabs of an order's packages ("Package 1 of 3", "Package 2 of 3"): every package is its own panel with its own route and history, only the chosen one is
 * visible. All panels are rendered by the server (so a package's content never depends on another's); this only switches which one is shown.
 */
import { useState, type ReactNode } from "react";

export interface PackageTab {
  id: string;
  position: number;
  content: ReactNode;
}

export function PackageTabs({ tabs }: { tabs: PackageTab[] }) {
  const [selected, setSelected] = useState(0);
  const active = Math.min(selected, tabs.length - 1);
  return (
    <div className="flex flex-col gap-4" data-testid="package-tabs">
      {tabs.length > 1 ? (
        <div role="tablist" aria-label="Packages" className="flex flex-wrap gap-2">
          {tabs.map((t, i) => (
            <button
              key={t.id}
              type="button"
              role="tab"
              id={`pkg-tab-${t.id}`}
              aria-selected={i === active}
              aria-controls={`pkg-panel-${t.id}`}
              onClick={() => setSelected(i)}
              className={`inline-flex min-h-[2.25rem] items-center rounded-full px-3.5 text-xs font-semibold ${i === active ? "btn-red" : "btn-glass"}`}
              data-testid={`package-tab-${t.position}`}
            >
              Package {t.position} of {tabs.length}
            </button>
          ))}
        </div>
      ) : null}
      {tabs.map((t, i) => (
        <div
          key={t.id}
          role="tabpanel"
          id={`pkg-panel-${t.id}`}
          aria-labelledby={`pkg-tab-${t.id}`}
          hidden={i !== active}
          className="rounded-glass-sm border border-border bg-white/[0.025] p-4"
          data-testid={`customer-package-${t.position}`}
          data-package={t.position}
        >
          <p className="mb-3 text-xs font-semibold uppercase tracking-[0.18em] text-text-muted">
            Package {t.position} of {tabs.length}
          </p>
          {t.content}
        </div>
      ))}
    </div>
  );
}
