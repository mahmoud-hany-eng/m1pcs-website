"use server";
import "server-only";

/**
 * Server Actions of the synthetic test-data cleanup (DEV only; docs/project-memory/architecture/SYNTHETIC_CLEANUP.md). Every action, without exception:
 *   1. goes through `run()`, which asks `requireStaff` first (404 when the admin area is off or the person is not staff, a sign-in or second-factor page otherwise);
 *   2. then asks the environment gate (SYNTHETIC_CLEANUP_ENABLED, never on Production, the project it names must be the one this website is connected to) and the permission
 *      `synthetic.cleanup`, which only the owner holds, BEFORE any database call is made;
 *   3. reads its form on the server and takes nothing from it but a record id, the fingerprint of the preview the person saw, the words they typed and one acknowledgement;
 *      the impact, the confirmation phrase and every decision are the DATABASE's, recomputed under a lock;
 *   4. calls ONE function through the staff gateway, which authorizes again in PostgreSQL (permission, second factor, enabled marker);
 *   5. answers with a fixed sentence or a business-rule message written for staff, never a raw database error.
 * There is no bulk action, no "delete all" and no way to name a table, a column or a set of ids: one customer or one import batch per call.
 */
import { revalidatePath } from "next/cache";
import { requireStaff, type StaffContext } from "./session";
import { echoValues, type StaffFormState } from "./form-state";
import { DENIED, failureState } from "./outcomes";
import { GATE_MESSAGE, SYNTHETIC_CLEANUP_PERMISSION, describeResult, readDeletionForm, syntheticCleanupGate } from "./synthetic-cleanup";

const BAD_FORM: StaffFormState = { status: "error", message: "The form was incomplete. Nothing was deleted." };

/** Runs one action as the verified owner, with the gate and the permission checked first, and turns every failure into a safe message. */
async function run(nextPath: string, formData: FormData, work: (ctx: StaffContext) => Promise<StaffFormState>): Promise<StaffFormState> {
  const ctx = await requireStaff(nextPath);
  // Whatever goes wrong, what was typed goes back to the form (never the confirmation words: echoValues leaves those out).
  const failed = (state: StaffFormState): StaffFormState => (state.status === "error" && !state.values ? { ...state, values: echoValues(formData) } : state);
  const gate = syntheticCleanupGate(process.env);
  if (!gate.available) return failed({ status: "error", message: GATE_MESSAGE[gate.reason] });
  // The database checks the permission again; this only avoids a round trip and gives a clear message.
  if (!ctx.can(SYNTHETIC_CLEANUP_PERMISSION)) return failed({ status: "error", message: DENIED });
  try {
    return failed(await work(ctx));
  } catch (error) {
    return failed(failureState(error));
  }
}

const refreshEverything = () => {
  // A deletion changes what every list and total shows.
  for (const path of ["/admin", "/admin/customers", "/admin/orders", "/admin/payments", "/admin/loyalty", "/admin/import", "/admin/audit", "/admin/test-data"]) revalidatePath(path);
};

export async function deleteTestCustomerAction(_previous: StaffFormState, formData: FormData): Promise<StaffFormState> {
  const form = readDeletionForm(formData, "customer_id");
  return run(`/admin/test-data/customers/${form?.id ?? ""}`, formData, async ({ api }) => {
    if (!form) return BAD_FORM;
    const result = await api.syntheticCustomerDelete(form.id, form.fingerprint, form.typed, form.acknowledge);
    refreshEverything();
    return { status: "success", ...describeResult(result) };
  });
}

export async function deleteImportBatchAction(_previous: StaffFormState, formData: FormData): Promise<StaffFormState> {
  const form = readDeletionForm(formData, "batch_id");
  return run(`/admin/test-data/batches/${form?.id ?? ""}`, formData, async ({ api }) => {
    if (!form) return BAD_FORM;
    const result = await api.syntheticBatchDelete(form.id, form.fingerprint, form.typed, form.acknowledge);
    refreshEverything();
    return { status: "success", ...describeResult(result) };
  });
}
