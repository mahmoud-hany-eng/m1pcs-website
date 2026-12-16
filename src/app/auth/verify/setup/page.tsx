import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { AuthCard } from "@/components/account/AccountShell";
import { ConfirmPasswordForm, SetupAuthenticator } from "@/components/account/security-forms";
import { requireSignedIn } from "@/lib/accounts/server/guard";
import { getAuthStatus, readVerifiedAuth } from "@/lib/accounts/server/second-step";
import { authCall } from "@/lib/staff/gateway";
import { customerAccountsGate } from "@/lib/accounts/shared/flag";
import { isSecondStepEnforced } from "@/lib/accounts/shared/second-step";

export const dynamic = "force-dynamic";

/**
 * First-time authenticator setup from the sign-in (PLAT-0021-B). Reached only AFTER the e-mail code was verified: the page needs a fully verified customer session, then the same password
 * confirmation and the same enrolment as the Security page (the database refuses an enrolment from any other session). When it is done the customer goes on to the dashboard.
 */
export default async function SetupFromSignInPage() {
  if (!customerAccountsGate(process.env).enabled || !isSecondStepEnforced(process.env)) notFound();
  const { supabase } = await requireSignedIn("/auth/verify/setup");
  const status = await getAuthStatus(supabase);
  if (!status?.verified) redirect("/auth/verify");
  if (status.authenticator_enabled) redirect("/account");
  const auth = await readVerifiedAuth(supabase);
  let fresh = false;
  try {
    fresh = auth ? await authCall<boolean>(auth, "reauth_fresh") : false;
  } catch {
    fresh = false;
  }
  return (
    <AuthCard title="Set up your authenticator" description="Your email is verified. Confirm your password, then add the authenticator app to your account.">
      <ConfirmPasswordForm fresh={fresh} />
      {fresh ? <SetupAuthenticator finishToAccount /> : null}
      <Link href="/account" className="inline-flex min-h-[2.75rem] items-center text-sm text-text-secondary underline-offset-2 hover:text-white hover:underline" data-testid="skip-setup">
        Skip for now
      </Link>
    </AuthCard>
  );
}
