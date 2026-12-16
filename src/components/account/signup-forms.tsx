"use client";

/**
 * The check-your-email page's button (PLAT-0022): "Send the link again" needs no typing, shows a live mm:ss pause when the auth service asks for one, and cannot be pressed twice by accident.
 * The address is never in this component: the server reads it from the cookie of the browser that signed up.
 */
import { useActionState, useEffect, useState } from "react";
import { resendSignupLinkAction } from "@/lib/accounts/server/actions";
import { formatCountdown, type ResendState } from "@/lib/accounts/shared/signup";
import { Notice } from "./ui";

const idle: ResendState = { status: "idle" };

export function ResendLinkButton({ secondsLeft: initial = 0 }: { secondsLeft?: number }) {
  const [state, action, pending] = useActionState(resendSignupLinkAction, idle);
  const [left, setLeft] = useState(initial);
  // A new answer from the server restarts the countdown (a sent link, or the pause the auth service asked for).
  const [seen, setSeen] = useState<ResendState>(idle);
  if (state !== seen) {
    setSeen(state);
    if (state.status === "sent" || state.status === "cooldown") setLeft(state.retryAfter);
  }
  useEffect(() => {
    if (left <= 0) return;
    const t = setTimeout(() => setLeft((n) => Math.max(0, n - 1)), 1000);
    return () => clearTimeout(t);
  }, [left]);
  const waiting = left > 0;
  return (
    <form action={action} className="flex flex-col gap-3" data-testid="resend-link-form">
      {state.status === "sent" ? <Notice tone="success">{state.message}</Notice> : null}
      {state.status === "error" ? <Notice tone="error">{state.message}</Notice> : null}
      {waiting ? (
        <p role="status" aria-live="polite" className="text-sm text-text-secondary" data-testid="resend-countdown">
          You can request another confirmation email in <span className="font-mono font-semibold text-white">{formatCountdown(left)}</span>.
        </p>
      ) : null}
      <button type="submit" disabled={pending || waiting} aria-busy={pending} className="btn-sheen btn-red inline-flex min-h-[3.25rem] w-full items-center justify-center rounded-full px-6 py-3 text-sm font-semibold disabled:opacity-60" data-testid="resend-link">
        {pending ? "Sending…" : "Send the link again"}
      </button>
    </form>
  );
}
