import { notFound, redirect } from "next/navigation";
import { AuthCard } from "@/components/account/AccountShell";
import { BackToSignIn, ChooseAuthenticatorLink, ChooseEmailForm } from "@/components/account/second-step-forms";
import { createSupabaseServerClient } from "@/lib/accounts/server/client";
import { resolveAfterSignIn } from "@/lib/accounts/server/post-auth";
import { getAuthStatus } from "@/lib/accounts/server/second-step";
import { customerAccountsGate } from "@/lib/accounts/shared/flag";
import { isSecondStepEnforced, AFTER_SECOND_STEP } from "@/lib/accounts/shared/second-step";
import { signInUrl } from "@/lib/accounts/shared/redirect";

export const dynamic = "force-dynamic";

/**
 * The second sign-in step for a customer (PLAT-0021-B). After the password the customer ALWAYS chooses how to verify; nothing is sent until they choose email. Staff never see this page:
 * they are sent on to their own second step.
 */
export default async function VerifyPage() {
  if (!customerAccountsGate(process.env).enabled || !isSecondStepEnforced(process.env)) notFound();
  const supabase = await createSupabaseServerClient();
  if (!supabase) notFound();
  const route = await resolveAfterSignIn(undefined);
  if (route.kind === "sign_in") redirect(signInUrl(route.reason));
  if (route.kind === "go" && route.to.startsWith("/admin")) redirect(route.to);
  const status = await getAuthStatus(supabase);
  if (!status) redirect(signInUrl("required"));
  if (!status.password_authenticated) redirect(signInUrl("password_required"));
  if (status.verified) redirect(AFTER_SECOND_STEP);

  return (
    <AuthCard title="Verify your sign-in" description="Choose how you would like to verify your identity.">
      <div className="flex flex-col gap-4" data-testid="method-choice">
        <ChooseEmailForm tone="red">Verify using an email OTP</ChooseEmailForm>
        {status.authenticator_enabled ? (
          <ChooseAuthenticatorLink />
        ) : (
          <ChooseEmailForm tone="glass" setup>
            Set up your authenticator app
          </ChooseEmailForm>
        )}
      </div>
      <BackToSignIn />
    </AuthCard>
  );
}
