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
import { StaffOperationError } from "./gateway";
import { DENIED, failureState } from "./outcomes";
import { isUuid, parseEntryId, parseExpectedPaid, parseExpectedVersion, parseIdempotencyKey, parsePricing, STALE_FORM_MESSAGE } from "./validation";
import { LEDGER_PURPOSE, entryType, parseCashback, parsePackageContents, parsePackageUpdate, parsePaidNow, parseServiceOrder, parseSimpleCost, parseSimpleOrder, parseSimplePayment } from "./simplify";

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

/** A number the staff member typed: the year, a 1 and at least three digits (the database checks the year, use and reservation again). */
const ORDER_NUMBER = /^[0-9]{2}1[0-9]{3,}$/;
const ORDER_NUMBER_HINT = "An order number is the year, a 1 and at least three digits, for example 261020.";
/** What the database says about a number that cannot be used (its own words, shown under the Order number field instead of as a general error). */
const ORDER_NUMBER_MESSAGE = /^(The order number|The year in this order number|An order number is|Enter an order number)/;

/** Read only: is this number free? Consumes nothing. Used while the person is typing. */
export async function checkOrderNumberAction(reference: string): Promise<{ ok: boolean; problem: string | null }> {
  try {
    const ctx = await requireStaff("/admin/orders/new");
    if (!ctx.can("orders.create")) return { ok: false, problem: DENIED };
    const value = String(reference ?? "").trim().slice(0, 20);
    if (value === "") return { ok: true, problem: null };
    if (!ORDER_NUMBER.test(value)) return { ok: false, problem: ORDER_NUMBER_HINT };
    const result = await ctx.api.checkOrderRef(value);
    return { ok: result.ok, problem: result.problem };
  } catch {
    // The check is advice: the database checks the number again when the order is saved.
    return { ok: true, problem: null };
  }
}

export async function createSimpleOrderAction(_previous: StaffFormState, formData: FormData): Promise<StaffFormState> {
  return run("/admin/orders/new", "orders.create", formData, async ({ api }): Promise<StaffFormState> => {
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
    // The order number: left as suggested (or empty) means "the next free number, chosen when the order is saved"; a different one is a chosen number, checked by the database again.
    const typed = field(formData, "order_number");
    const suggested = field(formData, "suggested_order_number");
    const chosen = typed !== "" && typed !== suggested ? typed : null;
    if (chosen !== null && !ORDER_NUMBER.test(chosen)) return { status: "error", fieldErrors: { order_number: ORDER_NUMBER_HINT } };
    let created: { id: string; replayed: boolean };
    try {
      created = chosen
        ? await api.createSimpleOrderPricedNumbered(
            customerId, parsed.value.orderType, parsed.value.description, parsed.value.packages, parsed.value.totalMinor, key,
            pricing.value.discount, pricing.value.redeemPoints, pricing.value.expectedNetMinor, pricing.value.expectedDepositMinor, chosen,
          )
        : await api.createSimpleOrderPriced(
            customerId, parsed.value.orderType, parsed.value.description, parsed.value.packages, parsed.value.totalMinor, key,
            pricing.value.discount, pricing.value.redeemPoints, pricing.value.expectedNetMinor, pricing.value.expectedDepositMinor,
          );
    } catch (error) {
      // A number that is taken, reserved or invalid is shown under the field. Nothing was created and no number was used up; the person picks another and saves again.
      if (error instanceof StaffOperationError && ORDER_NUMBER_MESSAGE.test(error.message)) return { status: "error", fieldErrors: { order_number: error.message } };
      throw error;
    }
    const { id, replayed } = created;
    // No revalidatePath (as for order status and deletion): it could leave the button on "Creating…" after the order was saved. The form opens the new order with a full load.
    return { status: "success", message: replayed ? "This order was already created, so nothing was added again." : "The order was created.", href: `/admin/orders/${id}` };
  });
}

export async function createServiceOrderAction(_previous: StaffFormState, formData: FormData): Promise<StaffFormState> {
  return run("/admin/orders/new", "orders.create", formData, async ({ api, can }): Promise<StaffFormState> => {
    const customerId = field(formData, "customer_id");
    if (!isUuid(customerId)) return { status: "error", fieldErrors: { customer_id: "Choose the customer first." } };
    const parsed = parseServiceOrder(formData);
    if (!parsed.ok) return { status: "error", fieldErrors: parsed.errors };
    const key = parseIdempotencyKey(formData);
    if (!key) return { status: "error", message: STALE_FORM_MESSAGE };
    if (parsed.value.complete && !(can("payments.record") && can("orders.transition"))) return { status: "error", message: DENIED };
    const { id, replayed } = await api.createServiceOrder(customerId, parsed.value.description, parsed.value.priceMinor, key, parsed.value.complete, parsed.value.method, parsed.value.reference);
    const done = parsed.value.complete ? "The service was recorded, paid and completed." : "The service was recorded. Record the payment on the order when it arrives.";
    return { status: "success", message: replayed ? "This service was already recorded, so nothing was added again." : done, href: `/admin/orders/${id}` };
  });
}

export async function completeServiceOrderAction(_previous: StaffFormState, formData: FormData): Promise<StaffFormState> {
  const orderId = field(formData, "order_id");
  return run(`/admin/orders/${isUuid(orderId) ? orderId : ""}`, "orders.transition", formData, async ({ api, can }): Promise<StaffFormState> => {
    if (!isUuid(orderId)) return badId();
    const owed = parseExpectedPaid(formData);
    if (owed === null) return { status: "error", message: STALE_FORM_MESSAGE };
    const received = formData.get("received") === "yes";
    const method = field(formData, "method");
    if (owed > 0) {
      if (!can("payments.record")) return { status: "error", message: DENIED };
      if (!received) return { status: "error", fieldErrors: { received: "Tick the box to confirm the payment was received." } };
      if (!["cash", "card", "fawran"].includes(method)) return { status: "error", fieldErrors: { method: "Choose how the payment was received." } };
    }
    const { replayed } = await api.completeServiceOrder(orderId, owed > 0 ? method : null, owed, received, field(formData, "reference").slice(0, 100) || null);
    // No revalidatePath (as for creating an order): it can leave the button on "Saving…". The form reloads the order with a full load.
    return { status: "success", message: replayed ? "This service was already completed, so nothing was added again." : "The service is completed.", href: `/admin/orders/${orderId}` };
  });
}

export async function addPackageAction(_previous: StaffFormState, formData: FormData): Promise<StaffFormState> {
  const orderId = field(formData, "order_id");
  return run(`/admin/orders/${isUuid(orderId) ? orderId : ""}`, "tracking.publish", formData, async ({ api }) => {
    if (!isUuid(orderId)) return badId();
    const { package_id: newId, position } = await api.addOrderPackage(orderId);
    revalidatePath(`/admin/orders/${orderId}`);
    return { status: "success", message: `Package ${position} was added.`, packageId: newId };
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
    // A label typed in the form is saved with it, so it is never silently lost. It writes no tracking update and tells nobody.
    let labelSaved = false;
    if (formData.has("contents")) {
      const label = parsePackageContents(formData);
      if (!label.ok) return { status: "error", fieldErrors: label.errors };
      labelSaved = (await api.setPackageContents(packageId, label.value)).changed;
    }
    const { changed } = await api.updateOrderPackage(packageId, parsed.value.trackingNumber, parsed.value.carrier, parsed.value.status, parsed.value.message, parsed.value.location, share);
    revalidatePath(`/admin/orders/${orderId}`);
    if (!changed && labelSaved) return { status: "success", message: "The package label was saved. Nothing was added to the tracking and the customer was not told." };
    return { status: "success", message: changed ? "The package was updated." : "Nothing was different, so nothing was added." };
  });
}

/** Saves the package's contents label on its own: no tracking update is invented and the customer is not told. Admin only. */
export async function setPackageContentsAction(_previous: StaffFormState, formData: FormData): Promise<StaffFormState> {
  const orderId = field(formData, "order_id");
  const packageId = field(formData, "package_id");
  return run(`/admin/orders/${isUuid(orderId) ? orderId : ""}`, "tracking.publish", formData, async ({ api }) => {
    if (!isUuid(orderId) || !isUuid(packageId)) return badId();
    const parsed = parsePackageContents(formData);
    if (!parsed.ok) return { status: "error", fieldErrors: parsed.errors };
    const { changed } = await api.setPackageContents(packageId, parsed.value);
    revalidatePath(`/admin/orders/${orderId}`);
    return { status: "success", message: changed ? (parsed.value ? "The package label was saved." : "The package label was cleared.") : "The label was already like that.", packageId };
  });
}

/** Deletes one package. The database refuses the last one, archives the package's history first and closes the numbering. */
export async function deletePackageAction(_previous: StaffFormState, formData: FormData): Promise<StaffFormState> {
  const orderId = field(formData, "order_id");
  const packageId = field(formData, "package_id");
  return run(`/admin/orders/${isUuid(orderId) ? orderId : ""}`, "tracking.publish", formData, async ({ api }) => {
    if (!isUuid(orderId) || !isUuid(packageId)) return badId();
    const result = await api.deleteOrderPackage(packageId);
    revalidatePath(`/admin/orders/${orderId}`);
    return { status: "success", message: "The package was deleted. Its history is kept in the order's records.", packageId: result.selected_package_id ?? undefined };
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

// PLAT-0026: no revalidation in this action. It used to re-render the whole order page inside its own answer (115 to 125 KB measured), and the form stayed "Saving…" until all of it had
// arrived. The answer is now a few bytes; the form refreshes the rows and totals itself, in a separate step (SimpleCostForm).
export async function addCostSimpleAction(_previous: StaffFormState, formData: FormData): Promise<StaffFormState> {
  const orderId = field(formData, "order_id");
  return run(`/admin/orders/${isUuid(orderId) ? orderId : ""}`, "finance.manage", formData, async ({ api }) => {
    if (!isUuid(orderId)) return badId();
    const entryId = parseEntryId(formData);
    if (entryType(formData) === "paid_now") {
      // The owner's private tracker: it is stored apart from the costs, the cashback and every payment, and only its own total changes.
      const parsed = parsePaidNow(formData);
      if (!parsed.ok) return { status: "error", fieldErrors: parsed.errors };
      if (!entryId) return { status: "error", message: STALE_FORM_MESSAGE };
      await api.addOrderPaidNow(orderId, entryId, parsed.value.description, parsed.value.amountMinor);
      return { status: "success", message: "The amount was saved. It is a private note: it changes no cost, payment or balance." };
    }
    if (entryType(formData) === "cashback") {
      const parsed = parseCashback(formData);
      if (!parsed.ok) return { status: "error", fieldErrors: parsed.errors };
      if (!entryId) return { status: "error", message: STALE_FORM_MESSAGE };
      const { replayed } = await api.addOrderCashback(orderId, entryId, parsed.value.vendor, parsed.value.description, parsed.value.amountMinor);
      return { status: "success", message: replayed ? "This cashback was already saved, so nothing was added again." : "The cashback was saved. It reduces the direct costs; it is not a payment from the customer." };
    }
    const parsed = parseSimpleCost(formData);
    if (!parsed.ok) return { status: "error", fieldErrors: parsed.errors };
    if (!entryId) return { status: "error", message: STALE_FORM_MESSAGE };
    const { replayed } = await api.addOrderCostSimple(orderId, entryId, parsed.value.vendor, parsed.value.description, parsed.value.amountMinor);
    return { status: "success", message: replayed ? "This cost was already saved, so nothing was added again." : "The cost was saved." };
  });
}

/**
 * Draws the order page's rows and totals again, as an action of its own (PLAT-0026). The Add Cost save answers at once; the form then calls this, in a separate step, so the button never waits
 * for the page. (An in-app router refresh asked for right after an action is not reliably completed by Next 15.5, an action's own revalidation is.) It changes nothing and reads nothing private.
 */
export async function refreshOrderViewAction(orderId: string): Promise<void> {
  if (!isUuid(orderId)) return;
  await requireStaff(`/admin/orders/${orderId}`);
  revalidatePath(`/admin/orders/${orderId}`);
}

/** Removes a private "Amount paid now" entry: it is voided (kept in the history) and leaves the total. */
export async function removePaidNowAction(_previous: StaffFormState, formData: FormData): Promise<StaffFormState> {
  const orderId = field(formData, "order_id");
  const entryId = field(formData, "paid_now_id");
  return run(`/admin/orders/${isUuid(orderId) ? orderId : ""}`, "finance.manage", formData, async ({ api }) => {
    if (!isUuid(orderId) || !isUuid(entryId)) return badId();
    const version = parseExpectedVersion(formData);
    if (version === null) return { status: "error", message: STALE_FORM_MESSAGE };
    await api.voidOrderPaidNow(entryId, version, "Removed by the owner");
    revalidatePath(`/admin/orders/${orderId}`);
    return { status: "success", message: "The entry was removed. It stays in the order's history." };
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
