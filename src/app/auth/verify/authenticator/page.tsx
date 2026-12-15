import { notFound, redirect } from "next/navigation";
import { AuthCard } from "@/components/account/AccountShell";
import { BackToSignIn, CodeForm, SendCodeForm } from "@/components/account/second-step-forms";
import { createSupabaseServerClient } from "@/lib/accounts/server/client";
import { resolveAfterSignIn } from "@/lib/accounts/server/post-auth";
import { getAuthStatus } from "@/lib/accounts/server/second-step";
import { customerAccountsGate } from "@/lib/accounts/shared/flag";
import { isSecondStepEnforced, AFTER_SECOND_STEP } from "@/lib/accounts/shared/second-step";
import { signInUrl } from "@/lib/accounts/shared/redirect";

export const dynamic = "force-dynamic";

export default async function VerifyAuthenticatorPage() {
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
  if (!status.authenticator_enabled) redirect("/auth/verify");

  return (
    <AuthCard title="Authenticator verification" description="Open your authenticator app and enter the six-digit code for M1 Gaming PCs.">
      <CodeForm kind="authenticator" />
      <div className="flex flex-col gap-3 border-t border-border pt-4">
        <SendCodeForm label="Use email instead" tone="glass" />
        <BackToSignIn />
      </div>
    </AuthCard>
  );
}
