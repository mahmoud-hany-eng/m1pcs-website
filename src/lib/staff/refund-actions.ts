"use server";
import "server-only";

/**
 * Server Actions for refunds (owner only). The same discipline as every other admin action: `requireStaff` first (404 when the admin area is off or the person is
 * not staff), validation on the server whatever the browser did, ONE staff function through the gateway (which authorizes again in PostgreSQL), and a fixed or
 * business-rule message back, never a raw database error. Recording a refund moves no money: the messages say so.
 */
import { revalidatePath } from "next/cache";
import { echoValues, type StaffFormState } from "./form-state";
import { DENIED, failureState } from "./outcomes";
import { StaffOperationError } from "./gateway";
import { requireStaff, type StaffContext } from "./session";
import { allocateRefundWork, cancelRefundWork, confirmRefundWork, correctRefundWork, createRefundWork, decideLoyaltyWork, recordRecoveryWork } from "./refund-work";
import { qatarToday } from "./format";
import type { RefundPreview } from "./refund-types";
import { isUuid } from "./validation";

const field = (form: FormData, name: string): string => {
  const value = form.get(name);
  return typeof value === "string" ? value.trim() : "";
};

async function run(nextPath: string, permission: string, formData: FormData, work: (ctx: StaffContext) => Promise<StaffFormState>): Promise<StaffFormState> {
  const ctx = await requireStaff(nextPath);
  const failed = (state: StaffFormState): StaffFormState => (state.status === "error" && !state.values ? { ...state, values: echoValues(formData) } : state);
  if (!ctx.can(permission)) return failed({ status: "error", message: DENIED });
  try {
    return failed(await work(ctx));
  } catch (error) {
    return failed(failureState(error));
  }
}

export async function createRefundAction(_previous: StaffFormState, formData: FormData): Promise<StaffFormState> {
  const orderId = field(formData, "order_id");
  return run(`/admin/orders/${isUuid(orderId) ? orderId : ""}`, "refunds.manage", formData, ({ api }) => createRefundWork(api, formData, revalidatePath));
}
export async function confirmRefundAction(_previous: StaffFormState, formData: FormData): Promise<StaffFormState> {
  const refundId = field(formData, "refund_id");
  return run(`/admin/refunds/${isUuid(refundId) ? refundId : ""}`, "refunds.manage", formData, ({ api }) => confirmRefundWork(api, formData, revalidatePath));
}
export async function recordRefundRecoveryAction(_previous: StaffFormState, formData: FormData): Promise<StaffFormState> {
  const refundId = field(formData, "refund_id");
  return run(`/admin/refunds/${isUuid(refundId) ? refundId : ""}`, "refunds.manage", formData, ({ api }) => recordRecoveryWork(api, formData, revalidatePath, qatarToday()));
}
export async function cancelRefundAction(_previous: StaffFormState, formData: FormData): Promise<StaffFormState> {
  const refundId = field(formData, "refund_id");
  return run(`/admin/refunds/${isUuid(refundId) ? refundId : ""}`, "refunds.manage", formData, ({ api }) => cancelRefundWork(api, formData, revalidatePath));
}
export async function correctRefundAction(_previous: StaffFormState, formData: FormData): Promise<StaffFormState> {
  const refundId = field(formData, "refund_id");
  return run(`/admin/refunds/${isUuid(refundId) ? refundId : ""}`, "refunds.manage", formData, ({ api }) => correctRefundWork(api, formData, revalidatePath));
}
export async function decideRefundLoyaltyAction(_previous: StaffFormState, formData: FormData): Promise<StaffFormState> {
  const refundId = field(formData, "refund_id");
  return run(`/admin/refunds/${isUuid(refundId) ? refundId : ""}`, "refunds.manage", formData, ({ api }) => decideLoyaltyWork(api, formData, revalidatePath));
}
export async function allocateRefundAction(_previous: StaffFormState, formData: FormData): Promise<StaffFormState> {
  const refundId = field(formData, "refund_id");
  return run(`/admin/refunds/${isUuid(refundId) ? refundId : ""}`, "refunds.manage", formData, ({ api }) => allocateRefundWork(api, formData, revalidatePath));
}

export type RefundPreviewResult = { ok: true; preview: RefundPreview } | { ok: false; message: string };

/** What a refund would do, worked out by the database for the form's current choices. Writes nothing. */
export async function previewRefundAction(orderId: string, scope: "full" | "partial", items: { item_id: string; quantity: number }[], amountMinor: number | null): Promise<RefundPreviewResult> {
  const ctx = await requireStaff(`/admin/orders/${isUuid(orderId) ? orderId : ""}`);
  if (!ctx.can("refunds.read")) return { ok: false, message: DENIED };
  if (!isUuid(orderId) || (scope !== "full" && scope !== "partial")) return { ok: false, message: "That order could not be found." };
  if (amountMinor !== null && (!Number.isSafeInteger(amountMinor) || amountMinor <= 0 || amountMinor > 100_000_000_000)) return { ok: false, message: "Enter a valid amount." };
  const clean = items.filter((i) => isUuid(i.item_id) && Number.isInteger(i.quantity) && i.quantity > 0 && i.quantity < 100_000).slice(0, 50);
  try {
    return { ok: true, preview: await ctx.api.refundPreview(orderId, scope, clean, amountMinor) };
  } catch (error) {
    if (error instanceof StaffOperationError) return { ok: false, message: error.message };
    return { ok: false, message: "The refund could not be worked out right now." };
  }
}
