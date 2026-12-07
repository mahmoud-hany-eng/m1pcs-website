"use server";
import "server-only";

/**
 * Server Actions of the simplified admin workflow (PLAT-0013): a new order, a package's tracking, a direct cost, a payment, and the compact removals.
 * Same rules as actions.ts: the session guard (`requireStaff`), a permission check for a clear message, server-side validation of every field,
 * ONE staff function through the gateway (which authorizes again in PostgreSQL), and a fixed message for every failure.
 */
import { revalidatePath } from "next/cache";
import { requireStaff, type StaffContext } from "./session";
import { echoValues, type StaffFormState } from "./form-state";
import { DENIED, failureState } from "./outcomes";
import { isUuid, parseEntryId, parseExpectedPaid, parseExpectedVersion, parseIdempotencyKey, STALE_FORM_MESSAGE } from "./validation";
import { LEDGER_PURPOSE, parsePackageUpdate, parseSimpleCost, parseSimpleOrder, parseSimplePayment } from "./simplify";

const field = (form: FormData, name: string): string => {
  const value = form.get(name);
  return typeof value === "string" ? value.trim() : "";
};
const badId = (): StaffFormState => ({ status: "error", message: "That record could not be found." });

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
const refreshOrder = (orderId: string) => {
  revalidatePath(`/admin/orders/${orderId}`);
  revalidatePath("/admin/orders");
  revalidatePath("/admin");
};

export async function createSimpleOrderAction(_previous: StaffFormState, formData: FormData): Promise<StaffFormState> {
  return run("/admin/orders/new", "orders.create", formData, async ({ api }) => {
    const customerId = field(formData, "customer_id");
    if (!isUuid(customerId)) return { status: "error", fieldErrors: { customer_id: "Choose the customer first." } };
    const parsed = parseSimpleOrder(formData, customerId);
    if (!parsed.ok) return { status: "error", fieldErrors: parsed.errors };
    const key = parseIdempotencyKey(formData);
    if (!key) return { status: "error", message: STALE_FORM_MESSAGE };
    // The deposit the schedule asks for on this total, worked out by the database and handed back to it in the same call (its own safeguard against a stale form).
    const deposit = await api.previewDeposit(parsed.value.totalMinor);
    const { id, replayed } = await api.createSimpleOrder(customerId, parsed.value.orderType, parsed.value.description, parsed.value.packages, parsed.value.totalMinor, key, deposit.amount_minor);
    revalidatePath("/admin/orders");
    revalidatePath("/admin");
    return { status: "success", message: replayed ? "This order was already created, so nothing was added again." : "The order was created.", href: `/admin/orders/${id}` };
  });
}

export async function addPackageAction(_previous: StaffFormState, formData: FormData): Promise<StaffFormState> {
  const orderId = field(formData, "order_id");
  return run(`/admin/orders/${isUuid(orderId) ? orderId : ""}`, "tracking.publish", formData, async ({ api }) => {
    if (!isUuid(orderId)) return badId();
    const { position } = await api.addOrderPackage(orderId);
    revalidatePath(`/admin/orders/${orderId}`);
    return { status: "success", message: `Package ${position} was added.` };
  });
}

export async function updatePackageAction(_previous: StaffFormState, formData: FormData): Promise<StaffFormState> {
  const orderId = field(formData, "order_id");
  const packageId = field(formData, "package_id");
  return run(`/admin/orders/${isUuid(orderId) ? orderId : ""}`, "tracking.publish", formData, async ({ api }) => {
    if (!isUuid(orderId) || !isUuid(packageId)) return badId();
    const parsed = parsePackageUpdate(formData);
    if (!parsed.ok) return { status: "error", fieldErrors: parsed.errors };
    const { changed } = await api.updateOrderPackage(packageId, parsed.value.trackingNumber, parsed.value.carrier, parsed.value.status, parsed.value.message);
    revalidatePath(`/admin/orders/${orderId}`);
    return { status: "success", message: changed ? "The package was updated." : "Nothing was different, so nothing was added." };
  });
}

export async function addCostSimpleAction(_previous: StaffFormState, formData: FormData): Promise<StaffFormState> {
  const orderId = field(formData, "order_id");
  return run(`/admin/orders/${isUuid(orderId) ? orderId : ""}`, "finance.manage", formData, async ({ api }) => {
    if (!isUuid(orderId)) return badId();
    const parsed = parseSimpleCost(formData);
    if (!parsed.ok) return { status: "error", fieldErrors: parsed.errors };
    const entryId = parseEntryId(formData);
    if (!entryId) return { status: "error", message: STALE_FORM_MESSAGE };
    const { replayed } = await api.addOrderCostSimple(orderId, entryId, parsed.value.vendor, parsed.value.description, parsed.value.amountMinor);
    refreshOrder(orderId);
    return { status: "success", message: replayed ? "This cost was already saved, so nothing was added again." : "The cost was saved." };
  });
}

/** The compact removal of a cost: the entry is voided, never deleted, and stays in its history. The reason is written by the system. */
export async function removeCostSimpleAction(_previous: StaffFormState, formData: FormData): Promise<StaffFormState> {
  const orderId = field(formData, "order_id");
  const costId = field(formData, "cost_id");
  return run(`/admin/orders/${isUuid(orderId) ? orderId : ""}`, "finance.manage", formData, async ({ api }) => {
    if (!isUuid(orderId) || !isUuid(costId)) return badId();
    const version = parseExpectedVersion(formData);
    if (version === null) return { status: "error", message: STALE_FORM_MESSAGE };
    await api.voidOrderCost(costId, version, "Removed by the owner");
    refreshOrder(orderId);
    return { status: "success", message: "The cost was removed. It stays in the order's history." };
  });
}

export async function addPaymentSimpleAction(_previous: StaffFormState, formData: FormData): Promise<StaffFormState> {
  const orderId = field(formData, "order_id");
  return run(`/admin/orders/${isUuid(orderId) ? orderId : ""}`, "payments.record", formData, async ({ api }) => {
    if (!isUuid(orderId)) return badId();
    const parsed = parseSimplePayment(formData);
    if (!parsed.ok) return { status: "error", fieldErrors: parsed.errors };
    const { type, method, amountMinor } = parsed.value;
    if (type === "paylater") {
      // A PayLater approval is not money received: it is kept apart, and the paid amount and the balance do not move.
      await api.recordPayLater(orderId, method, amountMinor);
      refreshOrder(orderId);
      return { status: "success", message: "The PayLater approval was recorded. It is not counted as received until the money arrives." };
    }
    const key = parseIdempotencyKey(formData);
    const expectedPaid = parseExpectedPaid(formData);
    if (!key || expectedPaid === null) return { status: "error", message: STALE_FORM_MESSAGE };
    const { replayed } = await api.recordPayment(orderId, LEDGER_PURPOSE[type], amountMinor, method, null, null, key, expectedPaid);
    refreshOrder(orderId);
    revalidatePath("/admin/payments");
    return { status: "success", message: replayed ? "This payment was already recorded, so nothing was added again." : "The payment was recorded." };
  });
}

/** The compact reversal of a payment: the original entry is kept and an opposite entry is added. The reason is written by the system. */
export async function reversePaymentSimpleAction(_previous: StaffFormState, formData: FormData): Promise<StaffFormState> {
  const orderId = field(formData, "order_id");
  const paymentId = field(formData, "payment_id");
  return run(`/admin/orders/${isUuid(orderId) ? orderId : ""}`, "payments.reverse", formData, async ({ api }) => {
    if (!isUuid(orderId) || !isUuid(paymentId)) return badId();
    await api.reversePayment(paymentId, "Reversed by the owner");
    refreshOrder(orderId);
    revalidatePath("/admin/payments");
    return { status: "success", message: "The payment was reversed. The original entry stays in the history." };
  });
}
