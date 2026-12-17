"use client";

/**
 * The confirmation dialog of the Customers and Orders pages, for one record (the delete icon of a row) and for a selection (Delete selected): the same dialog, the same steps.
 *
 *   1. It asks the database what the deletion would do (a read-only preview; nothing is changed by asking) and shows it: orders, payments, costs, revenue, profit, loyalty points,
 *      the customer profiles that stay, the part of a historical import that leaves, and anything that blocks.
 *   2. If nothing blocks, the person types the words the DATABASE chose (they name the record or the counts), ticks the extra acknowledgement when the record does not look like
 *      test data, and presses the red button. The browser sends the ids, the preview's fingerprint and those words; nothing else.
 *   3. The database recomputes everything under a lock, refuses if anything changed since the preview, and deletes all of it or none of it. The dialog then says what was done and verified.
 * Nothing is deleted by opening this dialog, by closing it, or by pressing Escape.
 *
 * PLAT-0023 added, each of them explicit and none of them automatic:
 *   - a customer with a linked website login first asks WHAT to do with the login (two labelled choices, neither pre-selected); the preview is then recomputed by the database for that choice;
 *   - a deletion that needs a fresh authenticator check says so, offers "Verify now", and after the check reopens this dialog with a NEW preview (the person confirms again);
 *   - when the answer of a deletion does not arrive, the dialog asks the database which records still exist (read only) and says what is true; it never sends the deletion a second time by itself.
 */
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState, useTransition } from "react";
import { Notice } from "@/components/account/ui";
import { previewSelectionAction, deleteSelectionAction } from "@/lib/staff/synthetic-actions";
import { isDeletionReady, type AccountMode, type CleanupPreview } from "@/lib/staff/synthetic-cleanup";
import { Feedback, Submit, useStaffForm } from "../forms";
import { SelectionImpact } from "./impact";
import { rememberDeletionRequest, selectionStore, type DeletionRequest } from "./store";

type Phase =
  | { name: "loading" }
  | { name: "error"; message: string }
  | { name: "verify" }
  | { name: "choose"; preview: CleanupPreview }
  | { name: "ready"; preview: CleanupPreview; mode: AccountMode | null };

const btn = "btn-sheen btn-glass inline-flex min-h-[2.5rem] items-center justify-center rounded-full px-5 text-sm font-semibold disabled:opacity-60";
const VERIFY_HEADING = "Verify your authenticator before deleting";

/** The staff verification page, then back here. The page asks for the code; coming back opens this dialog again with a fresh preview, and the person confirms again. */
function VerifyPrompt({ request, compact = false }: { request: DeletionRequest; compact?: boolean }) {
  return (
    <div className="flex flex-col gap-3 rounded-glass-sm border border-warning/50 p-4" data-testid="delete-verify">
      <h3 className="font-display text-base font-semibold text-white">{VERIFY_HEADING}</h3>
      <p className="text-sm text-text-secondary">
        Permanent deletion always needs a fresh code from your authenticator app, even in a browser you trust.{" "}
        {compact ? "" : "Nothing has been deleted. After you verify, this window opens again with a fresh preview and you confirm the deletion yourself; nothing is deleted automatically."}
      </p>
      <div>
        <a href={`/admin/mfa?next=${encodeURIComponent(`/admin/${request.kind}`)}`} onClick={() => rememberDeletionRequest(request)} className="btn-sheen btn-red inline-flex min-h-[2.5rem] items-center justify-center rounded-full px-5 text-sm font-semibold" data-testid="verify-now">
          Verify now
        </a>
      </div>
    </div>
  );
}

type Recon = { name: "idle" } | { name: "checking" } | { name: "deleted" } | { name: "intact" } | { name: "partial" } | { name: "unsure" } | { name: "verify" };

/** Asks the database (read only) which of the named records still exist. It can never delete or repeat anything. */
function useReconcile(request: DeletionRequest): [Recon, () => Promise<Recon["name"]>] {
  const [recon, setRecon] = useState<Recon>({ name: "idle" });
  const check = useCallback(async (): Promise<Recon["name"]> => {
    setRecon({ name: "checking" });
    let next: Recon["name"] = "unsure";
    try {
      const response = await fetch("/admin/deletion-status", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ customers: request.customers, orders: request.orders }), cache: "no-store" });
      const answer = (await response.json()) as { state?: unknown };
      if (answer.state === "deleted" || answer.state === "intact" || answer.state === "partial" || answer.state === "verify") next = answer.state;
    } catch {
      next = "unsure";
    }
    setRecon({ name: next } as Recon);
    return next;
  }, [request]);
  return [recon, check];
}

const STALL_AFTER_MS = 10_000;
const RECHECK_EVERY_MS = 6_000;

function ConfirmForm({ request, preview, mode, onSuccess }: { request: DeletionRequest; preview: CleanupPreview; mode: AccountMode | null; onSuccess: () => void }) {
  const [state, action, pending] = useStaffForm(deleteSelectionAction);
  const [acknowledged, setAcknowledged] = useState(false);
  const [stalled, setStalled] = useState(false);
  const [recon, check] = useReconcile(request);
  const blocked = preview.blockers.length > 0;
  const ready = isDeletionReady({ blocked, typed: preview.confirm_phrase, phrase: preview.confirm_phrase, needsAck: preview.needs_ack, acknowledged });
  const done = state.status === "success" || recon.name === "deleted";

  const reported = useRef(false);
  useEffect(() => {
    if (done && !reported.current) {
      reported.current = true;
      onSuccess();
    }
  }, [done, onSuccess]);

  // The answer is taking long: ask the database what is true, now and then, while the request is still open. This only READS.
  useEffect(() => {
    if (!pending) {
      setStalled(false);
      return;
    }
    let timer: ReturnType<typeof setInterval> | null = null;
    const first = setTimeout(() => {
      setStalled(true);
      void check();
      timer = setInterval(() => void check(), RECHECK_EVERY_MS);
    }, STALL_AFTER_MS);
    return () => {
      clearTimeout(first);
      if (timer) clearInterval(timer);
    };
  }, [pending, check]);
  // An error that says the result is unknown: check once, by itself, what is true.
  const unknownOutcome = state.status === "error" && state.unknown === true;
  useEffect(() => {
    if (unknownOutcome) void check();
  }, [unknownOutcome, check]);

  if (state.status === "success") {
    return (
      <div className="flex flex-col gap-3" data-testid="delete-result">
        <Notice tone="success">{state.message}</Notice>
        {state.details?.length ? (
          <ul className="list-disc space-y-1.5 pl-5 text-sm text-text-secondary">
            {state.details.map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
        ) : null}
      </div>
    );
  }
  if (recon.name === "deleted") {
    return (
      <div className="flex flex-col gap-3" data-testid="delete-result">
        <Notice tone="success">The records were deleted. This was confirmed against the database: none of them exists any more.</Notice>
        <p className="text-sm text-text-secondary">The detailed result did not reach this screen. The audit log holds the record of this deletion.</p>
      </div>
    );
  }

  return (
    <form action={action} noValidate className="flex flex-col gap-4" data-testid="delete-form">
      {request.customers.map((id) => (
        <input key={`c-${id}`} type="hidden" name="customer_id" value={id} />
      ))}
      {request.orders.map((id) => (
        <input key={`o-${id}`} type="hidden" name="order_id" value={id} />
      ))}
      <input type="hidden" name="fingerprint" value={preview.fingerprint} />
      {mode ? <input type="hidden" name="account_mode" value={mode} /> : null}
      {state.status === "error" && state.verify ? <VerifyPrompt request={request} /> : <Feedback state={state} />}
      {stalled || unknownOutcome ? (
        <div className="flex flex-col gap-2 rounded-glass-sm border border-warning/50 p-4" role="status" data-testid="delete-uncertain">
          <p className="text-sm font-semibold text-warning">{unknownOutcome ? "The answer did not arrive, so it is not known whether this was deleted." : "Still waiting for the server's answer."}</p>
          <p className="text-sm text-text-secondary" data-testid="delete-uncertain-detail">
            {recon.name === "checking" || recon.name === "idle"
              ? "Checking the database (read only)…"
              : recon.name === "intact"
                ? "The database still has every one of these records: nothing has been deleted yet. Nothing will be repeated automatically. If this stays like this, close this window and start again."
                : recon.name === "partial"
                  ? "Some of these records exist and some do not. A deletion is all or nothing, so check the audit log before doing anything else."
                  : recon.name === "verify"
                    ? "Checking needs a fresh authenticator code. Verify, then open this dialog again: it will show what is true."
                    : "The check itself could not be completed. Do not delete again yet: reload the page and look whether the records still exist."}
          </p>
          <div className="flex flex-wrap gap-2">
            <button type="button" onClick={() => void check()} className={btn} disabled={recon.name === "checking"} data-testid="delete-recheck">
              Check again
            </button>
            {recon.name === "intact" ? (
              <button type="button" onClick={() => selectionStore.closeDialog()} className={btn} data-testid="delete-start-over">
                Close and start over
              </button>
            ) : null}
          </div>
        </div>
      ) : null}
      {preview.needs_ack ? (
        <fieldset className="flex flex-col gap-3 rounded-glass-sm border border-warning/50 p-4">
          <legend className="px-1 text-sm font-semibold text-warning">This does not look like synthetic test data</legend>
          <label htmlFor="selection-ack" className="flex items-start gap-2.5 text-sm text-text-secondary">
            <input
              id="selection-ack"
              type="checkbox"
              name="acknowledge"
              value="yes"
              checked={acknowledged}
              onChange={(event) => setAcknowledged(event.target.checked)}
              disabled={blocked}
              className="mt-0.5 h-4 w-4 shrink-0 accent-[rgb(var(--color-primary))]"
            />
            <span>
              I have checked that this is test data. I understand it may be a <strong className="text-white">genuine record</strong> and I still want it permanently deleted.
            </span>
          </label>
        </fieldset>
      ) : null}
      {/* The words the DATABASE chose are sent by the button itself: the owner no longer types a sentence, and the database still refuses a request without them. */}
      <input type="hidden" name="typed_confirmation" value={preview.confirm_phrase} />
      <p className="text-xs text-text-muted">This is permanent: the records are removed from the database and cannot be restored from this website.</p>
      <div className="flex flex-wrap items-center gap-3">
        <Submit pending={pending} tone="danger" pendingLabel="Deleting…" disabled={!ready}>
          Delete
        </Submit>
        <button type="button" onClick={() => selectionStore.closeDialog()} disabled={pending && !stalled} className={btn} data-testid="delete-cancel">
          Cancel
        </button>
        {blocked ? <p className="text-sm text-error">Blocked: nothing can be deleted.</p> : null}
      </div>
    </form>
  );
}

/** The one thing the owner must decide when a selected customer has a linked website login. Neither choice is pre-selected: the login is only touched by an affirmative choice. */
function ChooseAccount({ preview, onChoose, busy }: { preview: CleanupPreview; onChoose: (mode: AccountMode) => void; busy: boolean }) {
  const [mode, setMode] = useState<AccountMode | null>(null);
  const option = "flex items-start gap-3 rounded-glass-sm border border-border p-3 text-sm text-text-secondary has-[:checked]:border-primary";
  return (
    <fieldset className="flex flex-col gap-3" data-testid="delete-choose-account">
      <legend className="mb-1 font-display text-base font-semibold text-white">This customer has a website login</legend>
      <p className="text-sm text-text-secondary">A website login is the account the person signs in with. Choose what happens to it. The customer record, its orders, payments and points are deleted either way.</p>
      <ul className="flex flex-col gap-1.5 text-sm text-text-secondary" data-testid="delete-accounts-list">
        {preview.accounts.map((a) => (
          <li key={a.user_id} className="rounded-glass-sm border border-border px-3 py-2">
            <span className="font-semibold text-white">{a.email_masked ?? "A website login"}</span>
            {a.customer_code ? <> · linked to {a.customer_code}</> : null}
            <span className="block text-xs text-text-muted">{a.action === "delete" ? "Can be deleted: nothing else uses it." : a.why}</span>
          </li>
        ))}
      </ul>
      <label className={option}>
        <input type="radio" name="account_choice" value="record_only" checked={mode === "record_only"} onChange={() => setMode("record_only")} className="mt-0.5 h-4 w-4 shrink-0 accent-[rgb(var(--color-primary))]" data-testid="choice-record-only" />
        <span>
          <strong className="block text-white">Delete customer record only. Keep the website login.</strong>
          The login stays registered and can still sign in; only its link to this customer is removed. The email address cannot register again while the login exists.
        </span>
      </label>
      <label className={option}>
        <input type="radio" name="account_choice" value="with_account" checked={mode === "with_account"} onChange={() => setMode("with_account")} className="mt-0.5 h-4 w-4 shrink-0 accent-[rgb(var(--color-primary))]" data-testid="choice-with-account" />
        <span>
          <strong className="block text-white">Delete customer and website account. Remove both so the email can register again once account deletion is confirmed.</strong>
          The login is removed with its sessions and authenticator. A login that is protected (staff, the account you are signed in with, or also linked to a customer that stays) is kept, and the next step says so.
        </span>
      </label>
      <div>
        <button type="button" disabled={!mode || busy} onClick={() => mode && onChoose(mode)} className="btn-sheen btn-red inline-flex min-h-[2.5rem] items-center justify-center rounded-full px-5 text-sm font-semibold disabled:opacity-60" data-testid="choice-continue">
          {busy ? "Checking…" : "Continue to the preview"}
        </button>
      </div>
    </fieldset>
  );
}

export function DeleteDialog({ request }: { request: DeletionRequest }) {
  const router = useRouter();
  const dialog = useRef<HTMLDialogElement>(null);
  const [phase, setPhase] = useState<Phase>({ name: "loading" });
  const [finished, setFinished] = useState(false);
  const [choosing, setChoosing] = useState(false);
  const [, startTransition] = useTransition();

  useEffect(() => {
    const element = dialog.current;
    if (element && !element.open) element.showModal();
    startTransition(async () => {
      const answer = await previewSelectionAction([...request.customers], [...request.orders]);
      if (!answer.ok) setPhase(answer.verify ? { name: "verify" } : { name: "error", message: answer.message });
      // A selected customer with a linked website login: the owner chooses what happens to it before any plan can be confirmed.
      else if (request.customers.length > 0 && answer.preview.accounts.length > 0) setPhase({ name: "choose", preview: answer.preview });
      else setPhase({ name: "ready", preview: answer.preview, mode: null });
    });
  }, [request]);

  const choose = (mode: AccountMode) => {
    setChoosing(true);
    startTransition(async () => {
      const answer = await previewSelectionAction([...request.customers], [...request.orders], mode);
      setChoosing(false);
      if (!answer.ok) setPhase(answer.verify ? { name: "verify" } : { name: "error", message: answer.message });
      else setPhase({ name: "ready", preview: answer.preview, mode });
    });
  };

  // Are rows of the deleted records still drawn? (The background refresh can be dropped by the router; a list that still shows a deleted record is wrong, so the page is then loaded again.)
  const staleRows = () => [...request.customers, ...request.orders].some((id) => document.querySelector(`[data-testid$="-delete-row"][data-id="${id}"]`));
  const close = () => {
    selectionStore.closeDialog();
    if (!finished) return;
    if (staleRows()) window.location.reload();
    else router.refresh();
  };
  // After a deletion the ticked records no longer exist: leave selection mode now, and refresh the list in the BACKGROUND (the dialog stays open to say what was done). The refresh is the page's own,
  // not part of the deletion request, so it cannot hold the outcome back.
  const onSuccess = useCallback(() => {
    setFinished(true);
    selectionStore.exit(request.kind);
    // Twice: the first runs while the action's own update is still settling, and a refresh that overlaps it can be dropped by the router. The second one, a moment later, cannot overlap anything.
    startTransition(() => router.refresh());
    window.setTimeout(() => startTransition(() => router.refresh()), 1200);
  }, [request.kind, router]);

  return (
    <dialog
      ref={dialog}
      aria-labelledby="delete-dialog-title"
      onClose={close}
      onClick={(event) => {
        if (event.target === dialog.current && phase.name !== "loading") dialog.current?.close();
      }}
      className="m-auto w-[min(44rem,calc(100vw-1rem))] max-w-none bg-transparent p-0 text-white backdrop:bg-black/70"
      data-testid="delete-dialog"
    >
      <div className="max-h-[92dvh] overflow-y-auto rounded-glass-lg border border-border-strong bg-surface-elevated p-4 shadow-[0_24px_60px_-16px_rgb(0_0_0/0.9)] sm:p-6">
        <div className="mb-4 flex items-start justify-between gap-3">
          <div className="min-w-0">
            <h2 id="delete-dialog-title" className="font-display text-lg font-semibold text-white">
              {finished ? "Deleted" : `Delete ${request.label}?`}
            </h2>
            <p className="text-xs text-text-muted">Nothing is deleted until you press Delete.</p>
          </div>
          <button type="button" onClick={() => dialog.current?.close()} aria-label="Close" className="btn-glass inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-white" data-testid="delete-close">
            <svg aria-hidden="true" viewBox="0 0 20 20" className="h-3.5 w-3.5" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
              <path d="m5 5 10 10M15 5 5 15" />
            </svg>
          </button>
        </div>

        {phase.name === "loading" ? (
          <p className="py-8 text-center text-sm text-text-secondary" role="status" data-testid="delete-loading">
            Checking what would be deleted…
          </p>
        ) : null}
        {phase.name === "verify" ? <VerifyPrompt request={request} /> : null}
        {phase.name === "error" ? (
          <div className="flex flex-col gap-4" data-testid="delete-error">
            <Notice tone="error">{phase.message}</Notice>
            <div>
              <button type="button" onClick={() => dialog.current?.close()} className={btn}>
                Close
              </button>
            </div>
          </div>
        ) : null}
        {phase.name === "choose" ? <ChooseAccount preview={phase.preview} onChoose={choose} busy={choosing} /> : null}
        {phase.name === "ready" ? (
          <div className="flex flex-col gap-5">
            {!finished ? <SelectionImpact preview={phase.preview} /> : null}
            {!finished && request.customers.length > 0 && phase.preview.accounts.length === 0 ? (
              <p className="rounded-glass-sm border border-border px-3 py-2 text-sm text-text-secondary" data-testid="no-linked-account">
                No website login is linked to {request.customers.length === 1 ? "this customer" : "these customers"}. Deleting the record removes no website login. A login that is not linked to a customer record is never touched here.
              </p>
            ) : null}
            {!finished && phase.mode ? (
              <p className="rounded-glass-sm border border-border px-3 py-2 text-sm text-white" data-testid="chosen-mode">
                {phase.mode === "record_only" ? "Your choice: delete the customer record only and keep the website login." : "Your choice: delete the customer and the website account, so the email can register again once the deletion is confirmed."}
              </p>
            ) : null}
            {/* The words, the acknowledgement and the red button stay pinned at the bottom of the dialog while the impact above scrolls, so they are never out of reach. */}
            <div className={finished ? "" : "sticky bottom-0 z-10 -mx-4 -mb-4 border-t border-border bg-surface-elevated px-4 pb-4 pt-4 sm:-mx-6 sm:-mb-6 sm:px-6 sm:pb-6"} data-testid="delete-confirm">
              <ConfirmForm request={request} preview={phase.preview} mode={phase.mode} onSuccess={onSuccess} />
            </div>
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
  );
}
