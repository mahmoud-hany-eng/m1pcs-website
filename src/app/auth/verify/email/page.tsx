import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { AuthCard } from "@/components/account/AccountShell";
import { BackToSignIn, CodeForm, SendCodeForm } from "@/components/account/second-step-forms";
import { createSupabaseServerClient } from "@/lib/accounts/server/client";
import { resolveAfterSignIn } from "@/lib/accounts/server/post-auth";
import { getAuthStatus } from "@/lib/accounts/server/second-step";
import { getSession } from "@/lib/accounts/server/session";
import { customerAccountsGate } from "@/lib/accounts/shared/flag";
import { isSecondStepEnforced, AFTER_SECOND_STEP, maskEmail } from "@/lib/accounts/shared/second-step";
import { signInUrl } from "@/lib/accounts/shared/redirect";

export const dynamic = "force-dynamic";

export default async function VerifyEmailPage() {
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
  // No live code (it expired, was used up or was never sent): back to the screen that sends one.
  if (!status.code_live) redirect("/auth/verify");
  const session = await getSession();
  const email = session.state === "signed_in" ? session.user.email : null;
  const sent = status.code_sent_at ? new Date(status.code_sent_at).getTime() : 0;
  const secondsLeft = Math.max(0, Math.ceil((sent + 60_000 - Date.now()) / 1000));

  return (
    <AuthCard title="Verify your sign-in" description={`We sent a six-digit code to ${maskEmail(email)}. It expires in 10 minutes.`}>
      <CodeForm kind="email" />
      <div className="flex flex-col gap-3 border-t border-border pt-4">
        <SendCodeForm label="Send a new code" secondsLeft={secondsLeft} tone="glass" />
        {status.authenticator_enabled ? (
          <Link href="/auth/verify/authenticator" className="text-sm text-accent underline-offset-2 hover:underline" data-testid="use-authenticator-instead">
            Use my authenticator app instead
          </Link>
        ) : null}
        <BackToSignIn />
      </div>
    </AuthCard>
  );
}
