import "server-only";
/**
 * The confirmation link of a NEW signup, opened in the browser that signed up (PLAT-0022): the database accepts it once, for a brand-new account confirmed just now, only for the holder of the
 * secret that browser stored at signup. Anything else (another browser, an old account, a recovery link, a second use) returns false and the person signs in normally.
 */
import { authCall } from "@/lib/staff/gateway";
import type { AppSupabaseClient } from "./client";
import { clearSignupContext, readSignupContext } from "./signup-context";
import { finishSecondStep, readVerifiedAuth } from "./second-step";
import { isSecondStepEnforced } from "../shared/second-step";

export async function continueNewSignup(supabase: AppSupabaseClient, secretOverride?: string): Promise<boolean> {
  if (!isSecondStepEnforced(process.env)) return false;
  const ctx = secretOverride ? null : await readSignupContext();
  const secret = secretOverride ?? ctx?.secret;
  if (!secret) return false;
  const auth = await readVerifiedAuth(supabase);
  if (!auth) return false;
  try {
    const started = await authCall<{ expires_at?: string }>(auth, "start_signup_session", [secret]);
    if (!started?.expires_at) return false;
    await finishSecondStep(supabase, started.expires_at);
    await clearSignupContext();
    return true;
  } catch (error) {
    // The kind of failure only (never the secret, the address or a message).
    console.error(`[accounts] sign-up continuation did not complete (${(error as Error)?.name ?? "error"})`);
    return false;
  }
}

/**
 * A signup that was just continued goes STRAIGHT to the authenticator setup page: the database opens the first-enrolment window for this session (the confirmation itself was the proof, so no
 * password and no email code), and the page shows the QR code at once. False when the window could not be opened: the caller then uses the earlier "Secure your account" choice.
 */
export async function openSetupAfterSignup(supabase: AppSupabaseClient): Promise<boolean> {
  const auth = await readVerifiedAuth(supabase);
  if (!auth) return false;
  try {
    return (await authCall<boolean>(auth, "onboarding_pending")) === true && (await authCall<boolean>(auth, "open_first_enrollment")) === true;
  } catch {
    return false;
  }
}
