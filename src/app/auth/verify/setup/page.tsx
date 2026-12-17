import { notFound, redirect } from "next/navigation";
import { AuthCard } from "@/components/account/AccountShell";
import { ConfirmPasswordForm, SetupAuthenticator } from "@/components/account/security-forms";
import { skipOnboardingAction } from "@/lib/accounts/server/actions";
import { requireSignedIn } from "@/lib/accounts/server/guard";
import { getAuthStatus, readVerifiedAuth } from "@/lib/accounts/server/second-step";
import { authCall } from "@/lib/staff/gateway";
import { customerAccountsGate } from "@/lib/accounts/shared/flag";
import { isSecondStepEnforced } from "@/lib/accounts/shared/second-step";

export const dynamic = "force-dynamic";

/**
 * First-time authenticator setup from the sign-in or the signup (PLAT-0021-B, PLAT-0022). Reached only after the e-mail code (or the signup confirmation) proved the session: the database
 * then holds a 20-minute window for THIS session (admin.auth_enroll_allowed) and the QR code appears at once, with no second password entry. If the window has run out, the password is asked
 * for again, exactly as on the Security page.
 */
export default async function SetupFromSignInPage() {
  if (!customerAccountsGate(process.env).enabled || !isSecondStepEnforced(process.env)) notFound();
  const { supabase } = await requireSignedIn("/auth/verify/setup");
  const status = await getAuthStatus(supabase);
  if (!status?.verified) redirect("/auth/verify");
  if (status.authenticator_enabled) redirect("/auth/continue");
  const auth = await readVerifiedAuth(supabase);
  let allowed = false;
  try {
    allowed = auth ? await authCall<boolean>(auth, "enroll_allowed") : false;
  } catch {
    allowed = false;
  }
  return (
    <AuthCard title="Set up your authenticator" description={allowed ? "Scan the QR code with your authenticator app, then enter the six-digit code it shows." : "For your security this step timed out. Confirm your password to continue."}>
      {allowed ? <SetupAuthenticator finishToAccount autoStart /> : <ConfirmPasswordForm fresh={false} />}
      {/* "Skip for now" ends the onboarding choice (so "Secure your account" is not offered again) and goes on to the profile step: no password, no email code. */}
      <form action={skipOnboardingAction}>
        <button type="submit" className="inline-flex min-h-[2.75rem] items-center text-sm text-text-secondary underline-offset-2 hover:text-white hover:underline" data-testid="skip-setup">
          Skip for now
        </button>
      </form>
    </AuthCard>
  );
}
