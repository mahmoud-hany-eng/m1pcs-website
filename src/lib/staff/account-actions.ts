"use server";
import "server-only";

import { requireStaff } from "./session";
import { echoValues, type StaffFormState } from "./form-state";
import { DENIED, failureState } from "./outcomes";
import { RECORDS_DELETE_PERMISSION } from "./synthetic-cleanup";
import { isUuid } from "./validation";
import type { UnlinkedPlan } from "./types";

const BAD_FORM: StaffFormState = { status: "error", message: "The form was incomplete. Nothing was deleted." };

// ---------------------------------------------------------------------------------------------------------------------------------------------------
// Website logins that no customer record uses (PLAT-0023). Owner only (records.delete): these actions act on the LOGIN, never on a customer record.
// Same rules as above: requireStaff first, the permission before any database call, one function through the gateway that authorizes again (permission, authenticator)
// and recomputes eligibility under a lock at execution time, and a fixed sentence or a business-rule message as the answer.
// ---------------------------------------------------------------------------------------------------------------------------------------------------
export type UnlinkedPlanState = { ok: true; plan: UnlinkedPlan } | { ok: false; message: string; verify?: boolean };

export async function previewUnlinkedAccountAction(userId: unknown): Promise<UnlinkedPlanState> {
  const ctx = await requireStaff("/admin/accounts");
  if (!ctx.can(RECORDS_DELETE_PERMISSION)) return { ok: false, message: DENIED };
  if (typeof userId !== "string" || !isUuid(userId)) return { ok: false, message: "That website login was not understood. Nothing was changed." };
  try {
    return { ok: true, plan: await ctx.api.unlinkedAccountPreview(userId) };
  } catch (error) {
    const failed = failureState(error);
    return { ok: false, message: failed.status === "error" && failed.message ? failed.message : "Something went wrong. Nothing was changed.", ...(failed.status === "error" && failed.verify ? { verify: true } : {}) };
  }
}

/** Permanently deletes ONE website login that is not linked to any customer record, after the preview and the explicit confirmation. Eligibility is checked again by the database at this moment. */
export async function deleteUnlinkedAccountAction(_previous: StaffFormState, formData: FormData): Promise<StaffFormState> {
  const ctx = await requireStaff("/admin/accounts");
  const failed = (state: StaffFormState): StaffFormState => (state.status === "error" && !state.values ? { ...state, values: echoValues(formData) } : state);
  if (!ctx.can(RECORDS_DELETE_PERMISSION)) return failed({ status: "error", message: DENIED });
  const userId = formData.get("user_id");
  const fingerprint = formData.get("fingerprint");
  const typed = formData.get("typed_confirmation");
  if (typeof userId !== "string" || !isUuid(userId) || typeof fingerprint !== "string" || !/^[0-9a-f]{32}$/.test(fingerprint) || typeof typed !== "string" || typed.length > 200 || formData.get("acknowledge") !== "yes") return failed(BAD_FORM);
  try {
    const result = await ctx.api.unlinkedAccountDelete(userId, fingerprint, typed);
    if (!result.ok || !result.auth_removal_confirmed) return failed({ status: "error", message: "The website login could not be confirmed as removed. Reload the list to see whether it is still there." });
    return {
      status: "success",
      message: "The website login was deleted.",
      details: ["The authentication tables were read back in the same step: the login no longer exists. Its email address can register again.", "No customer record was touched. One audit entry was added with the login's identifier and counts only."],
    };
  } catch (error) {
    return failed(failureState(error));
  }
}
