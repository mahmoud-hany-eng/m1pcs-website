import Link from "next/link";
import { notFound } from "next/navigation";
import { AuthCard } from "@/components/account/AccountShell";
import { ApproveForm } from "@/components/account/handoff-forms";
import { readApproveToken } from "@/lib/accounts/server/signup-handoff";
import { customerAccountsGate } from "@/lib/accounts/shared/flag";
import { isSecondStepEnforced } from "@/lib/accounts/shared/second-step";

export const dynamic = "force-dynamic";

/**
 * The other device of a two-device signup (PLAT-0023): the confirmation link was opened here, so the address IS confirmed, but this device gets no session. To let the computer that started the signup
 * continue, the person types the six-digit code that computer shows. A browser without the approval cookie (nobody confirmed here, the attempt ended, or the page was opened by hand) just gets the
 * way to the ordinary sign-in.
 */
export default async function ApprovePage() {
  if (!customerAccountsGate(process.env).enabled || !isSecondStepEnforced(process.env)) notFound();
  const token = await readApproveToken();
  if (!token) {
    return (
      <AuthCard title="Nothing to approve here" description="This page is only for finishing a sign-up that was started on another device.">
        <p className="text-sm text-text-secondary">If you confirmed your email, you can sign in with your email and password.</p>
        <Link href="/auth/sign-in?reason=confirmed" className="btn-sheen btn-red inline-flex min-h-[3.25rem] w-full items-center justify-center rounded-full px-6 py-3 text-sm font-semibold">
          Go to sign in
        </Link>
      </AuthCard>
    );
  }
  return (
    <AuthCard title="Your email is confirmed" description="One more step: approve the sign-up on the computer where you started it.">
      <ApproveForm />
    </AuthCard>
  );
}
