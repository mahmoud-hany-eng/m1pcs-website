import { Panel } from "@/components/account/ui";
import { PackageRoute } from "@/components/account/PackageRoute";
import { PackageTabs } from "@/components/account/PackageTabs";
import { formatDateTime } from "@/lib/accounts/shared/view-models";
import type { OrderPackageEventRow, OrderPackageRow } from "@/lib/platform/database.types";

/**
 * The packages of one of the customer's own orders (the database returns only those): one tab per package, each with its own shipment route, tracking number,
 * latest update and full history (the same route design as the staff page). Read-only. Staff names are never part of the data a customer receives.
 */
export function PackagesPanel({ packages }: { packages: { pack: OrderPackageRow; events: OrderPackageEventRow[] }[] }) {
  if (packages.length === 0) return null;
  return (
    <Panel title="Your packages">
      <div data-testid="customer-packages">
        <PackageTabs
          tabs={packages.map(({ pack, events }) => ({
            id: pack.id,
            position: pack.position,
            content: <PackageRoute pack={{ status: pack.status, tracking_number: pack.tracking_number, carrier: pack.carrier, events }} formatTime={formatDateTime} audience="customer" />,
          }))}
        />
      </div>
    </Panel>
  );
}
