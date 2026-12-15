"use client";

/**
 * The second sign-in step's forms (PLAT-0021): the six-digit code (the e-mail code or the authenticator code), "send a code", and the resend countdown. They hold no session and no secret: the
 * browser sends the typed digits, and the server decides everything else. A numeric keyboard on a phone, paste of a code with spaces, the browser's one-time-code autofill and a visible
 * label and error make the code box usable by keyboard and screen reader.
 */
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

function SubmitButton({ pending, children, pendingLabel }: { pending: boolean; children: React.ReactNode; pendingLabel: string }) {
  return (
    <button type="submit" disabled={pending} aria-busy={pending} className={`${button} btn-red disabled:opacity-60`}>
      {pending ? pendingLabel : children}
    </button>
  );
}

/** The six digits. `kind` only changes the labels; both screens submit the same field. */
export function CodeForm({ kind }: { kind: "email" | "authenticator" }) {
  const [state, action, pending] = useActionState(kind === "email" ? verifyEmailCodeAction : verifyAuthenticatorAction, idleState);
  const [code, setCode] = useState("");
  const error = fieldError(state, "code");
  return (
    <form action={action} className="flex flex-col gap-4" noValidate data-testid={`${kind}-code-form`}>
      <Feedback state={state} />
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
      <SubmitButton pending={pending} pendingLabel="Checking…">
        Verify and sign in
      </SubmitButton>
    </form>
  );
}

/** A form with no fields whose only job is to send a code (the choice on the method screen, "send a new code", and "email me a code"). */
export function SendCodeForm({ label, secondsLeft = 0, tone = "red" }: { label: string; secondsLeft?: number; tone?: "red" | "glass" }) {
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
