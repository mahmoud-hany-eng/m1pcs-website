import { Panel } from "@/components/account/ui";
import { formatDateTime } from "@/lib/accounts/shared/view-models";
import type { OrderPackageEventRow, OrderPackageRow } from "@/lib/platform/database.types";
import { packageStatusLabel } from "@/lib/platform/packages";

/**
 * The packages of one of the customer's own orders (the database returns only those): one block per package with its latest update, and the whole history only when
 * opened. Read-only. Staff names are never part of the data a customer receives.
 */
export function PackagesPanel({ packages }: { packages: { pack: OrderPackageRow; events: OrderPackageEventRow[] }[] }) {
  if (packages.length === 0) return null;
  return (
    <Panel title="Your packages">
      <ul className="flex flex-col gap-4" data-testid="customer-packages">
        {packages.map(({ pack, events }) => {
          const latest = events[0] ?? null;
          return (
            <li key={pack.id} className="glass-subtle rounded-glass-sm p-4" data-testid={`customer-package-${pack.position}`}>
              <p className="text-xs font-semibold uppercase tracking-[0.18em] text-text-muted">
                Package {pack.position} of {packages.length}
              </p>
              <p className="mt-1 font-display text-base font-semibold text-white">{packageStatusLabel(pack.status)}</p>
              {pack.tracking_number || pack.carrier ? (
                <p className="mt-1 break-words text-sm text-text-secondary">
                  {pack.tracking_number ? `Tracking number: ${pack.tracking_number}` : ""}
                  {pack.tracking_number && pack.carrier ? " · " : ""}
                  {pack.carrier ?? ""}
                </p>
              ) : null}
              {latest ? (
                <p className="mt-2 text-sm text-text-secondary">
                  <span className="text-text-muted">Latest update · {formatDateTime(latest.created_at)}: </span>
                  {latest.message ?? packageStatusLabel(latest.status)}
                </p>
              ) : null}
              {events.length > 1 ? (
                <details className="mt-2">
                  <summary className="cursor-pointer text-xs font-semibold text-accent">View full tracking history</summary>
                  <ol className="mt-2 flex flex-col gap-2 text-sm text-text-secondary">
                    {events.map((e) => (
                      <li key={e.id}>
                        <span className="font-semibold text-white">{packageStatusLabel(e.status)}</span>
                        <span className="text-xs text-text-muted"> · {formatDateTime(e.created_at)}</span>
                        {e.message ? <p>{e.message}</p> : null}
                      </li>
                    ))}
                  </ol>
                </details>
              ) : null}
            </li>
          );
        })}
      </ul>
    </Panel>
  );
}
