"use server";
import "server-only";

/**
 * Server Actions of the Expenses page (PLAT-0020), owner only. Same rules as every other staff action: the session guard first, a permission check for a clear message, server-side validation,
 * ONE staff function through the gateway (which authorizes again in PostgreSQL), and a fixed message for every failure. The paid amount, the orders and the reports are never read from a form.
 */
import { revalidatePath } from "next/cache";
import { requireStaff, type StaffContext } from "./session";
import { echoValues, type StaffFormState } from "./form-state";
import { DENIED, failureState } from "./outcomes";
import { STALE_FORM_MESSAGE, isUuid, parseEntryId } from "./validation";
import { qatarToday } from "./format";
import { parseExpense } from "./expenses";

const PERMISSION = "expenses.manage";
const id = (form: FormData, name: string): string | null => {
  const value = form.get(name);
  return typeof value === "string" && isUuid(value.trim()) ? value.trim() : null;
};

async function run(formData: FormData, work: (ctx: StaffContext) => Promise<StaffFormState>): Promise<StaffFormState> {
  const ctx = await requireStaff("/admin/expenses");
  const failed = (state: StaffFormState): StaffFormState => (state.status === "error" && !state.values ? { ...state, values: echoValues(formData) } : state);
  if (!ctx.can(PERMISSION)) return failed({ status: "error", message: DENIED });
  try {
    return failed(await work(ctx));
  } catch (error) {
    return failed(failureState(error));
  }
}
const refresh = () => {
  revalidatePath("/admin/expenses");
  revalidatePath("/admin");
};

export async function addExpenseAction(_previous: StaffFormState, formData: FormData): Promise<StaffFormState> {
  return run(formData, async ({ api }) => {
    const entryId = parseEntryId(formData);
    const parsed = parseExpense(formData, qatarToday());
    if (!parsed.ok) return { status: "error", fieldErrors: parsed.errors };
    if (!entryId) return { status: "error", message: STALE_FORM_MESSAGE };
    const result = await api.addExpense(entryId, parsed.value);
    refresh();
    return { status: "success", message: result.replayed ? "This expense was already saved, so nothing was added again." : "The expense was saved." };
  });
}

export async function updateExpenseAction(_previous: StaffFormState, formData: FormData): Promise<StaffFormState> {
  return run(formData, async ({ api }) => {
    const expenseId = id(formData, "expense_id");
    if (!expenseId) return { status: "error", message: "That expense could not be found." };
    const parsed = parseExpense(formData, qatarToday());
    if (!parsed.ok) return { status: "error", fieldErrors: parsed.errors };
    const result = await api.updateExpense(expenseId, parsed.value);
    refresh();
    return { status: "success", message: result.changed ? "The expense was corrected." : "Nothing was changed." };
  });
}

export async function deleteExpenseAction(_previous: StaffFormState, formData: FormData): Promise<StaffFormState> {
  return run(formData, async ({ api }) => {
    const expenseId = id(formData, "expense_id");
    if (!expenseId) return { status: "error", message: "That expense could not be found." };
    await api.deleteExpense(expenseId);
    refresh();
    return { status: "success", message: "The expense was removed. It no longer counts in any total; the removal is kept in the audit log." };
  });
}
