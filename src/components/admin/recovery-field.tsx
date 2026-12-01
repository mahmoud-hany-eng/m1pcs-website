"use client";

/**
 * The "Recoverable product cost (QAR)" field, shared by the refund form and the refund page's confirm and record forms. It is a plain text input (so that an empty
 * field and the amount 0 stay different things): empty = not stated, 0 = nothing recovered. Everything it shows about the order's cost comes from the database
 * and is only displayed; the browser never decides what may be recovered, and the database checks again under a lock.
 */
import { formatQar } from "@/lib/platform/money";
import { RECOVERY_FIELD_LABEL, RECOVERY_NO_RESTOCK, RECOVERY_ZERO_HELP, parseRecoveryAmount, recoveryProblem } from "@/lib/staff/refunds";
import type { RecoveryHeadroom } from "@/lib/staff/refund-types";
import { Field, Input, errorOf } from "./forms";
import type { StaffFormState } from "@/lib/staff/form-state";

export interface RecoveryFieldProps {
  state: StaffFormState;
  id: string;
  /** The form field name. The server reads `recovery`. */
  name?: string;
  value: string;
  onChange: (value: string) => void;
  /** What the order's recorded cost can still give back (null while it is being worked out). */
  headroom: RecoveryHeadroom | null | undefined;
  /** False when no revenue was recognised on the order: nothing above 0 can be recovered. */
  allowed: boolean | null | undefined;
  /** Where every item has a recorded QAR supplier cost: that cost for the chosen quantities. A reference only; the owner types the amount. */
  referenceMinor?: number | null;
  /** Shown when the field belongs to a refund that is already confirmed or is being confirmed. */
  extraHint?: string;
}

export function RecoveryField(p: RecoveryFieldProps) {
  const parsed = parseRecoveryAmount(p.value);
  const hint = parsed.ok ? recoveryProblem(parsed.minor, p.headroom, p.allowed, formatQar) : null;
  const error = errorOf(p.state, p.name ?? "recovery") ?? (parsed.ok ? hint ?? undefined : parsed.error);
  const h = p.headroom;
  return (
    <div className="flex flex-col gap-2" data-testid="recovery-field">
      <Field id={p.id} label={RECOVERY_FIELD_LABEL} hint={RECOVERY_ZERO_HELP} error={error}>
        <Input
          state={p.state}
          id={p.id}
          name={p.name ?? "recovery"}
          inputMode="decimal"
          maxLength={16}
          autoComplete="off"
          value={p.value}
          onChange={(e) => p.onChange(e.target.value)}
          placeholder="e.g. 170, or 0 if nothing is recovered"
          data-testid="refund-recovery"
        />
      </Field>
      {h ? (
        <p className="text-xs text-text-secondary" data-testid="recovery-headroom">
          {h.cost_state === "missing" || h.recorded_cost_minor === null ? (
            <>This order has no recorded direct cost, so only 0 (or leaving it empty) can be entered.</>
          ) : (
            <>
              Recorded direct cost of this order: <strong className="text-white">{formatQar(h.recorded_cost_minor)}</strong> · still recoverable:{" "}
              <strong className="text-white">{formatQar(h.remaining_minor)}</strong>
              {h.recovered_minor + h.reserved_minor > 0 ? <> (already recovered or reserved by other refunds: {formatQar(h.recovered_minor + h.reserved_minor)})</> : null}
            </>
          )}
        </p>
      ) : null}
      {p.referenceMinor !== null && p.referenceMinor !== undefined ? (
        <p className="text-xs text-text-muted" data-testid="recovery-reference">
          For reference only, the recorded supplier cost of the chosen items is {formatQar(p.referenceMinor)}. Nothing is filled in for you: type what was really recovered.
        </p>
      ) : null}
      {p.extraHint ? <p className="text-xs text-text-muted">{p.extraHint}</p> : null}
      <p className="text-xs text-text-muted" data-testid="recovery-no-restock">{RECOVERY_NO_RESTOCK}</p>
    </div>
  );
}
