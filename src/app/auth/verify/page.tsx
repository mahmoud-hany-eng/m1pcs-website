import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { AuthCard } from "@/components/account/AccountShell";
import { BackToSignIn, SendCodeForm } from "@/components/account/second-step-forms";
import { Notice } from "@/components/account/ui";
import { createSupabaseServerClient } from "@/lib/accounts/server/client";
import { resolveAfterSignIn } from "@/lib/accounts/server/post-auth";
import { getAuthStatus } from "@/lib/accounts/server/second-step";
import { customerAccountsGate } from "@/lib/accounts/shared/flag";
import { isSecondStepEnforced, AFTER_SECOND_STEP } from "@/lib/accounts/shared/second-step";
import { signInUrl } from "@/lib/accounts/shared/redirect";

export const dynamic = "force-dynamic";

/**
 * The second sign-in step for a customer. With an authenticator the customer chooses how to verify (the authenticator is recommended; the e-mail is sent only if it is chosen); without one
 * the e-mail code is sent when the password was accepted and this page only offers to send it again if that did not happen. Staff never see it: they are sent on to their own second step.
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
  if (!status.authenticator_enabled && status.code_live) redirect("/auth/verify/email");

  return (
    <AuthCard title="Verify your sign-in" description="Your password was right. One more step keeps your account safe.">
      {status.authenticator_enabled ? (
        <div className="flex flex-col gap-4" data-testid="method-choice">
          <Link href="/auth/verify/authenticator" className="btn-sheen btn-red inline-flex min-h-[2.75rem] flex-col items-center justify-center rounded-full px-6 py-3 text-center text-sm font-semibold" data-testid="choose-authenticator">
            Use my authenticator app
            <span className="text-xs font-normal opacity-90">Recommended</span>
          </Link>
          <SendCodeForm label="Email me a code instead" tone="glass" />
        </div>
      ) : (
        <div className="flex flex-col gap-4">
          <Notice tone="info">We will email a six-digit code to the address on your account.</Notice>
          <SendCodeForm label="Email me a code" />
        </div>
      )}
      <BackToSignIn />
    </AuthCard>
  );
}
