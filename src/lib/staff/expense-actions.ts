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
import { parseExpense, parseRecurring } from "./expenses";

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
// PLAT-0028: the save actions below answer at once and do NOT revalidate (a save's answer used to carry the re-rendered page, and the form could sit on "Saving…" until it had been drawn).
// The form asks for the page to be drawn again with refreshExpensesViewAction, a separate step that starts after the save has settled.

export async function addExpenseAction(_previous: StaffFormState, formData: FormData): Promise<StaffFormState> {
  return run(formData, async ({ api }) => {
    const entryId = parseEntryId(formData);
    const parsed = parseExpense(formData, qatarToday());
    if (!parsed.ok) return { status: "error", fieldErrors: parsed.errors };
    if (!entryId) return { status: "error", message: STALE_FORM_MESSAGE };
    const result = await api.addExpense(entryId, parsed.value);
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
    return { status: "success", message: result.changed ? "The expense was corrected." : "Nothing was changed." };
  });
}

export async function deleteExpenseAction(_previous: StaffFormState, formData: FormData): Promise<StaffFormState> {
  return run(formData, async ({ api }) => {
    const expenseId = id(formData, "expense_id");
    if (!expenseId) return { status: "error", message: "That expense could not be found." };
    await api.deleteExpense(expenseId);
    return { status: "success", message: "The expense was removed. It no longer counts in any total; the removal is kept in the audit log." };
  });
}

/** Saves a recurring schedule. It creates NO expense: the daily job posts each entry on its own date. */
export async function addRecurringExpenseAction(_previous: StaffFormState, formData: FormData): Promise<StaffFormState> {
  return run(formData, async ({ api }) => {
    const entryId = parseEntryId(formData);
    const parsed = parseRecurring(formData, qatarToday());
    if (!parsed.ok) return { status: "error", fieldErrors: parsed.errors };
    if (!entryId) return { status: "error", message: STALE_FORM_MESSAGE };
    const result = await api.addRecurringExpense(entryId, parsed.value);
    return {
      status: "success",
      message: result.replayed ? "This schedule was already saved, so nothing was added again." : `The schedule was saved. Nothing is recorded yet: the first entry is added automatically on ${result.next_due}.`,
    };
  });
}

/** Stops a schedule for good: no future entry is made; every entry already posted stays. */
export async function stopRecurringExpenseAction(_previous: StaffFormState, formData: FormData): Promise<StaffFormState> {
  return run(formData, async ({ api }) => {
    const scheduleId = id(formData, "schedule_id");
    if (!scheduleId) return { status: "error", message: "That recurring expense could not be found." };
    const result = await api.stopRecurringExpense(scheduleId);
    return { status: "success", message: result.stopped ? "Stopped. No future entries will be made; past expenses stay." : "This recurring expense was already stopped." };
  });
}

/** Draws the Expenses page and the Overview again after a save. Changes and reads nothing; the session guard only keeps it from being called by a stranger. */
export async function refreshExpensesViewAction(): Promise<void> {
  await requireStaff("/admin/expenses");
  revalidatePath("/admin/expenses");
  revalidatePath("/admin");
}
