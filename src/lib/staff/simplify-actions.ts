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
import { isUuid, parseEntryId, parseExpectedPaid, parseExpectedVersion, parseIdempotencyKey, parsePricing, STALE_FORM_MESSAGE } from "./validation";
import { LEDGER_PURPOSE, entryType, parseCashback, parsePackageUpdate, parseSimpleCost, parseSimpleOrder, parseSimplePayment } from "./simplify";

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
    // The Pricing & Rewards fields (discount, reason, points and the figures the screen showed) are read in the same pass, so one answer carries every field error.
    const pricing = parsePricing(formData);
    if (!parsed.ok || !pricing.ok) {
      if (!pricing.ok && "stale" in pricing && parsed.ok) return { status: "error", message: STALE_FORM_MESSAGE };
      return { status: "error", fieldErrors: { ...(parsed.ok ? {} : parsed.errors), ...(!pricing.ok && "errors" in pricing ? pricing.errors : {}) } };
    }
    const key = parseIdempotencyKey(formData);
    if (!key) return { status: "error", message: STALE_FORM_MESSAGE };
    // The discount (owner only, with its reason) and the points are applied by the database in the same transaction as the order, together or not at all. The deposit is worked
    // out on the GROSS price. The order is refused if the payable amount or the deposit the person saw is not what the database now works out. A repeat with the same key (a double
    // click, a retry after a timeout) returns the order that was already created and spends the points once.
    const { id, replayed } = await api.createSimpleOrderPriced(
      customerId, parsed.value.orderType, parsed.value.description, parsed.value.packages, parsed.value.totalMinor, key,
      pricing.value.discount, pricing.value.redeemPoints, pricing.value.expectedNetMinor, pricing.value.expectedDepositMinor,
    );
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
    // The checkbox is an explicit choice only when the form says it was shown; otherwise the visibility stays exactly as it is.
    const share = formData.get("share_present") === "1" ? formData.get("share_tracking") === "yes" : null;
    const { changed } = await api.updateOrderPackage(packageId, parsed.value.trackingNumber, parsed.value.carrier, parsed.value.status, parsed.value.message, parsed.value.location, share);
    revalidatePath(`/admin/orders/${orderId}`);
    return { status: "success", message: changed ? "The package was updated." : "Nothing was different, so nothing was added." };
  });
}

/** The Add Cost form takes two kinds of entry: a purchase cost (as before) or cashback received (a separate credit; the database nets it into the direct cost). */
/** After Live Tracking: the owner's correction of a package's shipment history. A reason is required; the database checks the permission and audits it. */
export async function correctPackageAction(_previous: StaffFormState, formData: FormData): Promise<StaffFormState> {
  const orderId = field(formData, "order_id");
  const packageId = field(formData, "package_id");
  return run(`/admin/orders/${isUuid(orderId) ? orderId : ""}`, "tracking.correct", formData, async ({ api }) => {
    if (!isUuid(orderId) || !isUuid(packageId)) return badId();
    const parsed = parsePackageUpdate(formData);
    if (!parsed.ok) return { status: "error", fieldErrors: parsed.errors };
    const reason = field(formData, "reason");
    if (reason.length < 3 || reason.length > 500) return { status: "error", fieldErrors: { reason: "Give the reason for the correction (3 to 500 characters)." } };
    await api.correctPackageUpdate(packageId, parsed.value.trackingNumber, parsed.value.carrier, parsed.value.status, parsed.value.message, parsed.value.location, reason);
    revalidatePath(`/admin/orders/${orderId}`);
    return { status: "success", message: "The correction was added to the shipment history, marked as a correction for the customer." };
  });
}

/** DEV test-record deletion: the owner designates (or un-designates) one order as a test order. The database refuses it unless its DEV marker is on, and for an imported historical order. */
export async function setTestOrderAction(_previous: StaffFormState, formData: FormData): Promise<StaffFormState> {
  const orderId = field(formData, "order_id");
  return run(`/admin/orders/${isUuid(orderId) ? orderId : ""}`, "records.delete", formData, async ({ api }) => {
    if (!isUuid(orderId)) return badId();
    const isTest = field(formData, "is_test") === "yes";
    await api.setTestOrder(orderId, isTest);
    revalidatePath(`/admin/orders/${orderId}`);
    return { status: "success", message: isTest ? "Marked as a test order. It can now be deleted with its financial history from the Orders page." : "No longer marked as a test order. Its financial history is protected again." };
  });
}

export async function addCostSimpleAction(_previous: StaffFormState, formData: FormData): Promise<StaffFormState> {
  const orderId = field(formData, "order_id");
  return run(`/admin/orders/${isUuid(orderId) ? orderId : ""}`, "finance.manage", formData, async ({ api }) => {
    if (!isUuid(orderId)) return badId();
    const entryId = parseEntryId(formData);
    if (entryType(formData) === "cashback") {
      const parsed = parseCashback(formData);
      if (!parsed.ok) return { status: "error", fieldErrors: parsed.errors };
      if (!entryId) return { status: "error", message: STALE_FORM_MESSAGE };
      const { replayed } = await api.addOrderCashback(orderId, entryId, parsed.value.vendor, parsed.value.description, parsed.value.amountMinor);
      refreshOrder(orderId);
      return { status: "success", message: replayed ? "This cashback was already saved, so nothing was added again." : "The cashback was saved. It reduces the direct costs; it is not a payment from the customer." };
    }
    const parsed = parseSimpleCost(formData);
    if (!parsed.ok) return { status: "error", fieldErrors: parsed.errors };
    if (!entryId) return { status: "error", message: STALE_FORM_MESSAGE };
    const { replayed } = await api.addOrderCostSimple(orderId, entryId, parsed.value.vendor, parsed.value.description, parsed.value.amountMinor);
    refreshOrder(orderId);
    return { status: "success", message: replayed ? "This cost was already saved, so nothing was added again." : "The cost was saved." };
  });
}

/** The compact removal of a cashback entry: it is voided, never deleted, and stays in its history. */
export async function removeCashbackSimpleAction(_previous: StaffFormState, formData: FormData): Promise<StaffFormState> {
  const orderId = field(formData, "order_id");
  const cashbackId = field(formData, "cashback_id");
  return run(`/admin/orders/${isUuid(orderId) ? orderId : ""}`, "finance.manage", formData, async ({ api }) => {
    if (!isUuid(orderId) || !isUuid(cashbackId)) return badId();
    const version = parseExpectedVersion(formData);
    if (version === null) return { status: "error", message: STALE_FORM_MESSAGE };
    await api.voidOrderCashback(cashbackId, version, "Removed by the owner");
    refreshOrder(orderId);
    return { status: "success", message: "The cashback was removed. It stays in the order's history." };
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
