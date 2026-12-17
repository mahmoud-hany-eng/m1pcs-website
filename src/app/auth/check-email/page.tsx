import Link from "next/link";
import { AuthCard } from "@/components/account/AccountShell";
import { HandoffWatch } from "@/components/account/handoff-watch";
import { ResendLinkButton } from "@/components/account/signup-forms";
import { readSignupContext } from "@/lib/accounts/server/signup-context";
import { maskEmail } from "@/lib/accounts/shared/second-step";
import { secondsLeft } from "@/lib/accounts/shared/signup";

export const dynamic = "force-dynamic";

/**
 * After sign-up (PLAT-0022). The address is not asked for again: the server remembers it in an HttpOnly cookie of this browser, shows it masked, and "Send the link again" uses it. A browser
 * without that cookie (another device, an old visit) is told to start again; this page never takes an address, so it cannot be used to probe for accounts.
 */
export default async function CheckEmailPage() {
  const ctx = await readSignupContext();
  return (
    <AuthCard
      title="Check your email"
      description="Open the confirmation link we sent to your email to finish creating your account."
      footer={
        <p>
          Already confirmed?{" "}
          <Link href="/auth/sign-in" className="font-semibold text-accent underline-offset-2 hover:underline">
            Sign in
          </Link>
          .
        </p>
      }
    >
      {ctx ? (
        <>
          <p className="text-center text-sm text-text-secondary" data-testid="signup-address">
            Sent to <span className="font-semibold text-white">{maskEmail(ctx.email)}</span>
          </p>
          <p className="text-center font-display text-base font-semibold text-white">Haven&apos;t received your confirmation link?</p>
          <ResendLinkButton secondsLeft={secondsLeft(ctx.sentAt)} />
          {ctx.code ? <HandoffWatch code={ctx.code} /> : null}
          <p className="text-center text-xs text-text-muted">It can take a minute to arrive. Look in your spam folder too. The link works once.</p>
        </>
      ) : (
        <p className="text-sm text-text-secondary">We could not find a sign-up in progress in this browser. Please start again or sign in.</p>
      )}
      <p className="text-center text-sm text-text-secondary">
        Wrong email?{" "}
        <Link href="/auth/sign-up" className="font-semibold text-accent underline-offset-2 hover:underline" data-testid="start-again">
          Start again
        </Link>
      </p>
    </AuthCard>
  );
}
