/** Staff order lists: a one-time service is "Completed", never "Delivered / Collected" (PLAT-0031). */
export const serviceStatusLabel = (status: string): string => (status === "delivered" ? "Completed" : status === "cancelled" ? "Cancelled" : "Open service");

/** Which of these orders are services. A failure (an older database, or no permission) just leaves the ordinary wording. */
export async function serviceIds(api: { serviceOrdersAmong: (ids: readonly string[]) => Promise<string[]> }, ids: readonly string[]): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  return new Set(await Promise.resolve().then(() => api.serviceOrdersAmong(ids)).catch(() => [] as string[]));
}
