import { notFound, redirect } from "next/navigation";
import { AuthCard } from "@/components/account/AccountShell";
import { BackToMethods, BackToSignIn, CodeForm, SendCodeForm } from "@/components/account/second-step-forms";
import { createSupabaseServerClient } from "@/lib/accounts/server/client";
import { resolveAfterSignIn } from "@/lib/accounts/server/post-auth";
import { getAuthStatus } from "@/lib/accounts/server/second-step";
import { getSession } from "@/lib/accounts/server/session";
import { customerAccountsGate } from "@/lib/accounts/shared/flag";
import { isSecondStepEnforced, AFTER_SECOND_STEP, maskEmail } from "@/lib/accounts/shared/second-step";
import { signInUrl } from "@/lib/accounts/shared/redirect";

export const dynamic = "force-dynamic";

export default async function VerifyEmailPage({ searchParams }: { searchParams: Promise<{ then?: string }> }) {
  const then = (await searchParams).then === "setup" ? ("setup" as const) : undefined;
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
    <AuthCard title="Verify your email" description={`Enter the six-digit code we sent to ${maskEmail(email)}. It works once and expires in 10 minutes.`}>
      <CodeForm kind="email" then={then} />
      <div className="flex flex-col gap-3 border-t border-border pt-4">
        <SendCodeForm label="Resend code" secondsLeft={secondsLeft} tone="glass" then={then} />
        <BackToMethods />
        <BackToSignIn />
      </div>
    </AuthCard>
  );
}
