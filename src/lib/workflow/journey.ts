/**
 * Statuses an order can have that are not a step of the journey drawn for it: an order staff have not confirmed yet ("Order received") has no stage highlighted, and its
 * status is still shown in words. Kept apart from the shared timeline model, which names no status.
 */
export const UNSTAGED_STATUSES: readonly string[] = ["pending_confirmation"];

/**
 * The statuses in which an order is still waiting for staff to confirm the deposit. The calculated deposit is only a RECOMMENDATION (PLAT-0018): from Deposit confirmed onward a shortfall
 * is simply part of the remaining balance and no deposit warning is shown to the customer.
 */
export const DEPOSIT_PENDING_STATUSES: readonly string[] = ["pending_confirmation", "awaiting_deposit"];
