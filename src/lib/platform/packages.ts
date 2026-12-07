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

