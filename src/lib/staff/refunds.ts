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
import type { OrderRefundStatus, RefundLoyaltyStatus, RefundMethod, RefundScope, RefundStatus } from "./refund-types";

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
    },
  };
}

export interface RefundConfirmInput {
  refundId: string;
  issuedOn: string | null;
  method: RefundMethod | null;
  reference: string | null;
  loyalty: "apply" | "leave" | null;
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
  if (text(form, "acknowledged") !== "yes") errors.acknowledged = "Confirm that the money has really been returned.";
  if (Object.keys(errors).length) return { ok: false, errors };
  return { ok: true, value: { refundId, issuedOn: issuedOn || null, method: (method || null) as RefundMethod | null, reference: reference || null, loyalty: (loyaltyRaw || null) as "apply" | "leave" | null } };
}

/** A "what I would be doing" question in one place, so the screens and the tests agree on every sentence a person is shown before they act. */
export function refundImpactLines(args: { amountMinor: number; revenueEffect: boolean; format: (minor: number) => string }): string[] {
  const money = args.format(args.amountMinor);
  return args.revenueEffect
    ? [`Net revenue is reduced by ${money} in the month of the refund date.`, "The original order amount, its payments and its direct costs do not change."]
    : [`${money} is recorded as a deposit returned. No revenue was recognised on this order, so revenue does not change.`, "The order and its payments do not change."];
}
