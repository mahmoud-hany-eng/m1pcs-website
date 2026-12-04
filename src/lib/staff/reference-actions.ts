"use server";
import "server-only";

/**
 * The owner gives an order its existing official number (PLAT-0012). The order is chosen by the owner on its own page, never matched by a name; the database checks the
 * format, that no other order holds the number, and keeps the old reference (it still finds the order in searches).
 */
import { revalidatePath } from "next/cache";
import { echoValues, type StaffFormState } from "./form-state";
import { DENIED, failureState } from "./outcomes";
import { requireStaff } from "./session";
import { isUuid } from "./validation";

const field = (form: FormData, name: string): string => {
  const value = form.get(name);
  return typeof value === "string" ? value.trim() : "";
};

export async function assignOrderReferenceAction(_previous: StaffFormState, formData: FormData): Promise<StaffFormState> {
  const ctx = await requireStaff("/admin/orders");
  const orderId = field(formData, "order_id");
  const ref = field(formData, "official_ref");
  const failed = (state: StaffFormState): StaffFormState => (state.status === "error" && !state.values ? { ...state, values: echoValues(formData) } : state);
  if (!ctx.can("references.manage")) return failed({ status: "error", message: DENIED });
  if (!isUuid(orderId)) return failed({ status: "error", message: "This order could not be identified. Reload the page." });
  if (!/^\d{2}1\d{3,}$/.test(ref)) return failed({ status: "error", fieldErrors: { official_ref: "An official order number is the year, a 1 and at least three digits, for example 261007." } });
  try {
    const done = await ctx.api.assignOrderReference(orderId, ref);
    revalidatePath("/admin/orders");
    revalidatePath(`/admin/orders/${orderId}`);
    return { status: "success", message: `This order now has the official number ${done.order_ref}. Its previous number (${done.previous_ref}) still finds it in searches.` };
  } catch (error) {
    return failed(failureState(error));
  }
}
