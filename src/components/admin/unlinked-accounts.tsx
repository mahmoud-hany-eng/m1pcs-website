"use client";

/**
 * One row of "Website logins without a customer", and the dialog behind its button (PLAT-0023). The dialog acts on the LOGIN and says so: it shows what the database finds (sessions,
 * authenticator, sign-in history), the reasons a login cannot be deleted (staff, in use, linked to a customer), asks for an explicit acknowledgement, and the database checks eligibility
 * again at the moment of deletion. A deletion that needs a fresh authenticator check says "Verify your authenticator before deleting" and offers "Verify now"; coming back reopens this
 * dialog with a fresh preview and nothing is deleted without a new confirmation.
 */
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState, useTransition } from "react";
import { Notice } from "@/components/account/ui";
import { deleteUnlinkedAccountAction, previewUnlinkedAccountAction } from "@/lib/staff/account-actions";
import type { UnlinkedPlan } from "@/lib/staff/types";
import { Feedback, Submit, useStaffForm } from "./forms";

const REOPEN_KEY = "m1.reopen.account.v1";
const btn = "btn-sheen btn-glass inline-flex min-h-[2.5rem] items-center justify-center rounded-full px-5 text-sm font-semibold disabled:opacity-60";

function VerifyPrompt({ id }: { id: string }) {
  return (
    <div className="flex flex-col gap-3 rounded-glass-sm border border-warning/50 p-4" data-testid="delete-verify">
      <h3 className="font-display text-base font-semibold text-white">Verify your authenticator before deleting</h3>
      <p className="text-sm text-text-secondary">Deleting a login always needs a fresh code from your authenticator app, even in a browser you trust. Nothing has been deleted. After you verify, this window opens again with a fresh preview and you confirm again.</p>
      <div>
        <a
          href={`/admin/mfa?next=${encodeURIComponent("/admin/accounts")}`}
          onClick={() => {
            try {
              window.sessionStorage.setItem(REOPEN_KEY, JSON.stringify({ id, at: Date.now() }));
            } catch {
              /* blocked storage: the person opens the dialog again by hand */
            }
          }}
          className="btn-sheen btn-red inline-flex min-h-[2.5rem] items-center justify-center rounded-full px-5 text-sm font-semibold"
          data-testid="verify-now"
        >
          Verify now
        </a>
      </div>
    </div>
  );
}

function Confirm({ plan, onDone }: { plan: UnlinkedPlan; onDone: () => void }) {
  const [state, action, pending] = useStaffForm(deleteUnlinkedAccountAction);
  const [ack, setAck] = useState(false);
  useEffect(() => {
    if (state.status === "success") onDone();
  }, [state.status, onDone]);
  if (state.status === "success") {
    return (
      <div className="flex flex-col gap-3" data-testid="delete-result">
        <Notice tone="success">{state.message}</Notice>
        <ul className="list-disc space-y-1.5 pl-5 text-sm text-text-secondary">
          {state.details?.map((line) => (
            <li key={line}>{line}</li>
          ))}
        </ul>
      </div>
    );
  }
  return (
    <form action={action} noValidate className="flex flex-col gap-4" data-testid="delete-form">
      <input type="hidden" name="user_id" value={plan.user_id} />
      <input type="hidden" name="fingerprint" value={plan.fingerprint} />
      <input type="hidden" name="typed_confirmation" value={plan.confirm_phrase} />
      {state.status === "error" && state.verify ? <VerifyPrompt id={plan.user_id ?? ""} /> : <Feedback state={state} />}
      <label htmlFor="account-ack" className="flex items-start gap-2.5 text-sm text-text-secondary">
        <input id="account-ack" type="checkbox" name="acknowledge" value="yes" checked={ack} onChange={(e) => setAck(e.target.checked)} className="mt-0.5 h-4 w-4 shrink-0 accent-[rgb(var(--color-primary))]" data-testid="account-ack" />
        <span>
          I understand this permanently deletes <strong className="text-white">this website login</strong> (not a customer record). The person can no longer sign in with it, and the email address can register again.
        </span>
      </label>
      <div className="flex flex-wrap items-center gap-3">
        <Submit pending={pending} tone="danger" pendingLabel="Deleting…" disabled={!ack}>
          Delete website login
        </Submit>
      </div>
    </form>
  );
}

export function UnlinkedAccountRow({ id, email, created, lastSignIn, confirmed }: { id: string; email: string; created: string; lastSignIn: string; confirmed: boolean }) {
  const router = useRouter();
  const dialog = useRef<HTMLDialogElement>(null);
  const [open, setOpen] = useState(false);
  const [plan, setPlan] = useState<UnlinkedPlan | null>(null);
  const [problem, setProblem] = useState<{ message: string; verify: boolean } | null>(null);
  const [finished, setFinished] = useState(false);
  const [, startTransition] = useTransition();

  const load = () => {
    setOpen(true);
    setPlan(null);
    setProblem(null);
    startTransition(async () => {
      const answer = await previewUnlinkedAccountAction(id);
      if (answer.ok) setPlan(answer.plan);
      else setProblem({ message: answer.message, verify: answer.verify === true });
    });
  };
  useEffect(() => {
    if (open) dialog.current?.showModal();
  }, [open]);
  // Back from the authenticator check: open the same dialog again, with a fresh preview.
  useEffect(() => {
    try {
      const raw = window.sessionStorage.getItem(REOPEN_KEY);
      if (!raw) return;
      const v = JSON.parse(raw) as { id?: unknown; at?: unknown };
      if (v.id === id) {
        window.sessionStorage.removeItem(REOPEN_KEY);
        if (typeof v.at === "number" && Date.now() - v.at < 15 * 60_000) load();
      }
    } catch {
      /* ignore */
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);

  const close = () => {
    setOpen(false);
    if (finished) router.refresh();
  };
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 rounded-glass-sm border border-border px-3 py-2" data-testid="unlinked-row" data-id={id}>
      <div className="min-w-0 text-sm">
        <span className="font-semibold text-white">{email}</span>
        <span className="block text-xs text-text-muted">
          Created {created} · last sign-in {lastSignIn} · {confirmed ? "email confirmed" : "email not confirmed"}
        </span>
      </div>
      <button type="button" onClick={load} className={btn} data-testid="unlinked-review">
        Review and delete login
      </button>
      {open ? (
        <dialog ref={dialog} aria-labelledby={`acct-title-${id}`} onClose={close} className="m-auto w-[min(40rem,calc(100vw-1rem))] max-w-none bg-transparent p-0 text-white backdrop:bg-black/70" data-testid="account-dialog">
          <div className="max-h-[92dvh] overflow-y-auto rounded-glass-lg border border-border-strong bg-surface-elevated p-4 shadow-[0_24px_60px_-16px_rgb(0_0_0/0.9)] sm:p-6">
            <div className="mb-4 flex items-start justify-between gap-3">
              <div>
                <h2 id={`acct-title-${id}`} className="font-display text-lg font-semibold text-white">
                  {finished ? "Website login deleted" : `Delete the website login ${email}?`}
                </h2>
                <p className="text-xs text-text-muted">This acts on the website login, not on a customer record. Nothing is deleted until you press Delete.</p>
              </div>
              <button type="button" onClick={() => dialog.current?.close()} aria-label="Close" className="btn-glass inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-white">
                ×
              </button>
            </div>
            {!plan && !problem ? <p className="py-6 text-center text-sm text-text-secondary" role="status">Checking this login…</p> : null}
            {problem ? problem.verify ? <VerifyPrompt id={id} /> : <Notice tone="error">{problem.message}</Notice> : null}
            {plan ? (
              <div className="flex flex-col gap-4">
                {!finished ? (
                  <>
                    <ul className="list-disc space-y-1 pl-5 text-sm text-text-secondary" data-testid="account-impact">
                      <li>Login: {plan.email_masked}. Created {plan.created_at ? new Date(plan.created_at).toLocaleDateString("en-GB") : "?"}, {plan.confirmed ? "email confirmed" : "email not confirmed"}.</li>
                      <li>
                        Removed with it: {plan.impact?.sessions ?? 0} sign-in session(s), {plan.impact?.identities ?? 0} sign-in identity(ies), {plan.impact?.authenticators ?? 0} authenticator(s) and its sign-in security records.
                      </li>
                      <li>No customer record, order, payment or loyalty point is touched.</li>
                    </ul>
                    {plan.blockers.length > 0 ? (
                      <div className="flex flex-col gap-2" data-testid="account-blockers">
                        <Notice tone="error">This login cannot be deleted here.</Notice>
                        <ul className="list-disc space-y-1 pl-5 text-sm text-text-secondary">
                          {plan.blockers.map((b) => (
                            <li key={b}>{b}</li>
                          ))}
                        </ul>
                      </div>
                    ) : null}
                  </>
                ) : null}
                {plan.can_execute || finished ? <Confirm plan={plan} onDone={() => setFinished(true)} /> : null}
                {finished ? (
                  <div>
                    <button type="button" onClick={() => dialog.current?.close()} className="btn-sheen btn-red inline-flex min-h-[2.5rem] items-center justify-center rounded-full px-5 text-sm font-semibold" data-testid="delete-done">
                      Done
                    </button>
                  </div>
                ) : null}
              </div>
            ) : null}
          </div>
        </dialog>
      ) : null}
    </div>
  );
}
