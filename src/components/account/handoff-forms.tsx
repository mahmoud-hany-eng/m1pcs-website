"use client";

/** The other device's one form (PLAT-0023): the six digits the computer shows. After a correct code this device is told to go back to the computer; it never receives a session. */
import Link from "next/link";
import { useActionState } from "react";
import { approveSignupHandoffAction, type ApproveState } from "@/lib/accounts/server/actions";
import { Notice } from "./ui";

const idle: ApproveState = { status: "idle" };

export function ApproveForm() {
  const [state, action, pending] = useActionState(approveSignupHandoffAction, idle);
  if (state.status === "approved") {
    return (
      <div className="flex flex-col gap-3 text-center" data-testid="handoff-approved-phone">
        <Notice tone="success">Approved. Your email address is confirmed.</Notice>
        <p className="text-sm text-text-secondary">Now go back to your computer: it will continue by itself. You do not need to do anything more on this device.</p>
      </div>
    );
  }
  return (
    <form action={action} className="flex flex-col gap-4" noValidate data-testid="approve-form">
      {state.status === "error" ? <Notice tone="error">{state.message}</Notice> : null}
      {state.status === "error" && state.ended ? (
        <Link href="/auth/sign-in?reason=confirmed" className="btn-sheen btn-red inline-flex min-h-[3.25rem] w-full items-center justify-center rounded-full px-6 py-3 text-sm font-semibold">
          Go to sign in
        </Link>
      ) : (
        <>
          <p className="text-sm text-text-secondary">Enter the six-digit approval code that your computer is showing. This makes sure you are approving the browser you started with.</p>
          <label htmlFor="approve-code" className="sr-only">
            Approval code
          </label>
          <input id="approve-code" name="code" inputMode="numeric" autoComplete="one-time-code" pattern="[0-9 ]*" maxLength={8} required className="min-h-[3.25rem] w-full rounded-glass-sm border border-border bg-black/30 px-4 text-center font-mono text-xl tracking-[0.3em] text-white" data-testid="approve-code" />
          <button type="submit" disabled={pending} aria-busy={pending} className="btn-sheen btn-red inline-flex min-h-[3.25rem] w-full items-center justify-center rounded-full px-6 py-3 text-sm font-semibold disabled:opacity-60" data-testid="approve-submit">
            {pending ? "Checking…" : "Approve"}
          </button>
          <Link href="/auth/sign-in?reason=confirmed" className="text-center text-sm text-text-secondary underline-offset-2 hover:text-white hover:underline" data-testid="approve-escape">
            Can&apos;t see the code? Your email is confirmed: sign in with your email and password instead.
          </Link>
        </>
      )}
    </form>
  );
}
