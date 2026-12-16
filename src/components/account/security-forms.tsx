"use client";

/** The Security page's forms (PLAT-0021): confirm the password, set up the authenticator app (QR code and manual key), remove it. They hold no secret except the one being shown to the person setting it up. */
import { useActionState, useEffect, useRef, useState, useTransition } from "react";
import { confirmAuthenticatorSetupAction, confirmPasswordAction, removeAuthenticatorAction, startAuthenticatorSetupAction } from "@/lib/accounts/server/actions";
import { idleSecurity, type SecurityState } from "@/lib/accounts/shared/security-state";
import { FieldWrapper } from "@/components/forms/FieldWrapper";
import { TextInput } from "@/components/forms/TextInput";
import { Notice } from "./ui";

const btn = "btn-sheen inline-flex min-h-[2.75rem] items-center justify-center rounded-full px-6 py-3 text-sm font-semibold disabled:opacity-60";

function Result({ state }: { state: SecurityState }) {
  if (state.status === "error") return <Notice tone="error">{state.message}</Notice>;
  if (state.status === "success") return <Notice tone="success">{state.message}</Notice>;
  return null;
}
const fieldMsg = (state: SecurityState, field: string) => (state.status === "error" && state.field === field ? state.message : undefined);

function CodeInput({ id, error }: { id: string; error?: string }) {
  const [code, setCode] = useState("");
  return (
    <FieldWrapper label="Six-digit code from your authenticator app" htmlFor={id} required>
      <TextInput
        id={id}
        name="code"
        value={code}
        onChange={(e) => setCode(e.target.value.replace(/[^0-9]/g, "").slice(0, 6))}
        onPaste={(e) => {
          e.preventDefault();
          setCode(e.clipboardData.getData("text").replace(/[^0-9]/g, "").slice(0, 6));
        }}
        inputMode="numeric"
        pattern="[0-9]*"
        autoComplete="one-time-code"
        maxLength={6}
        required
        aria-invalid={Boolean(error)}
        className="text-center font-mono !text-xl tracking-[0.4em]"
      />
      {error ? (
        <p role="alert" className="text-xs text-error">
          {error}
        </p>
      ) : null}
    </FieldWrapper>
  );
}

export function ConfirmPasswordForm({ fresh }: { fresh: boolean }) {
  const [state, action, pending] = useActionState(confirmPasswordAction, idleSecurity);
  if (fresh && state.status === "idle") return <Notice tone="success">Password confirmed. You can change your security settings for the next few minutes.</Notice>;
  return (
    <form action={action} className="flex flex-col gap-3" data-testid="confirm-password-form" noValidate>
      <Result state={state} />
      <FieldWrapper label="Confirm your password" htmlFor="sec-password" required hint="Needed before you change how your sign-in is protected.">
        <TextInput id="sec-password" name="password" type="password" autoComplete="current-password" required aria-invalid={Boolean(fieldMsg(state, "password"))} />
      </FieldWrapper>
      <button type="submit" disabled={pending} aria-busy={pending} className={`${btn} btn-glass self-start`}>
        {pending ? "Checking…" : "Confirm password"}
      </button>
    </form>
  );
}

export function SetupAuthenticator({ finishToAccount = false, autoStart = false }: { finishToAccount?: boolean; autoStart?: boolean }) {
  const [start, startAction, starting] = useActionState(startAuthenticatorSetupAction, idleSecurity);
  const [, startTransition] = useTransition();
  // The QR code appears by itself (no extra button). One request per page view: the ref stops a repeated render from creating a second factor; a reload makes a fresh one and the server discards the old.
  const requested = useRef(false);
  useEffect(() => {
    if (!autoStart || requested.current) return;
    requested.current = true;
    startTransition(() => startAction(new FormData()));
  }, [autoStart, startAction]);
  const [confirm, confirmAction, confirming] = useActionState(confirmAuthenticatorSetupAction, idleSecurity);
  if (confirm.status === "success") return <Result state={confirm} />;
  if (start.status === "enroll") {
    return (
      <div className="flex flex-col gap-4" data-testid="authenticator-setup">
        <p className="text-sm text-text-secondary">Scan this code with an authenticator app (for example Google Authenticator, Microsoft Authenticator, Authy or 1Password), then enter the six-digit code it shows.</p>
        {/* The code is an image of the secret, drawn by the auth service; it is never part of an address. */}
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src={start.qr} alt="QR code for your authenticator app" width={192} height={192} className="h-48 w-48 self-center rounded-lg bg-white p-2" />
        <div className="text-sm">
          <p className="text-text-muted">Cannot scan it? Type this key into the app instead:</p>
          <code className="mt-1 block break-all rounded-lg border border-border bg-black/30 px-3 py-2 font-mono text-base tracking-wider text-accent" data-testid="manual-key">
            {start.secret}
          </code>
        </div>
        <form action={confirmAction} className="flex flex-col gap-3" noValidate>
          <input type="hidden" name="factor_id" value={start.factorId} />
          {finishToAccount ? <input type="hidden" name="finish" value="account" /> : null}
          <Result state={confirm} />
          <CodeInput id="setup-code" error={fieldMsg(confirm, "code")} />
          <button type="submit" disabled={confirming} aria-busy={confirming} className={`${btn} btn-red ${finishToAccount ? "w-full" : "self-start"}`}>
            {confirming ? "Checking…" : finishToAccount ? "Verify" : "Turn on authenticator app"}
          </button>
        </form>
        <p className="text-xs text-text-muted">The authenticator app is switched on only after you enter a correct code. If you stop now, nothing is changed.</p>
      </div>
    );
  }
  if (autoStart && start.status === "idle") {
    return (
      <p role="status" className="text-sm text-text-secondary" data-testid="setup-preparing">
        Preparing your authenticator…
      </p>
    );
  }
  return (
    <form action={startAction} className="flex flex-col gap-3">
      <Result state={start} />
      <button type="submit" disabled={starting} aria-busy={starting} className={`${btn} btn-red self-start`} data-testid="setup-authenticator">
        {starting ? "Preparing…" : autoStart ? "Try again" : "Set up authenticator app"}
      </button>
    </form>
  );
}

export function RemoveAuthenticator({ canRemove }: { canRemove: boolean }) {
  const [state, action, pending] = useActionState(removeAuthenticatorAction, idleSecurity);
  if (state.status === "success") return <Result state={state} />;
  if (!canRemove) {
    return <p className="text-sm text-text-secondary">To remove the authenticator app, sign in with it first, then come back here. If you have lost it, you can still sign in with a code sent to your email address; contact us to have it removed.</p>;
  }
  return (
    <form action={action} className="flex flex-col gap-3" noValidate data-testid="remove-authenticator-form">
      <Result state={state} />
      <CodeInput id="remove-code" error={fieldMsg(state, "code")} />
      <button type="submit" disabled={pending} aria-busy={pending} className={`${btn} btn-glass self-start !border-error/50 !text-error`}>
        {pending ? "Removing…" : "Remove authenticator app"}
      </button>
    </form>
  );
}
