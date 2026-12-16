import Link from "next/link";
import { redirect } from "next/navigation";
import { AuthCard } from "@/components/account/AccountShell";
import { SignInForm } from "@/components/account/forms";
import { Notice } from "@/components/account/ui";
import { signInNotice } from "@/lib/accounts/shared/auth-errors";
import { safeNextPath } from "@/lib/accounts/shared/redirect";
import { SignOutForm } from "@/components/account/AccountShell";
import { resolveAfterSignIn } from "@/lib/accounts/server/post-auth";
import { getSession } from "@/lib/accounts/server/session";
import { getAuthStatus } from "@/lib/accounts/server/second-step";
import { isSecondStepEnforced } from "@/lib/accounts/shared/second-step";

type SearchParams = Promise<Record<string, string | string[] | undefined>>;
const first = (value: string | string[] | undefined) => (Array.isArray(value) ? value[0] : value);

export default async function SignInPage({ searchParams }: { searchParams: SearchParams }) {
  const params = await searchParams;
  // `next` is checked here and again when the form is submitted: only a path inside /account or /admin is ever followed. An empty `next` means
  // "no particular page": the router then chooses the dashboard that belongs to the person.
  const next = safeNextPath(first(params.next), "");
  const session = await getSession();
  let routerUnavailable = false;
  if (session.state === "signed_in") {
    // Already signed in: the same router as after a password. A failed staff check is shown, never read as "customer".
    const route = await resolveAfterSignIn(next);
    // A session that came only from an email link (a confirmation) has no password step and cannot open the account: the account page would send it straight back here. It is not a reason to
    // leave this page; the form below signs in properly (PLAT-0022-B).
    let linkOnly = false;
    if (route.kind === "go" && !route.to.startsWith("/admin") && isSecondStepEnforced(process.env)) {
      const status = await getAuthStatus(session.supabase);
      linkOnly = Boolean(status && !status.verified && !status.password_authenticated);
    }
    if (route.kind === "go" && !linkOnly) redirect(route.to);
    routerUnavailable = route.kind === "unavailable";
  }
  const notice = signInNotice(first(params.reason));

  return (
    <AuthCard
      title="Welcome back"
      footer={
        <p>
          New here?{" "}
          <Link href="/auth/sign-up" className="font-semibold text-accent underline-offset-2 hover:underline">
            Create account
          </Link>
        </p>
      }
    >
      {notice ? <Notice tone={first(params.reason) === "expired" ? "error" : "info"}>{notice}</Notice> : null}
      {session.state === "unavailable" ? <Notice tone="error">We could not reach the sign-in service just now. Please try again in a moment.</Notice> : null}
      {routerUnavailable ? (
        <>
          <Notice tone="error">You are signed in, but we could not check where to take you just now. Nothing was changed. Please try again in a moment.</Notice>
          <SignOutForm />
        </>
      ) : null}
      <SignInForm next={next} />
      <p className="-mt-2 text-center text-sm">
        <Link href="/auth/forgot-password" className="text-text-secondary underline-offset-2 hover:text-white hover:underline">
          Forgot password?
        </Link>
      </p>
    </AuthCard>
  );
}
