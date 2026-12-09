/**
 * Statuses an order can have that are not a step of the journey drawn for it: an order staff have not confirmed yet ("Order received") has no stage highlighted, and its
 * status is still shown in words. Kept apart from the shared timeline model, which names no status.
 */
export const UNSTAGED_STATUSES: readonly string[] = ["pending_confirmation"];
