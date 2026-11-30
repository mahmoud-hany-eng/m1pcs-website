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
 */
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState, useTransition } from "react";
import { Notice } from "@/components/account/ui";
import { previewSelectionAction, deleteSelectionAction } from "@/lib/staff/synthetic-actions";
import { isDeletionReady, type CleanupPreview } from "@/lib/staff/synthetic-cleanup";
import { Feedback, Field, Submit, errorOf, useStaffForm } from "../forms";
import { SelectionImpact } from "./impact";
import { selectionStore, type DeletionRequest } from "./store";

type Phase = { name: "loading" } | { name: "error"; message: string } | { name: "ready"; preview: CleanupPreview };

function ConfirmForm({ request, preview, onSuccess }: { request: DeletionRequest; preview: CleanupPreview; onSuccess: () => void }) {
  const [state, action, pending] = useStaffForm(deleteSelectionAction);
  const [typed, setTyped] = useState("");
  const [acknowledged, setAcknowledged] = useState(false);
  const blocked = preview.blockers.length > 0;
  const ready = isDeletionReady({ blocked, typed, phrase: preview.confirm_phrase, needsAck: preview.needs_ack, acknowledged });
  const done = state.status === "success";

  const reported = useRef(false);
  useEffect(() => {
    if (done && !reported.current) {
      reported.current = true;
      onSuccess();
    }
  }, [done, onSuccess]);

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

  return (
    <form action={action} noValidate className="flex flex-col gap-4" data-testid="delete-form">
      {request.customers.map((id) => (
        <input key={`c-${id}`} type="hidden" name="customer_id" value={id} />
      ))}
      {request.orders.map((id) => (
        <input key={`o-${id}`} type="hidden" name="order_id" value={id} />
      ))}
      <input type="hidden" name="fingerprint" value={preview.fingerprint} />
      <Feedback state={state} />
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
      <Field id="selection-phrase" label={`Type ${preview.confirm_phrase} to confirm`} hint="Permanent: the rows are deleted from the database and cannot be restored from this website." error={errorOf(state, "typed_confirmation")}>
        <input
          id="selection-phrase"
          name="typed_confirmation"
          value={typed}
          onChange={(event) => setTyped(event.target.value)}
          maxLength={200}
          autoComplete="off"
          autoCapitalize="characters"
          spellCheck={false}
          disabled={blocked}
          className="glass-input min-h-[2.75rem] w-full px-3.5 py-2 font-mono text-sm"
          data-testid="delete-phrase"
        />
      </Field>
      <div className="flex flex-wrap items-center gap-3">
        <Submit pending={pending} tone="danger" pendingLabel="Deleting…" disabled={!ready}>
          Delete permanently
        </Submit>
        <button
          type="button"
          onClick={() => selectionStore.closeDialog()}
          disabled={pending}
          className="btn-sheen btn-glass inline-flex min-h-[2.5rem] items-center justify-center rounded-full px-5 text-sm font-semibold disabled:opacity-60"
          data-testid="delete-cancel"
        >
          Cancel
        </button>
        {blocked ? <p className="text-sm text-error">Blocked: nothing can be deleted.</p> : null}
      </div>
    </form>
  );
}

export function DeleteDialog({ request }: { request: DeletionRequest }) {
  const router = useRouter();
  const dialog = useRef<HTMLDialogElement>(null);
  const [phase, setPhase] = useState<Phase>({ name: "loading" });
  const [finished, setFinished] = useState(false);
  const [, startTransition] = useTransition();

  useEffect(() => {
    const element = dialog.current;
    if (element && !element.open) element.showModal();
    startTransition(async () => {
      const answer = await previewSelectionAction([...request.customers], [...request.orders]);
      setPhase(answer.ok ? { name: "ready", preview: answer.preview } : { name: "error", message: answer.message });
    });
  }, [request]);

  const close = () => {
    selectionStore.closeDialog();
    if (finished) router.refresh();
  };
  // After a deletion the ticked records no longer exist: leave selection mode now (the dialog stays open to say what was done).
  const onSuccess = () => {
    setFinished(true);
    selectionStore.exit(request.kind);
  };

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
              {finished ? "Deleted" : `Delete ${request.label} permanently?`}
            </h2>
            <p className="text-xs text-text-muted">Synthetic test data only. Nothing is deleted until you confirm below.</p>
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
        {phase.name === "error" ? (
          <div className="flex flex-col gap-4" data-testid="delete-error">
            <Notice tone="error">{phase.message}</Notice>
            <div>
              <button type="button" onClick={() => dialog.current?.close()} className="btn-sheen btn-glass inline-flex min-h-[2.5rem] items-center justify-center rounded-full px-5 text-sm font-semibold">
                Close
              </button>
            </div>
          </div>
        ) : null}
        {phase.name === "ready" ? (
          <div className="flex flex-col gap-5">
            {!finished ? <SelectionImpact preview={phase.preview} /> : null}
            {/* The words, the acknowledgement and the red button stay pinned at the bottom of the dialog while the impact above scrolls, so they are never out of reach. */}
            <div className={finished ? "" : "sticky bottom-0 z-10 -mx-4 -mb-4 border-t border-border bg-surface-elevated px-4 pb-4 pt-4 sm:-mx-6 sm:-mb-6 sm:px-6 sm:pb-6"} data-testid="delete-confirm">
              <ConfirmForm request={request} preview={phase.preview} onSuccess={onSuccess} />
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
