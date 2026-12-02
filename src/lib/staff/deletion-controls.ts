import "server-only";
/**
 * Whether the Customers and Orders pages may show their Select and Delete controls to this person right now. All four must be true, in this order, and each is cheap:
 *   1. the website's own gate (SYNTHETIC_CLEANUP_ENABLED, never Production, the project it names is the one this website talks to);
 *   2. the person holds synthetic.cleanup (the owner, nobody else);
 *   3. the database says the cleanup is installed WITH the selection functions and its own marker is enabled (a read-only status call).
 * Anything unknown (the call fails, the functions are not installed, an older install) is "no": the controls are simply not drawn, and the pages look exactly as before.
 * The controls are a convenience only: every action behind them checks all of this again, and the database checks it a third time.
 */
import type { StaffContext } from "./session";
import { settle } from "./settle";
import { RECORDS_DELETE_PERMISSION, SYNTHETIC_CLEANUP_PERMISSION, syntheticCleanupGate } from "./synthetic-cleanup";

export async function deletionControlsAvailable({ api, can }: Pick<StaffContext, "api" | "can">): Promise<boolean> {
  // Administrative deletion (records.delete, owner only, applied with the migrations) needs nothing else: no marker, no environment switch. The database checks it again.
  if (can(RECORDS_DELETE_PERMISSION)) return true;
  if (!syntheticCleanupGate(process.env).available) return false;
  if (!can(SYNTHETIC_CLEANUP_PERMISSION)) return false;
  const status = await settle(() => api.syntheticStatus());
  return status.ok && status.value.installed === true && status.value.enabled === true && status.value.selection === true;
}

/**
 * Why the controls are NOT drawn, for the one person who would expect them: shown only when the website gate is open and the person holds the permission, and only after
 * deletionControlsAvailable said no. Fixed text: it never carries a value. (An ordinary staff member, or a website where the tool is not meant to exist, gets null.)
 */
export async function deletionControlsNotice({ api, can }: Pick<StaffContext, "api" | "can">): Promise<string | null> {
  if (!syntheticCleanupGate(process.env).available) return null;
  if (!can(SYNTHETIC_CLEANUP_PERMISSION)) return null;
  const status = await settle(() => api.syntheticStatus());
  if (!status.ok) return "Delete and Select are hidden: the test-data cleanup status could not be read from the database just now. Reload; if it persists, open Test data.";
  if (status.value.installed !== true || status.value.selection !== true) return "Delete and Select are hidden: the DEV-only test-data cleanup is not fully installed on this database (the selection functions are missing).";
  if (status.value.enabled !== true) return "Delete and Select are hidden: the DEV-only test-data cleanup is installed but switched OFF on this database (its marker is disabled), so nothing can be deleted. Only the database owner can switch it on, deliberately, as described in supabase/dev-only/README.md; see Test data.";
  return null;
}
