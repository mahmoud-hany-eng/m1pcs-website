import { notFound, redirect } from "next/navigation";
import { AuthCard } from "@/components/account/AccountShell";
import { OnboardingChoices } from "@/components/account/onboarding-forms";
import { requireSignedIn } from "@/lib/accounts/server/guard";
import { readVerifiedAuth } from "@/lib/accounts/server/second-step";
import { authCall } from "@/lib/staff/gateway";
import { customerAccountsGate } from "@/lib/accounts/shared/flag";
import { isSecondStepEnforced } from "@/lib/accounts/shared/second-step";

export const dynamic = "force-dynamic";

/**
 * "Secure your account": shown once, right after a NEW signup was confirmed in the browser that signed up (the database holds the single-use continuation). Anyone else, and anyone who has
 * already chosen, goes on to the ordinary router.
 */
export default async function WelcomePage() {
  if (!customerAccountsGate(process.env).enabled || !isSecondStepEnforced(process.env)) notFound();
  const { supabase } = await requireSignedIn("/auth/welcome");
  const auth = await readVerifiedAuth(supabase);
  let pending = false;
  try {
    pending = auth ? await authCall<boolean>(auth, "onboarding_pending") : false;
  } catch {
    pending = false;
  }
  if (!pending) redirect("/auth/continue");
  return (
    <AuthCard title="Secure your account" description="Add an extra layer of protection and verify future sign-ins using an authenticator app.">
      <p className="text-center font-display text-lg font-semibold text-white">Would you like to set up an authenticator app?</p>
      <OnboardingChoices />
    </AuthCard>
  );
}
