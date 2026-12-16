"use client";

/**
 * The second sign-in step's forms (PLAT-0021): the six-digit code (the e-mail code or the authenticator code), "send a code", and the resend countdown. They hold no session and no secret: the
 * browser sends the typed digits, and the server decides everything else. A numeric keyboard on a phone, paste of a code with spaces, the browser's one-time-code autofill and a visible
 * label and error make the code box usable by keyboard and screen reader.
 */
import Link from "next/link";
import { useActionState, useEffect, useState } from "react";
import { idleState, type FormState } from "@/lib/accounts/shared/form-state";
import { cancelSecondStepAction, sendEmailCodeAction, verifyAuthenticatorAction, verifyEmailCodeAction } from "@/lib/accounts/server/actions";
import { FieldWrapper } from "@/components/forms/FieldWrapper";
import { TextInput } from "@/components/forms/TextInput";
import { Notice } from "./ui";

const fieldError = (state: FormState, field: string): string | undefined => (state.status === "error" ? state.fieldErrors?.[field] : undefined);

function Feedback({ state }: { state: FormState }) {
  if (state.status === "error" && state.message) return <Notice tone="error">{state.message}</Notice>;
  if (state.status === "success") return <Notice tone="success">{state.message}</Notice>;
  return null;
}

const button = "btn-sheen inline-flex min-h-[2.75rem] items-center justify-center rounded-full px-6 py-3 text-sm font-semibold";

function SubmitButton({ pending, children, pendingLabel, full = false }: { pending: boolean; children: React.ReactNode; pendingLabel: string; full?: boolean }) {
  return (
    <button type="submit" disabled={pending} aria-busy={pending} className={`${button} btn-red disabled:opacity-60 ${full ? "w-full" : ""}`}>
      {pending ? pendingLabel : children}
    </button>
  );
}

/** The six digits. `kind` only changes the labels; both screens submit the same field. */
export function CodeForm({ kind, then }: { kind: "email" | "authenticator"; then?: "setup" }) {
  const [state, action, pending] = useActionState(kind === "email" ? verifyEmailCodeAction : verifyAuthenticatorAction, idleState);
  const [code, setCode] = useState("");
  const error = fieldError(state, "code");
  return (
    <form action={action} className="flex flex-col gap-4" noValidate data-testid={`${kind}-code-form`}>
      <Feedback state={state} />
      {then === "setup" ? <input type="hidden" name="then" value="setup" /> : null}
      <FieldWrapper label={kind === "email" ? "Six-digit code from your email" : "Six-digit code from your authenticator app"} htmlFor={`${kind}-code`} required>
        <TextInput
          id={`${kind}-code`}
          name="code"
          value={code}
          // Digits only, spaces and dashes from a pasted code removed, never more than six.
          onChange={(e) => setCode(e.target.value.replace(/[^0-9]/g, "").slice(0, 6))}
          onPaste={(e) => {
            e.preventDefault();
            setCode(e.clipboardData.getData("text").replace(/[^0-9]/g, "").slice(0, 6));
          }}
          type="text"
          inputMode="numeric"
          pattern="[0-9]*"
          autoComplete="one-time-code"
          maxLength={6}
          autoFocus
          required
          aria-invalid={Boolean(error)}
          aria-describedby={`${kind}-code-error`}
          className="text-center font-mono !text-2xl tracking-[0.5em]"
        />
        {error ? (
          <p id={`${kind}-code-error`} role="alert" className="text-xs text-error">
            {error}
          </p>
        ) : null}
      </FieldWrapper>
      <SubmitButton pending={pending} pendingLabel="Checking…" full>
        Verify
      </SubmitButton>
    </form>
  );
}

/** A form with no fields whose only job is to send a code (the choice on the method screen, "send a new code", and "email me a code"). */
export function SendCodeForm({ label, secondsLeft = 0, tone = "red", then }: { label: string; secondsLeft?: number; tone?: "red" | "glass"; then?: "setup" }) {
  const [state, action, pending] = useActionState(sendEmailCodeAction, idleState);
  const [left, setLeft] = useState(secondsLeft);
  useEffect(() => {
    if (left <= 0) return;
    const t = setTimeout(() => setLeft((n) => Math.max(0, n - 1)), 1000);
    return () => clearTimeout(t);
  }, [left]);
  return (
    <form action={action} className="flex flex-col gap-2" data-testid="send-code-form">
      <Feedback state={state} />
      {then === "setup" ? <input type="hidden" name="then" value="setup" /> : null}
      <button type="submit" disabled={pending || left > 0} aria-busy={pending} className={`${button} ${tone === "red" ? "btn-red" : "btn-glass"} disabled:opacity-60`}>
        {pending ? "Sending…" : left > 0 ? `${label} (${left}s)` : label}
      </button>
    </form>
  );
}

/** "Back to sign in": ends this sign-in completely. */
export function BackToSignIn() {
  return (
    <form action={cancelSecondStepAction}>
      <button type="submit" className="inline-flex min-h-[2.75rem] items-center text-sm text-text-secondary underline-offset-2 hover:text-white hover:underline" data-testid="back-to-sign-in">
        Back to sign in
      </button>
    </form>
  );
}

const methodButton = "btn-sheen inline-flex min-h-[3.25rem] w-full items-center justify-center gap-3 rounded-full px-6 py-3 text-center text-sm font-semibold disabled:opacity-60";

function MailIcon() {
  return (
    <svg aria-hidden="true" viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      <rect x="3" y="5" width="18" height="14" rx="2.5" />
      <path d="m4 7 8 6 8-6" />
    </svg>
  );
}
function ShieldIcon() {
  return (
    <svg aria-hidden="true" viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      <path d="M12 3 5 6v5.5c0 4.2 2.9 7.6 7 9.5 4.1-1.9 7-5.3 7-9.5V6l-7-3Z" />
      <path d="m9 12 2 2 4-4" />
    </svg>
  );
}

/** Verification method 1: the e-mail is sent only when this button is pressed. With `setup`, the e-mail code is the first step of setting up an authenticator. */
export function ChooseEmailForm({ setup = false, children, tone }: { setup?: boolean; children: React.ReactNode; tone: "red" | "glass" }) {
  const [state, action, pending] = useActionState(sendEmailCodeAction, idleState);
  return (
    <form action={action} className="flex flex-col gap-2" data-testid={setup ? "choose-setup-form" : "choose-email-form"}>
      <input type="hidden" name="from" value="method" />
      {setup ? <input type="hidden" name="then" value="setup" /> : null}
      <button type="submit" disabled={pending} aria-busy={pending} className={`${methodButton} ${tone === "red" ? "btn-red" : "btn-glass"}`} data-testid={setup ? "choose-setup" : "choose-email"}>
        {setup ? <ShieldIcon /> : <MailIcon />}
        {pending ? "Sending the code…" : children}
      </button>
      <Feedback state={state} />
    </form>
  );
}

/** Verification method 2 for a customer who already has an authorized authenticator: no e-mail is sent. */
export function ChooseAuthenticatorLink() {
  return (
    <Link href="/auth/verify/authenticator" className={`${methodButton} btn-glass`} data-testid="choose-authenticator">
      <ShieldIcon />
      Verify using your authenticator app
    </Link>
  );
}

export function BackToMethods() {
  return (
    <Link href="/auth/verify" className="inline-flex min-h-[2.75rem] items-center text-sm text-text-secondary underline-offset-2 hover:text-white hover:underline" data-testid="back-to-methods">
      Back to verification methods
    </Link>
  );
}

export { MailIcon, ShieldIcon };
