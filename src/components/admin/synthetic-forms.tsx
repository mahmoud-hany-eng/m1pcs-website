"use client";

/**
 * The two permanent-deletion forms of the synthetic test-data cleanup (DEV only). They carry exactly: the id of the record the page showed, the fingerprint of the
 * preview the person saw, the words they typed and, only when the database asks for it, one acknowledgement. The confirmation phrase itself comes from the
 * DATABASE (it is part of the preview) and is checked again there, under a lock, together with a fresh impact check.
 */
import { useState } from "react";
import { deleteImportBatchAction, deleteTestCustomerAction } from "@/lib/staff/synthetic-actions";
import { isDeletionReady } from "@/lib/staff/synthetic-cleanup";
import { Notice } from "@/components/account/ui";
import { Feedback, Field, Submit, errorOf, useStaffForm } from "./forms";
import { LinkButton } from "./ui";

export interface CleanupFormProps {
  kind: "customer" | "batch";
  targetId: string;
  fingerprint: string;
  phrase: string;
  needsAck: boolean;
  /** The database reported a blocker: nothing can be deleted, and the button says so. */
  blocked: boolean;
  /** What is being deleted, in a few words, for the button. */
  buttonLabel: string;
}

export function CleanupForm({ kind, targetId, fingerprint, phrase, needsAck, blocked, buttonLabel }: CleanupFormProps) {
  const [state, action, pending] = useStaffForm(kind === "customer" ? deleteTestCustomerAction : deleteImportBatchAction);
  const [typed, setTyped] = useState("");
  const [acknowledged, setAcknowledged] = useState(false);
  const ready = isDeletionReady({ blocked, typed, phrase, needsAck, acknowledged });

  if (state.status === "success") {
    return (
      <div className="flex flex-col gap-4" data-testid="cleanup-result">
        <Notice tone="success">{state.message}</Notice>
        {state.details?.length ? (
          <ul className="list-disc space-y-1.5 pl-5 text-sm text-text-secondary">
            {state.details.map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
        ) : null}
        <div>
          <LinkButton href="/admin/test-data">Back to test data</LinkButton>
        </div>
      </div>
    );
  }

  return (
    <form action={action} noValidate className="flex flex-col gap-4" data-testid="cleanup-form">
      <input type="hidden" name={kind === "customer" ? "customer_id" : "batch_id"} value={targetId} />
      <input type="hidden" name="fingerprint" value={fingerprint} />
      <Feedback state={state} />
      {needsAck ? (
        <fieldset className="flex flex-col gap-3 rounded-glass-sm border border-warning/50 p-4">
          <legend className="px-1 text-sm font-semibold text-warning">This does not look like synthetic test data</legend>
          <label htmlFor="cleanup-ack" className="flex items-start gap-2.5 text-sm text-text-secondary">
            <input
              id="cleanup-ack"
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
      <Field
        id="cleanup-phrase"
        label={`Type ${phrase} to confirm`}
        hint="Permanent: the rows are deleted from the database and cannot be restored from this website."
        error={errorOf(state, "typed_confirmation")}
      >
        <input
          id="cleanup-phrase"
          name="typed_confirmation"
          value={typed}
          onChange={(event) => setTyped(event.target.value)}
          maxLength={200}
          autoComplete="off"
          autoCapitalize="characters"
          spellCheck={false}
          disabled={blocked}
          className="glass-input min-h-[2.75rem] w-full px-3.5 py-2 font-mono text-sm"
        />
      </Field>
      <div className="flex flex-wrap items-center gap-3">
        <Submit pending={pending} tone="danger" pendingLabel="Deleting…" disabled={!ready}>
          {buttonLabel}
        </Submit>
        {blocked ? <p className="text-sm text-error">Blocked: resolve the items above first. Nothing can be deleted.</p> : null}
      </div>
    </form>
  );
}
