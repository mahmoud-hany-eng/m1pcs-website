/**
 * Everything the refund screens say or check that does not need a database: labels, tones, the owner-facing sentences and the form parsing. Pure (no server
 * code), so it is used by server actions, server pages and client components alike, and is unit-tested.
 *
 * Two rules the wording follows everywhere:
 *   * Recording a refund is NOT a money transfer. Nothing in this system sends money. "Pending" means recorded and not yet returned; only "Confirmed" says the
 *     money was returned, and only the owner says so.
 *   * A refund is not a payment reversal. A reversal corrects a payment that was recorded by mistake; a refund is money given back after a valid sale.
 */
import { parseQarToMinor } from "@/lib/platform/money";
import type { OrderRefundFinancials, OrderRefundStatus, RecoveryHeadroom, RecoveryState, RefundLoyaltyStatus, RefundMethod, RefundScope, RefundStatus } from "./refund-types";

export const REFUND_METHODS: readonly RefundMethod[] = ["cash", "fawran", "bank_transfer", "card", "other"] as const;
const METHOD_LABEL: Record<RefundMethod, string> = { cash: "Cash", fawran: "Fawran", bank_transfer: "Bank transfer", card: "Card", other: "Other" };
export const refundMethodLabel = (method: string): string => METHOD_LABEL[method as RefundMethod] ?? method;

const STATUS_LABEL: Record<RefundStatus, string> = { pending: "Pending", confirmed: "Confirmed", cancelled: "Cancelled", failed: "Failed", corrected: "Corrected" };
export const refundStatusLabel = (status: string): string => STATUS_LABEL[status as RefundStatus] ?? status;
/** What each status MEANS, in words that never overstate it. */
export const refundStatusMeaning = (status: RefundStatus): string =>
  ({
    pending: "Recorded. The money has not been returned yet, and no money is moved by this record.",
    confirmed: "The owner stated that the money was returned to the customer.",
    cancelled: "Withdrawn before any money was returned.",
    failed: "The return did not go through. No money was returned.",
    corrected: "Recorded in error and withdrawn from the books. This does not return money or reverse a transfer that was made.",
  })[status];
export type RefundTone = "progress" | "done" | "paused" | "cancelled" | "neutral";
export const refundStatusTone = (status: RefundStatus): RefundTone => ({ pending: "paused", confirmed: "done", cancelled: "cancelled", failed: "cancelled", corrected: "neutral" })[status] as RefundTone;

const SCOPE_LABEL: Record<RefundScope, string> = { full: "Full", partial: "Partial" };
export const refundScopeLabel = (scope: string): string => SCOPE_LABEL[scope as RefundScope] ?? scope;

const ORDER_STATUS_LABEL: Record<OrderRefundStatus, string> = { none: "", refund_pending: "Refund pending", partially_refunded: "Partially refunded", fully_refunded: "Fully refunded" };
export const orderRefundLabel = (status: string | null | undefined): string => ORDER_STATUS_LABEL[(status ?? "none") as OrderRefundStatus] ?? "";
export const orderRefundTone = (status: string | null | undefined): RefundTone =>
  status === "fully_refunded" ? "cancelled" : status === "partially_refunded" ? "paused" : status === "refund_pending" ? "progress" : "neutral";

const LOYALTY_LABEL: Record<RefundLoyaltyStatus, string> = {
  not_applicable: "No points involved",
  pending_review: "Points: waiting for the owner",
  applied: "Points adjusted",
  blocked: "Points: blocked (balance too low)",
  waived: "Points left unchanged",
  reversed: "Points given back",
};
export const refundLoyaltyLabel = (status: string | null | undefined): string => (status ? (LOYALTY_LABEL[status as RefundLoyaltyStatus] ?? status) : "—");

/** The sentence the recording screen puts next to every Record button: money is not moved by it. */
export const NOT_A_TRANSFER =
  "Recording a refund does not send any money. Cash, Fawran, bank or card refunds are made outside this system; this record tells the books what was, or will be, returned.";

// ---------------------------------------------------------------------------------------------------------------
// The recoverable product cost (PLAT-0011, cost recovery)
//
// The owner types what part of the product's recorded direct cost came back. It may be ANY amount from 0 upward: exactly 0 is an answer ("nothing was recovered":
// a free product, nothing returned, or no value left), and it may be larger or smaller than the refund. An EMPTY field is a different answer: "not stated". The two
// are never confused, and nothing is ever assumed from the refund amount or from the order's cost.
// ---------------------------------------------------------------------------------------------------------------
export const RECOVERY_FIELD_LABEL = "Recoverable product cost (QAR)";
export const RECOVERY_ZERO_HELP =
  "Enter the part of this order's recorded direct cost that comes back to the business. Enter 0 when nothing is recovered: the product was acquired for free, no product was returned, or its cost cannot be recovered. Leave the field empty if you have not decided yet.";
export const RECOVERY_NO_RESTOCK = "Nothing is restocked and no returned component is assumed to be resold. The original order, its payments and its cost entries are never changed.";
export const RECOVERY_PENDING_NOTE = "A recovery proposed on a pending refund counts for nothing in the reports until the refund is confirmed.";

export type RecoveryParse = { ok: true; minor: number | null } | { ok: false; error: string };
/**
 * Reads the field. Empty (or only spaces) is `null` = not stated; "0", "0.00" and "QAR 0" are the amount 0. Anything that is not an exact amount of QAR from 0 upward
 * is an error to show, never a value to guess at. (There is deliberately no truthiness test anywhere in this path: 0 is a real answer.)
 */
export function parseRecoveryAmount(raw: string | null | undefined): RecoveryParse {
  const input = typeof raw === "string" ? raw.trim() : "";
  if (input === "") return { ok: true, minor: null };
  const minor = parseQarToMinor(input);
  if (minor === null || minor > 10_000_000_000) return { ok: false, error: "Enter the recoverable cost in QAR from 0 upward, like 170 or 1,000.50 (0 when nothing was recovered)." };
  return { ok: true, minor };
}

/**
 * A hint for the form, worked out in the browser from figures the database sent. It never decides anything (the database checks again under a lock). Returns null
 * when the amount is fine or cannot be judged (no figures yet).
 */
export function recoveryProblem(minor: number | null, headroom: RecoveryHeadroom | null | undefined, allowed: boolean | null | undefined, format: (m: number) => string): string | null {
  if (minor === null || minor === 0) return null;
  if (!headroom) return null;
  if (allowed === false) return "No revenue was recognised on this order, so none of its cost is in the reports. Enter 0.";
  if (headroom.cost_state === "missing" || headroom.recorded_cost_minor === null) return "This order has no recorded direct cost, so there is nothing to recover. Record its costs first, or enter 0.";
  if (minor > headroom.remaining_minor)
    return `That is more than the direct cost still recoverable on this order (${format(headroom.remaining_minor)} left of ${format(headroom.recorded_cost_minor)} recorded).`;
  return null;
}

/** What the amount does to the books, in one sentence per effect. Profit reduction = refund - recovery; it may be negative when the recovery is larger than the refund. */
export function recoveryImpactLines(args: { refundMinor: number; recoveryMinor: number | null; revenueEffect: boolean; confirmed: boolean; format: (minor: number) => string }): string[] {
  const { refundMinor, recoveryMinor, revenueEffect, confirmed, format } = args;
  if (recoveryMinor === null) return ["Recoverable cost: not stated. No cost is credited; you can record it later on the refund page."];
  if (!revenueEffect) return recoveryMinor === 0 ? ["Recoverable cost: 0 (nothing recovered)."] : [];
  const reduction = refundMinor - recoveryMinor;
  const when = confirmed ? "" : " once the refund is confirmed";
  return [
    recoveryMinor === 0 ? "Recoverable cost: 0 (nothing recovered). Direct costs do not change." : `Direct costs are reduced by ${format(recoveryMinor)}${when}.`,
    reduction >= 0
      ? `Profit is reduced by ${format(reduction)} (the refund ${format(refundMinor)} minus the recovered cost ${format(recoveryMinor)})${when}.`
      : `Profit rises by ${format(-reduction)} (the recovered cost ${format(recoveryMinor)} is more than the refund ${format(refundMinor)})${when}.`,
  ];
}

/** The figures of one order if this refund (and its recovery) were confirmed now. Display arithmetic on whole minor units; the database works the real figures out again. */
export interface ProjectedFinancials {
  netRevenueMinor: number | null;
  adjustedCostsMinor: number | null;
  adjustedProfitMinor: number | null;
  profitReductionMinor: number | null;
}
export function projectOrderFinancials(fin: OrderRefundFinancials | null | undefined, refundMinor: number, recoveryMinor: number | null, revenueEffect: boolean): ProjectedFinancials | null {
  if (!fin || !fin.recognised || fin.gross_revenue_minor === null) return null;
  const refund = revenueEffect ? refundMinor : 0;
  const recovery = revenueEffect ? (recoveryMinor ?? 0) : 0;
  const net = fin.gross_revenue_minor - fin.refunds_minor - refund;
  if (fin.original_costs_minor === null) return { netRevenueMinor: net, adjustedCostsMinor: null, adjustedProfitMinor: null, profitReductionMinor: null };
  const costs = fin.original_costs_minor - fin.recovered_costs_minor - recovery;
  return { netRevenueMinor: net, adjustedCostsMinor: costs, adjustedProfitMinor: net - costs, profitReductionMinor: refund - recovery };
}

const RECOVERY_STATE_LABEL: Record<RecoveryState, string> = {
  recognised: "Recovered cost recognised",
  proposed: "Proposed (counts once confirmed)",
  not_stated: "Not stated",
  not_recognised: "Not counted (refund is not confirmed)",
};
export const recoveryStateLabel = (state: string | null | undefined): string => (state ? (RECOVERY_STATE_LABEL[state as RecoveryState] ?? state) : "Not stated");
/** The text a recovery field starts with: the amount as QAR with two decimals, or "" for "not stated" (0 is "0.00", never an empty field). */
export const recoveryInputText = (minor: number | null | undefined): string => (minor === null || minor === undefined ? "" : (minor / 100).toFixed(2));
/** One history line for a recovery event: what was recorded or changed, in words. */
export function recoveryEventText(details: Record<string, unknown> | null | undefined, format: (m: number) => string): string {
  const d = details ?? {};
  const amount = typeof d.amount_minor === "number" ? d.amount_minor : null;
  const from = typeof d.from_minor === "number" ? d.from_minor : null;
  if (d.action === "released") return `The recovered cost (${amount === null ? "not stated" : format(amount)}) stopped counting because the refund is no longer a recognised refund.`;
  if (d.action === "changed") return `Recoverable product cost changed from ${from === null ? "not stated" : format(from)} to ${amount === null ? "not stated" : format(amount)}.`;
  return amount === null ? "Recoverable product cost: not stated." : `Recoverable product cost recorded: ${format(amount)}.`;
}
/** A plain label for a recovered amount that may be absent: "Not stated" is never shown as QAR 0. */
export const recoveryAmountText = (minor: number | null | undefined, format: (m: number) => string): string => (minor === null || minor === undefined ? "Not stated" : format(minor));

// ---------------------------------------------------------------------------------------------------------------
// The create form
// ---------------------------------------------------------------------------------------------------------------
export interface RefundCreateInput {
  orderId: string;
  scope: RefundScope;
  items: { item_id: string; quantity: number }[];
  amountMinor: number | null;
  method: RefundMethod;
  refundDate: string | null;
  reason: string;
  notes: string | null;
  reference: string | null;
  issued: boolean;
  loyalty: "apply" | "leave";
  expectedActiveMinor: number;
  /** The recoverable product cost: an amount (0 included) or null = not stated. */
  recoveryMinor: number | null;
}
export type FieldErrors = Record<string, string>;
export type ParsedRefund<T> = { ok: true; value: T } | { ok: false; errors: FieldErrors };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const text = (form: FormData, name: string): string => {
  const value = form.get(name);
  return typeof value === "string" ? value.trim() : "";
};
/** A real calendar day typed as YYYY-MM-DD (30 February is refused, not rolled into March). */
export function isRealDay(input: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(input);
  if (!m) return false;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const date = new Date(Date.UTC(y, mo - 1, d));
  return date.getUTCFullYear() === y && date.getUTCMonth() === mo - 1 && date.getUTCDate() === d && y >= 2020 && y <= 2100;
}

/** The item quantities the form carries: one field per order line, named `qty_<item id>`. */
export function parseRefundItems(form: FormData): { items: { item_id: string; quantity: number }[]; error: string | null } {
  const items: { item_id: string; quantity: number }[] = [];
  for (const [key, value] of form.entries()) {
    if (!key.startsWith("qty_") || typeof value !== "string") continue;
    const id = key.slice(4);
    const raw = value.trim();
    if (raw === "" || raw === "0") continue;
    if (!UUID.test(id) || !/^[0-9]{1,6}$/.test(raw)) return { items: [], error: "An item quantity is not a whole number." };
    items.push({ item_id: id, quantity: Number(raw) });
  }
  if (items.length > 50) return { items: [], error: "Too many items are selected." };
  return { items, error: null };
}

export function parseRefundCreate(form: FormData): ParsedRefund<RefundCreateInput> {
  const errors: FieldErrors = {};
  const orderId = text(form, "order_id");
  if (!UUID.test(orderId)) errors.order_id = "That order could not be found.";
  const scope = text(form, "scope");
  if (scope !== "full" && scope !== "partial") errors.scope = "Choose a full or a partial refund.";
  const { items, error: itemError } = parseRefundItems(form);
  if (itemError) errors.items = itemError;
  const amountText = text(form, "amount");
  let amountMinor: number | null = null;
  if (scope === "partial") {
    if (amountText !== "") {
      amountMinor = parseQarToMinor(amountText);
      if (amountMinor === null || amountMinor <= 0) errors.amount = "Enter the refund amount in QAR, like 220 or 1,000.50.";
    } else if (items.length === 0) {
      errors.amount = "Enter the amount to refund, or choose the items.";
    }
  }
  const method = text(form, "method");
  if (!(REFUND_METHODS as readonly string[]).includes(method)) errors.method = "Choose how the money is, or will be, returned.";
  const refundDate = text(form, "refund_date");
  if (refundDate !== "" && !isRealDay(refundDate)) errors.refund_date = "Enter a real date.";
  const reason = text(form, "reason");
  if (reason.length < 3 || reason.length > 500) errors.reason = "Give a reason of 3 to 500 characters.";
  const notes = text(form, "notes");
  if (notes.length > 1000) errors.notes = "The note is too long (1000 characters at most).";
  const reference = text(form, "reference");
  if (reference.length > 120) errors.reference = "The reference is too long (120 characters at most).";
  const status = text(form, "status");
  if (status !== "pending" && status !== "issued") errors.status = "Say whether the money has already been returned.";
  const loyalty = text(form, "loyalty") === "apply" ? "apply" : "leave";
  const recovery = parseRecoveryAmount(text(form, "recovery"));
  if (!recovery.ok) errors.recovery = recovery.error;
  // The simplified form asks for the recoverable product cost explicitly (0 is an answer); it is never assumed from the order's costs.
  else if (text(form, "require_recovery") === "yes" && recovery.minor === null) errors.recovery = "Enter the recoverable product cost in QAR (0 if none).";
  const expected = text(form, "expected_active_minor");
  if (!/^[0-9]{1,12}$/.test(expected)) errors.form = "This form is out of date. Reload the page and try again. Nothing was changed.";
  if (text(form, "acknowledged") !== "yes") {
    errors.acknowledged = status === "issued" ? "Confirm that the money has really been returned." : "Confirm that you understand this record does not send any money.";
  }
  if (Object.keys(errors).length) return { ok: false, errors };
  return {
    ok: true,
    value: {
      orderId, scope: scope as RefundScope, items, amountMinor, method: method as RefundMethod, refundDate: refundDate || null, reason,
      notes: notes || null, reference: reference || null, issued: status === "issued", loyalty, expectedActiveMinor: Number(expected),
      recoveryMinor: recovery.ok ? recovery.minor : null,
    },
  };
}

export interface RefundConfirmInput {
  refundId: string;
  issuedOn: string | null;
  method: RefundMethod | null;
  reference: string | null;
  loyalty: "apply" | "leave" | null;
  /**
   * `set` false = leave the recovery proposed when the refund was recorded exactly as it is. `set` true = the owner states it now (an amount, 0, or null = not stated).
   * The form says which: it carries the value it was shown (`recovery_initial`), and only a different value is a statement.
   */
  recovery: { set: boolean; minor: number | null };
}
export function parseRefundConfirm(form: FormData): ParsedRefund<RefundConfirmInput> {
  const errors: FieldErrors = {};
  const refundId = text(form, "refund_id");
  if (!UUID.test(refundId)) errors.refund_id = "That refund could not be found.";
  const issuedOn = text(form, "issued_on");
  if (issuedOn !== "" && !isRealDay(issuedOn)) errors.issued_on = "Enter a real date.";
  const method = text(form, "method");
  if (method !== "" && !(REFUND_METHODS as readonly string[]).includes(method)) errors.method = "Choose a method from the list.";
  const reference = text(form, "reference");
  if (reference.length > 120) errors.reference = "The reference is too long (120 characters at most).";
  const loyaltyRaw = text(form, "loyalty");
  if (loyaltyRaw !== "" && loyaltyRaw !== "apply" && loyaltyRaw !== "leave") errors.loyalty = "Choose what to do with the points.";
  const recovery = parseRecoveryAmount(text(form, "recovery"));
  if (!recovery.ok) errors.recovery = recovery.error;
  const recoverySet = text(form, "recovery") !== text(form, "recovery_initial");
  if (text(form, "acknowledged") !== "yes") errors.acknowledged = "Confirm that the money has really been returned.";
  if (Object.keys(errors).length) return { ok: false, errors };
  return {
    ok: true,
    value: {
      refundId, issuedOn: issuedOn || null, method: (method || null) as RefundMethod | null, reference: reference || null, loyalty: (loyaltyRaw || null) as "apply" | "leave" | null,
      recovery: { set: recoverySet, minor: recovery.ok ? recovery.minor : null },
    },
  };
}

/** A "what I would be doing" question in one place, so the screens and the tests agree on every sentence a person is shown before they act. */
export function refundImpactLines(args: { amountMinor: number; revenueEffect: boolean; format: (minor: number) => string }): string[] {
  const money = args.format(args.amountMinor);
  return args.revenueEffect
    ? [`Net revenue is reduced by ${money} in the month of the refund date.`, "The original order amount, its payments and its direct costs do not change."]
    : [`${money} is recorded as a deposit returned. No revenue was recognised on this order, so revenue does not change.`, "The order and its payments do not change."];
}

export interface RecoveryRecordInput {
  refundId: string;
  amountMinor: number;
  effectiveDate: string | null;
  note: string;
}
/** Recording or correcting a recovery later (the product came back after the refund was confirmed, or the first figure was wrong). The amount is required here: 0 is a statement too. */
export function parseRecoveryRecord(form: FormData, today: string): ParsedRefund<RecoveryRecordInput> {
  const errors: FieldErrors = {};
  const refundId = text(form, "refund_id");
  if (!UUID.test(refundId)) errors.refund_id = "That refund could not be found.";
  const recovery = parseRecoveryAmount(text(form, "recovery"));
  if (!recovery.ok) errors.recovery = recovery.error;
  else if (recovery.minor === null) errors.recovery = "Enter the recoverable product cost in QAR, or 0 when nothing was recovered.";
  const effective = text(form, "effective_date");
  if (effective !== "") {
    if (!isRealDay(effective)) errors.effective_date = "Enter a real date.";
    else if (effective > today) errors.effective_date = "A recovery cannot be dated in the future.";
  }
  const note = text(form, "note");
  if (note.length < 3 || note.length > 500) errors.note = "Say why, in 3 to 500 characters: for example that the product came back, or that the earlier figure was wrong.";
  if (Object.keys(errors).length) return { ok: false, errors };
  return { ok: true, value: { refundId, amountMinor: (recovery as { ok: true; minor: number }).minor, effectiveDate: effective || null, note } };
}
