/**
 * What the refund actions DECIDE, separated from the Server Action shell (refund-actions.ts) so a test can run them against the real gateway and database:
 * which form is stale, which message a first save or a repeat gets, which pages to refresh. They take the typed API and a `revalidate` callback, so they import
 * nothing from Next.js. The database checks every rule again (the ceiling, the lifecycle, the permission): nothing here is the last line of defence.
 */
import type { StaffApi } from "./api";
import type { StaffFormState } from "./form-state";
import { NOT_A_TRANSFER, parseRecoveryRecord, parseRefundConfirm, parseRefundCreate } from "./refunds";
import { isUuid, parseIdempotencyKey, parseReason, STALE_FORM_MESSAGE } from "./validation";

export type Revalidate = (path: string) => void;
const field = (form: FormData, name: string): string => {
  const value = form.get(name);
  return typeof value === "string" ? value.trim() : "";
};

export const REFUND_ALREADY_RECORDED = "This refund was already recorded earlier, so nothing new was recorded. It is in the list of refunds.";
export const refundRecordedMessage = (ref: string, status: string, replayed: boolean): string =>
  replayed
    ? REFUND_ALREADY_RECORDED
    : status === "confirmed"
      ? `Refund ${ref} recorded as returned (confirmed). It now counts in the reports on its refund date.`
      : `Refund ${ref} recorded as PENDING. ${NOT_A_TRANSFER} Confirm it here once the money has really been returned.`;

const refreshOrderPages = (revalidate: Revalidate, orderId: string | null) => {
  if (orderId) revalidate(`/admin/orders/${orderId}`);
  revalidate("/admin/orders");
  revalidate("/admin/payments");
  revalidate("/admin/customers");
  revalidate("/admin");
};

export async function createRefundWork(api: Pick<StaffApi, "createRefund">, formData: FormData, revalidate: Revalidate): Promise<StaffFormState> {
  const parsed = parseRefundCreate(formData);
  if (!parsed.ok) {
    if (parsed.errors.form) return { status: "error", message: STALE_FORM_MESSAGE, fieldErrors: parsed.errors };
    return { status: "error", fieldErrors: parsed.errors };
  }
  const idempotencyKey = parseIdempotencyKey(formData);
  if (!idempotencyKey) return { status: "error", message: STALE_FORM_MESSAGE };
  const v = parsed.value;
  // The amount comes from the person's typed amount or, for a full refund, from the database (what is still refundable). The database re-checks everything.
  const result = await api.createRefund({
    orderId: v.orderId, scope: v.scope, items: v.items, amountMinor: v.scope === "full" ? null : v.amountMinor, method: v.method, refundDate: v.refundDate,
    reason: v.reason, notes: v.notes, reference: v.reference, issued: v.issued, loyalty: v.loyalty, idempotencyKey, expectedActiveMinor: v.expectedActiveMinor,
    recoveryMinor: v.recoveryMinor,
  });
  refreshOrderPages(revalidate, v.orderId);
  return { status: "success", message: refundRecordedMessage(result.refund_ref, result.status, result.replayed), href: `/admin/refunds/${result.refund_id}` };
}

export async function confirmRefundWork(api: Pick<StaffApi, "confirmRefund">, formData: FormData, revalidate: Revalidate): Promise<StaffFormState> {
  const parsed = parseRefundConfirm(formData);
  if (!parsed.ok) return { status: "error", fieldErrors: parsed.errors };
  const idempotencyKey = parseIdempotencyKey(formData);
  if (!idempotencyKey) return { status: "error", message: STALE_FORM_MESSAGE };
  const v = parsed.value;
  const result = await api.confirmRefund(v.refundId, v.issuedOn, v.method, v.reference, v.loyalty, v.recovery, idempotencyKey);
  refreshOrderPages(revalidate, null);
  revalidate(`/admin/refunds/${v.refundId}`);
  return {
    status: "success",
    message: result.replayed ? "This refund was already confirmed earlier, so nothing was changed." : `Refund ${result.refund_ref} confirmed: the money was returned, and it now counts in the reports.`,
    href: `/admin/refunds/${v.refundId}`,
  };
}

/** Recording (or correcting) the recoverable product cost of a pending or confirmed refund. 0 is an amount; the database checks it against the cost still recoverable, under a lock. */
export async function recordRecoveryWork(
  api: Pick<StaffApi, "recordRefundRecovery">,
  formData: FormData,
  revalidate: Revalidate,
  today: string,
): Promise<StaffFormState> {
  const parsed = parseRecoveryRecord(formData, today);
  if (!parsed.ok) return { status: "error", fieldErrors: parsed.errors };
  const idempotencyKey = parseIdempotencyKey(formData);
  if (!idempotencyKey) return { status: "error", message: STALE_FORM_MESSAGE };
  const v = parsed.value;
  const result = await api.recordRefundRecovery(v.refundId, v.amountMinor, v.effectiveDate, v.note, idempotencyKey);
  refreshOrderPages(revalidate, null);
  revalidate(`/admin/refunds/${v.refundId}`);
  return {
    status: "success",
    message: result.replayed
      ? "This recovered cost was already recorded earlier, so nothing was changed."
      : result.status === "confirmed"
        ? `Recoverable product cost recorded for refund ${result.refund_ref}. It now reduces the direct costs in the reports. The earlier figure stays in the refund's history.`
        : `Recoverable product cost recorded as a proposal for refund ${result.refund_ref}. It counts for nothing until the refund is confirmed.`,
    href: `/admin/refunds/${v.refundId}`,
  };
}

export async function cancelRefundWork(api: Pick<StaffApi, "cancelRefund">, formData: FormData, revalidate: Revalidate): Promise<StaffFormState> {
  const refundId = field(formData, "refund_id");
  if (!isUuid(refundId)) return { status: "error", message: "That refund could not be found." };
  const reason = parseReason(formData);
  if (!reason.ok) return { status: "error", fieldErrors: reason.errors };
  const idempotencyKey = parseIdempotencyKey(formData);
  if (!idempotencyKey) return { status: "error", message: STALE_FORM_MESSAGE };
  const failed = field(formData, "outcome") === "failed";
  const result = await api.cancelRefund(refundId, reason.value, failed, idempotencyKey);
  refreshOrderPages(revalidate, null);
  revalidate(`/admin/refunds/${refundId}`);
  return {
    status: "success",
    message: result.replayed ? "This refund was already closed earlier, so nothing was changed." : failed ? `Refund ${result.refund_ref} marked as failed. No money was returned, and the amount can be refunded again.` : `Refund ${result.refund_ref} cancelled. The amount can be refunded again.`,
    href: `/admin/refunds/${refundId}`,
  };
}

export async function correctRefundWork(api: Pick<StaffApi, "correctRefund">, formData: FormData, revalidate: Revalidate): Promise<StaffFormState> {
  const refundId = field(formData, "refund_id");
  if (!isUuid(refundId)) return { status: "error", message: "That refund could not be found." };
  const reason = parseReason(formData);
  if (!reason.ok) return { status: "error", fieldErrors: reason.errors };
  if (field(formData, "typed_confirmation") !== "CORRECT") return { status: "error", fieldErrors: { typed_confirmation: "Type CORRECT to confirm." } };
  const idempotencyKey = parseIdempotencyKey(formData);
  if (!idempotencyKey) return { status: "error", message: STALE_FORM_MESSAGE };
  const result = await api.correctRefund(refundId, reason.value, idempotencyKey);
  refreshOrderPages(revalidate, null);
  revalidate(`/admin/refunds/${refundId}`);
  return {
    status: "success",
    message: result.replayed
      ? "This refund was already corrected earlier, so nothing was changed."
      : `Refund ${result.refund_ref} was withdrawn from the books as recorded in error. This did NOT return any money or reverse any transfer that was made. Any points taken for it were given back.`,
    href: `/admin/refunds/${refundId}`,
  };
}

export async function decideLoyaltyWork(api: Pick<StaffApi, "decideRefundLoyalty">, formData: FormData, revalidate: Revalidate): Promise<StaffFormState> {
  const refundId = field(formData, "refund_id");
  if (!isUuid(refundId)) return { status: "error", message: "That refund could not be found." };
  const action = field(formData, "action");
  if (action !== "apply" && action !== "leave") return { status: "error", fieldErrors: { action: "Choose whether to take the points back or leave them." } };
  const note = field(formData, "note");
  if (note.length > 500) return { status: "error", fieldErrors: { note: "The note is too long (500 characters at most)." } };
  const idempotencyKey = parseIdempotencyKey(formData);
  if (!idempotencyKey) return { status: "error", message: STALE_FORM_MESSAGE };
  const result = await api.decideRefundLoyalty(refundId, action, note || null, idempotencyKey);
  revalidate(`/admin/refunds/${refundId}`);
  revalidate("/admin/loyalty");
  return {
    status: "success",
    message: result.loyalty_status === "applied" ? "The points were taken back by an audited adjustment." : result.loyalty_status === "blocked" ? "The points cannot be taken back: the customer has spent them and a balance may not go negative. The refund itself stands." : "The points were left unchanged.",
    href: `/admin/refunds/${refundId}`,
  };
}

/** An unallocated historical refund is tied to the order it really belongs to (named by its reference). Found by exact reference only. */
export async function allocateRefundWork(
  api: Pick<StaffApi, "allocateHistoricalRefund" | "listOrders">,
  formData: FormData,
  revalidate: Revalidate,
): Promise<StaffFormState> {
  const refundId = field(formData, "refund_id");
  if (!isUuid(refundId)) return { status: "error", message: "That refund could not be found." };
  const ref = field(formData, "order_ref").toUpperCase();
  if (!/^(?:[A-Z]-[0-9]{4}-[0-9]{5}|H-[0-9]{2}[0-9]{3,}|[0-9]{2}1[0-9]{3,})$/.test(ref)) return { status: "error", fieldErrors: { order_ref: "Enter the order reference exactly, like 261007 or H-25001." } };
  const reason = parseReason(formData);
  if (!reason.ok) return { status: "error", fieldErrors: { reason: "Say how you know this refund belongs to that order (3 to 500 characters)." } };
  const candidates = await api.listOrders({ search: ref, limit: 5 });
  const match = candidates.find((o) => o.order_ref.toUpperCase() === ref);
  if (!match) return { status: "error", fieldErrors: { order_ref: "No order has that reference." } };
  const result = await api.allocateHistoricalRefund(refundId, match.id, reason.value);
  refreshOrderPages(revalidate, match.id);
  revalidate(`/admin/refunds/${refundId}`);
  return { status: "success", message: `Refund ${result.refund_ref} is now tied to order ${result.order_ref}. It is the same refund, so it is not counted twice.`, href: `/admin/refunds/${refundId}` };
}
