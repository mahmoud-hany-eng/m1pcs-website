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
import { SYNTHETIC_CLEANUP_PERMISSION, syntheticCleanupGate } from "./synthetic-cleanup";

export async function deletionControlsAvailable({ api, can }: Pick<StaffContext, "api" | "can">): Promise<boolean> {
  if (!syntheticCleanupGate(process.env).available) return false;
  if (!can(SYNTHETIC_CLEANUP_PERMISSION)) return false;
  const status = await settle(() => api.syntheticStatus());
  return status.ok && status.value.installed === true && status.value.enabled === true && status.value.selection === true;
}
