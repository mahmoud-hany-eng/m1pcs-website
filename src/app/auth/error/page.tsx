import Link from "next/link";
import { AuthCard } from "@/components/account/AccountShell";
import { ResendForm } from "@/components/account/forms";
import { ResendLinkButton } from "@/components/account/signup-forms";
import { readSignupContext } from "@/lib/accounts/server/signup-context";
import { secondsLeft } from "@/lib/accounts/shared/signup";

type SearchParams = Promise<Record<string, string | string[] | undefined>>;

/**
 * Where a confirmation link that did not work ends. There are only two messages and neither says why a link failed:
 * a link that was used, expired or never existed all look the same.
 */
export default async function AuthErrorPage({ searchParams }: { searchParams: SearchParams }) {
  const params = await searchParams;
  const reason = Array.isArray(params.reason) ? params.reason[0] : params.reason;
  const unavailable = reason === "unavailable";
  // A sign-up in progress in THIS browser: the new link goes to the address it started with, nothing is typed.
  const ctx = unavailable ? null : await readSignupContext();
  return (
    <AuthCard
      title={unavailable ? "We could not complete that" : "That link did not work"}
      description={
        unavailable
          ? "The sign-in service is not reachable right now. Please try again in a moment."
          : "The link may have expired or already been used. If you have already confirmed your email, sign in. Otherwise request a new link."
      }
      footer={
        <Link href="/auth/sign-in" className="font-semibold text-accent underline-offset-2 hover:underline">
          Go to sign in
        </Link>
      }
    >
      {unavailable ? null : ctx ? <ResendLinkButton secondsLeft={secondsLeft(ctx.sentAt)} /> : <ResendForm />}
    </AuthCard>
  );
}
