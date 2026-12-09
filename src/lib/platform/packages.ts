/** The tracking statuses of one package (the same words for staff and for the customer). The database holds the same list in a check constraint. */
export const PACKAGE_STATUSES = [
  { value: "not_ordered", label: "Not ordered yet" },
  { value: "ordered", label: "Ordered" },
  { value: "shipped", label: "Shipped" },
  { value: "in_transit", label: "In transit" },
  { value: "arrived_in_qatar", label: "Arrived in Qatar" },
  { value: "out_for_delivery", label: "Out for delivery" },
  { value: "delivered", label: "Delivered" },
  { value: "issue", label: "Problem with the package" },
] as const;
export type PackageStatus = (typeof PACKAGE_STATUSES)[number]["value"];
export const packageStatusLabel = (status: string): string => PACKAGE_STATUSES.find((s) => s.value === status)?.label ?? status;


/**
 * The shipment ROUTE of one package: the statuses above, in the order a package moves through them, drawn as a connected progress route (the route design of the
 * order tracking, now per package). No status is added and none changes meaning: "issue" is not a stage of the route, it marks the stage where the package is held up.
 */
export const PACKAGE_ROUTE = ["not_ordered", "ordered", "shipped", "in_transit", "arrived_in_qatar", "out_for_delivery", "delivered"] as const satisfies readonly PackageStatus[];

export interface RouteEvent {
  status: string;
  message: string | null;
  location: string | null;
  created_at: string;
}
export interface RouteStage {
  code: string;
  label: string;
  state: "done" | "current" | "upcoming";
  /** This is the stage the package is at now (a delivered package is complete: every stage is done, the last one is still the current one). */
  isCurrent: boolean;
  /** A problem was reported while the package was at this stage. */
  held: boolean;
  /** The newest update that reported this stage (null for a stage that was passed without one, or not reached yet). */
  event: RouteEvent | null;
}
/**
 * `events` are newest first. The current stage is the package's status; when that is "issue" it is the last stage of the route an update reported before the
 * problem (the first stage when none did), and that stage is marked as held. Each package is drawn from its OWN status and events, never from another package's.
 */
export function packageRoute(status: string, events: readonly RouteEvent[]): RouteStage[] {
  const index = (code: string) => (PACKAGE_ROUTE as readonly string[]).indexOf(code);
  const issue = status === "issue";
  let current = issue ? -1 : index(status);
  if (issue) for (const e of events) if (index(e.status) >= 0) { current = index(e.status); break; }
  if (current < 0) current = 0;
  const delivered = !issue && status === "delivered";
  return PACKAGE_ROUTE.map((code, i) => ({
    code,
    label: packageStatusLabel(code),
    state: delivered ? "done" : i < current ? "done" : i === current ? "current" : "upcoming",
    isCurrent: i === current,
    held: issue && i === current,
    event: events.find((e) => e.status === code) ?? null,
  }));
}
