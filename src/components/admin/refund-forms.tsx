"use client";

/**
 * The refund screens' forms. They post to server actions (src/lib/staff/refund-actions.ts) and show what comes back. Every figure shown here (the
 * ceiling, the net revenue, the points) is worked out by the DATABASE for the current choices (previewRefundAction) and only displayed: the browser never
 * decides what may be refunded. Recording a refund moves no money, and each screen says so before the person can press the button.
 */
import { useEffect, useRef, useState, useTransition } from "react";
import { formatQar } from "@/lib/platform/money";
import { previewRefundAction } from "@/lib/staff/refund-actions";
import {
  allocateRefundAction,
  cancelRefundAction,
  confirmRefundAction,
  correctRefundAction,
  createRefundAction,
  decideRefundLoyaltyAction,
  recordRefundRecoveryAction,
} from "@/lib/staff/refund-actions";
import {
  NOT_A_TRANSFER, RECOVERY_PENDING_NOTE, REFUND_METHODS, parseRecoveryAmount, refundMethodLabel,
} from "@/lib/staff/refunds";
import type { OrderRefundStatus, RecoveryHeadroom, RefundItemLine, RefundPreview } from "@/lib/staff/refund-types";
import { parseQarToMinor } from "@/lib/platform/money";
import { Check, Feedback, Field, Input, Select, Submit, errorOf, useStaffForm } from "./forms";
import { refundImpact } from "@/lib/staff/simplify";
import { useIdempotencyKey } from "./use-idempotency-key";
import { RecoveryField } from "./recovery-field";

const money = (minor: number | null | undefined): string => (minor === null || minor === undefined ? "—" : formatQar(minor));
const todayQatar = (): string => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Qatar" }).format(new Date());

function Tile({ label, value, hint, testId, tone = "default" }: { label: string; value: string; hint?: string; testId: string; tone?: "default" | "good" | "warn" }) {
  const color = tone === "good" ? "text-success" : tone === "warn" ? "text-warning" : "text-white";
  return (
    <div className="flex min-w-0 flex-col gap-0.5 rounded-glass-sm border border-border bg-white/[0.025] p-3" data-testid={testId}>
      <span className="text-[10px] font-semibold uppercase tracking-[0.14em] text-text-muted">{label}</span>
      <span className={`break-words font-display text-lg font-semibold tabular-nums ${color}`}>{value}</span>
      {hint ? <span className="text-xs text-text-muted">{hint}</span> : null}
    </div>
  );
}

// ---------------------------------------------------------------------------------------------------------------
// Issue a refund
// ---------------------------------------------------------------------------------------------------------------
const NO_ITEMS: { item_id: string; quantity: number }[] = [];

export interface RefundFormProps {
  orderId: string;
  orderRef: string;
  customerName: string;
  /** Order amount (what the customer had to pay), what was paid, and what is already refunded or reserved, all from the database. */
  netPayableMinor: number;
  paidMinor: number;
  activeMinor: number;
  confirmedMinor: number;
  pendingMinor: number;
  remainingMinor: number;
  refundStatus: OrderRefundStatus;
  revenueEffect: boolean;
  basis: "payments" | "historical_revenue" | null;
  items: RefundItemLine[];
  idempotencyKey: string;
  /** What the order's recorded cost can still give back, from the page's first preview (the form then follows its own previews). */
  initialRecovery?: RefundPreview["recovery"] | null;
}

export function RefundForm(p: RefundFormProps) {
  const [state, action, pending] = useStaffForm(createRefundAction);
  const key = useIdempotencyKey(`refund:${p.orderId}`, p.idempotencyKey, String(p.activeMinor), state);
  const [scope, setScope] = useState<"full" | "partial">("partial");
  const [amountText, setAmountText] = useState("");
  const [returned, setReturned] = useState(false);
  const [loyalty, setLoyalty] = useState<"apply" | "leave">("leave");
  const [recoveryText, setRecoveryText] = useState("");
  const [preview, setPreview] = useState<RefundPreview | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [, startPreview] = useTransition();
  const seq = useRef(0);

  // The simplified form refunds by amount (a full refund is the whole remaining amount); item lines are no longer chosen here.
  const selected = NO_ITEMS;
  const typedMinor = amountText.trim() === "" ? null : parseQarToMinor(amountText);
  const amountInvalid = amountText.trim() !== "" && (typedMinor === null || typedMinor <= 0);

  // Ask the database what this choice would do, a moment after the person stops typing. A late answer to an old question is ignored.
  useEffect(() => {
    const mine = ++seq.current;
    const wait = setTimeout(() => {
      if (scope === "partial" && amountInvalid) {
        setPreview(null);
        setPreviewError("Enter the refund amount in QAR, like 220 or 1,000.50.");
        return;
      }
      startPreview(async () => {
        const answer = await previewRefundAction(p.orderId, scope, scope === "partial" ? selected : [], scope === "partial" ? typedMinor : null);
        if (mine !== seq.current) return;
        if (answer.ok) {
          setPreview(answer.preview);
          setPreviewError(null);
        } else {
          setPreview(null);
          setPreviewError(answer.message);
        }
      });
    }, 280);
    return () => clearTimeout(wait);
  }, [p.orderId, scope, selected, typedMinor, amountInvalid]);

  const resolved = preview?.resolved;
  const ready = Boolean(resolved?.ok);
  const amount = resolved?.ok ? (resolved.amount_minor ?? 0) : 0;
  const problem = previewError ?? (resolved && !resolved.ok ? (resolved.error ?? null) : null);
  const loyaltyPlan = preview?.loyalty ?? null;
  const showLoyalty = Boolean(loyaltyPlan?.applicable && (loyaltyPlan.proposed_points ?? 0) > 0);
  const recoveryContext = preview?.recovery ?? p.initialRecovery ?? null;
  const recoveryParsed = parseRecoveryAmount(recoveryText);
  const recoveryMinor = recoveryParsed.ok ? recoveryParsed.minor : null;

  // What the books will show: revenue falls by the refund, profit by the refund less the product cost that comes back.
  const impact = ready ? refundImpact(amount, recoveryMinor ?? 0) : null;
  return (
    <form action={action} className="flex flex-col gap-5" noValidate data-testid="refund-form">
      <input type="hidden" name="order_id" value={p.orderId} />
      <input type="hidden" name="idempotency_key" value={key} />
      <input type="hidden" name="expected_active_minor" value={String(p.activeMinor)} />
      <input type="hidden" name="scope" value={scope} />
      <input type="hidden" name="loyalty" value={showLoyalty ? loyalty : "leave"} />
      {/* what the owner no longer has to type: the system writes these (the method is "other", the date today in Qatar, the reason a fixed line) */}
      <input type="hidden" name="method" value="other" />
      <input type="hidden" name="reason" value="Refund recorded by the owner" />
      <input type="hidden" name="status" value={returned ? "issued" : "pending"} />
      <input type="hidden" name="acknowledged" value="yes" />
      <input type="hidden" name="require_recovery" value="yes" />
      <Feedback state={state} />
      {state.status === "error" && state.fieldErrors?.form ? <p role="alert" className="text-sm text-error">{state.fieldErrors.form}</p> : null}

      <section aria-label="The order" className="flex flex-col gap-3">
        <h2 className="font-display text-lg font-semibold text-white">
          {p.orderRef} <span className="text-sm font-normal text-text-secondary">· {p.customerName}</span>
        </h2>
        <div className="grid grid-cols-3 gap-3">
          <Tile label="Order value" value={money(p.netPayableMinor)} testId="refund-tile-order" />
          <Tile label="Already refunded" value={money(p.activeMinor)} hint={p.pendingMinor > 0 ? `${money(p.pendingMinor)} pending` : undefined} testId="refund-tile-previous" />
          <Tile label="Remaining refundable" value={money(p.remainingMinor)} testId="refund-tile-remaining" tone="good" />
        </div>
      </section>

      <fieldset className="flex flex-col gap-2">
        <legend className="mb-1 text-sm font-medium text-white/90">Refund type</legend>
        <div className="flex flex-wrap gap-3">
          {(
            [
              ["full", "Full Refund"],
              ["partial", "Partial Refund"],
            ] as const
          ).map(([value, title]) => (
            <label key={value} className={`flex cursor-pointer items-center gap-2 rounded-full border px-4 py-2 text-sm font-semibold transition-colors ${scope === value ? "border-primary bg-primary/10 text-white" : "border-border bg-white/[0.025] text-text-secondary hover:bg-white/[0.05]"}`}>
              <input type="radio" name="scope_choice" value={value} checked={scope === value} onChange={() => setScope(value)} className="h-4 w-4 accent-[rgb(var(--color-primary))]" data-testid={`refund-scope-${value}`} />
              {title}
            </label>
          ))}
        </div>
      </fieldset>

      {scope === "partial" ? (
        <Field id="rf-amount" label="Refund amount (QAR)" error={errorOf(state, "amount")}>
          <Input state={state} id="rf-amount" name="amount" inputMode="decimal" maxLength={16} value={amountText} onChange={(e) => setAmountText(e.target.value)} placeholder="0.00" autoComplete="off" />
        </Field>
      ) : (
        <p className="text-sm text-text-secondary" data-testid="refund-full-amount">
          Refund amount: <strong className="text-white">{money(p.remainingMinor)}</strong> (everything that can still be refunded)
        </p>
      )}

      <RecoveryField
        state={state}
        id="rf-recovery"
        value={recoveryText}
        onChange={setRecoveryText}
        headroom={recoveryContext?.headroom}
        allowed={recoveryContext?.allowed}
        referenceMinor={null}
        extraHint={undefined}
      />

      <section aria-label="Financial impact" className="rounded-glass-sm border border-border bg-white/[0.025] p-4" data-testid="refund-preview">
        <h3 className="mb-2 text-xs font-semibold uppercase tracking-[0.14em] text-text-muted">Financial impact</h3>
        {problem ? (
          <p role="alert" className="text-sm text-error" data-testid="refund-problem">
            {problem}
          </p>
        ) : impact ? (
          <dl className="grid grid-cols-2 gap-x-4 gap-y-1 text-sm text-text-secondary" data-testid="refund-projected">
            <dt>Revenue reduction</dt>
            <dd className="text-right tabular-nums text-white" data-testid="refund-impact-revenue">{preview?.eligibility.revenue_effect === true ? `-${money(impact.revenueReductionMinor)}` : money(0)}</dd>
            <dt>Profit impact</dt>
            <dd className="text-right tabular-nums text-white" data-testid="refund-impact-profit">
              {preview?.eligibility.revenue_effect === true ? (impact.profitImpactMinor < 0 ? `-${money(-impact.profitImpactMinor)}` : money(impact.profitImpactMinor)) : money(0)}
            </dd>
          </dl>
        ) : (
          <p className="text-sm text-text-muted">Enter the refund to see the effect here.</p>
        )}
        {ready && preview?.eligibility.revenue_effect !== true ? <p className="mt-2 text-xs text-text-muted">A returned deposit on an order that was not completed does not change revenue.</p> : null}
      </section>

      {ready && showLoyalty && loyaltyPlan ? (
        <section className="flex flex-col gap-2 rounded-glass-sm border border-border bg-white/[0.025] p-4" data-testid="refund-loyalty">
          <h3 className="text-xs font-semibold uppercase tracking-[0.14em] text-text-muted">Loyalty points</h3>
          <p className="text-sm text-text-secondary">{loyaltyPlan.explanation}</p>
          {loyaltyPlan.allowed ? (
            <div className="flex flex-col gap-1.5 text-sm text-text-secondary">
              <label className="flex items-center gap-2">
                <input type="radio" name="loyalty_choice" checked={loyalty === "leave"} onChange={() => setLoyalty("leave")} className="h-4 w-4 accent-[rgb(var(--color-primary))]" data-testid="refund-loyalty-leave" />
                Leave the customer&apos;s points unchanged
              </label>
              <label className="flex items-center gap-2">
                <input type="radio" name="loyalty_choice" checked={loyalty === "apply"} onChange={() => setLoyalty("apply")} className="h-4 w-4 accent-[rgb(var(--color-primary))]" data-testid="refund-loyalty-apply" />
                Take {loyaltyPlan.proposed_points} point{loyaltyPlan.proposed_points === 1 ? "" : "s"} back
              </label>
            </div>
          ) : (
            <p className="text-xs text-warning" data-testid="refund-loyalty-blocked">The points cannot be taken back automatically. The refund is still recorded.</p>
          )}
        </section>
      ) : null}

      <section aria-label="Confirm" className="flex flex-col gap-3 rounded-glass-sm border border-border-strong bg-white/[0.04] p-4">
        <label className="flex items-start gap-2.5 text-sm text-white">
          <input type="checkbox" checked={returned} onChange={(e) => setReturned(e.target.checked)} className="mt-0.5 h-4 w-4 shrink-0 accent-[rgb(var(--color-primary))]" data-testid="refund-returned" />
          <span>The money has already been returned to the customer.</span>
        </label>
        <p className="text-xs text-text-muted" data-testid="refund-not-a-transfer">{returned ? "It will be recorded as confirmed and count in the reports." : NOT_A_TRANSFER}</p>
        <div>
          <Submit pending={pending} pendingLabel="Recording…" disabled={!ready}>
            {returned ? "Record confirmed refund" : "Record pending refund"}
          </Submit>
        </div>
      </section>
    </form>
  );
}

// ---------------------------------------------------------------------------------------------------------------
// The refund page: confirm, cancel, correct, decide the points, tie to an order
// ---------------------------------------------------------------------------------------------------------------
export function ConfirmRefundForm({
  refundId, idempotencyKey, defaultMethod, defaultReference, intent, recoveryInitial, headroom, revenueEffect,
}: {
  refundId: string; idempotencyKey: string; defaultMethod: string; defaultReference: string | null; intent: "apply" | "leave" | null;
  /** The recoverable cost proposed when the refund was recorded, as the text the field starts with ("" = not stated). */
  recoveryInitial: string;
  headroom: RecoveryHeadroom | null;
  revenueEffect: boolean;
}) {
  const [state, action, pending] = useStaffForm(confirmRefundAction);
  const key = useIdempotencyKey(`refund-confirm:${refundId}`, idempotencyKey, "1", state);
  const [recoveryText, setRecoveryText] = useState(recoveryInitial);
  const today = todayQatar();
  return (
    <form action={action} className="flex flex-col gap-4" noValidate data-testid="refund-confirm-form">
      <input type="hidden" name="refund_id" value={refundId} />
      <input type="hidden" name="idempotency_key" value={key} />
      <input type="hidden" name="loyalty" value={intent ?? ""} />
      <input type="hidden" name="recovery_initial" value={recoveryInitial} />
      <Feedback state={state} />
      <div className="grid gap-4 sm:grid-cols-3">
        <Field id="cf-date" label="Date the money was returned" error={errorOf(state, "issued_on")}>
          <Input state={state} id="cf-date" name="issued_on" type="date" defaultValue={today} max={today} />
        </Field>
        <Field id="cf-method" label="Method" error={errorOf(state, "method")}>
          <Select state={state} id="cf-method" name="method" defaultValue={defaultMethod}>
            {REFUND_METHODS.map((m) => (
              <option key={m} value={m}>
                {refundMethodLabel(m)}
              </option>
            ))}
          </Select>
        </Field>
        <Field id="cf-ref" label="Transaction reference" error={errorOf(state, "reference")}>
          <Input state={state} id="cf-ref" name="reference" maxLength={120} autoComplete="off" defaultValue={defaultReference ?? ""} />
        </Field>
      </div>
      <RecoveryField
        state={state}
        id="cf-recovery"
        value={recoveryText}
        onChange={setRecoveryText}
        headroom={headroom}
        allowed={revenueEffect}
        extraHint="Confirm or correct the recovered cost now. It counts in the reports from the moment the refund is confirmed."
      />
      <Check state={state} name="acknowledged" id="cf-ack">
        I confirm that this money has really been returned to the customer. Confirming it makes it count in the reports.
      </Check>
      <div>
        <Submit pending={pending} pendingLabel="Confirming…">
          Confirm refund
        </Submit>
      </div>
    </form>
  );
}

/** Record or correct the recoverable product cost of a pending or confirmed refund later (the product came back afterwards, or the first figure was wrong). */
export function RecordRecoveryForm({
  refundId, idempotencyKey, currentText, headroom, revenueEffect, confirmed, revision,
}: {
  refundId: string; idempotencyKey: string; currentText: string; headroom: RecoveryHeadroom | null; revenueEffect: boolean; confirmed: boolean; revision: number;
}) {
  const [state, action, pending] = useStaffForm(recordRefundRecoveryAction);
  const key = useIdempotencyKey(`refund-recovery:${refundId}`, idempotencyKey, String(revision), state);
  const [recoveryText, setRecoveryText] = useState(currentText);
  const today = todayQatar();
  return (
    <form action={action} className="flex flex-col gap-4" noValidate data-testid="refund-recovery-form">
      <input type="hidden" name="refund_id" value={refundId} />
      <input type="hidden" name="idempotency_key" value={key} />
      <Feedback state={state} />
      <RecoveryField state={state} id="rr-recovery" value={recoveryText} onChange={setRecoveryText} headroom={headroom} allowed={revenueEffect} extraHint={confirmed ? undefined : RECOVERY_PENDING_NOTE} />
      <div className="grid gap-4 sm:grid-cols-2">
        {confirmed ? (
          <Field id="rr-date" label="Date of the recovery (optional)" hint="Empty = the refund's own date. Reports use this date, not the date of the sale." error={errorOf(state, "effective_date")}>
            <Input state={state} id="rr-date" name="effective_date" type="date" max={today} />
          </Field>
        ) : null}
        <Field id="rr-note" label="Why? (kept in the history)" error={errorOf(state, "note")}>
          <Input state={state} id="rr-note" name="note" maxLength={500} autoComplete="off" placeholder="e.g. the product came back on 12 May" />
        </Field>
      </div>
      <div>
        <Submit pending={pending} pendingLabel="Saving…">
          Save the recoverable product cost
        </Submit>
      </div>
    </form>
  );
}

export function CancelRefundForm({ refundId, idempotencyKey }: { refundId: string; idempotencyKey: string }) {
  const [state, action, pending] = useStaffForm(cancelRefundAction);
  const key = useIdempotencyKey(`refund-cancel:${refundId}`, idempotencyKey, "1", state);
  return (
    <details className="rounded-glass-sm border border-border p-4">
      <summary className="cursor-pointer text-sm font-semibold text-text-secondary hover:text-white">Cancel this refund</summary>
      <form action={action} className="mt-3 flex flex-col gap-3" noValidate data-testid="refund-cancel-form">
        <input type="hidden" name="refund_id" value={refundId} />
        <input type="hidden" name="idempotency_key" value={key} />
        <Feedback state={state} />
        <Field id="cx-outcome" label="What happened" error={errorOf(state, "outcome")}>
          <Select state={state} id="cx-outcome" name="outcome" defaultValue="cancelled">
            <option value="cancelled">Cancelled: it will not happen</option>
            <option value="failed">Failed: the return did not go through</option>
          </Select>
        </Field>
        <Field id="cx-reason" label="Reason" error={errorOf(state, "reason")}>
          <Input state={state} id="cx-reason" name="reason" maxLength={500} autoComplete="off" />
        </Field>
        <p className="text-xs text-text-muted">No money was returned, so nothing is reversed. The amount can be refunded again.</p>
        <div>
          <Submit pending={pending} tone="danger" pendingLabel="Cancelling…">
            Cancel refund
          </Submit>
        </div>
      </form>
    </details>
  );
}

export function CorrectRefundForm({ refundId, idempotencyKey }: { refundId: string; idempotencyKey: string }) {
  const [state, action, pending] = useStaffForm(correctRefundAction);
  const key = useIdempotencyKey(`refund-correct:${refundId}`, idempotencyKey, "1", state);
  return (
    <details className="rounded-glass-sm border border-border p-4">
      <summary className="cursor-pointer text-sm font-semibold text-text-secondary hover:text-error">Correct this refund (recorded in error)</summary>
      <form action={action} className="mt-3 flex flex-col gap-3" noValidate data-testid="refund-correct-form">
        <input type="hidden" name="refund_id" value={refundId} />
        <input type="hidden" name="idempotency_key" value={key} />
        <Feedback state={state} />
        <Field id="cr-reason" label="Reason for the correction" error={errorOf(state, "reason")}>
          <Input state={state} id="cr-reason" name="reason" maxLength={500} autoComplete="off" />
        </Field>
        <Field id="cr-typed" label="Type CORRECT to confirm" error={errorOf(state, "typed_confirmation")}>
          <Input state={state} id="cr-typed" name="typed_confirmation" autoComplete="off" maxLength={10} />
        </Field>
        <p className="text-xs text-text-muted">
          The record is withdrawn from the reports and stays in the history. This does <strong>not</strong> return any money and does not undo a transfer that was made; points taken for it are given back.
        </p>
        <div>
          <Submit pending={pending} tone="danger" pendingLabel="Correcting…">
            Withdraw this refund record
          </Submit>
        </div>
      </form>
    </details>
  );
}

export function LoyaltyDecisionForm({ refundId, idempotencyKey, proposedPoints, allowed, explanation }: { refundId: string; idempotencyKey: string; proposedPoints: number; allowed: boolean; explanation: string }) {
  const [state, action, pending] = useStaffForm(decideRefundLoyaltyAction);
  const key = useIdempotencyKey(`refund-loyalty:${refundId}`, idempotencyKey, String(proposedPoints), state);
  return (
    <form action={action} className="flex flex-col gap-3" noValidate data-testid="refund-loyalty-form">
      <input type="hidden" name="refund_id" value={refundId} />
      <input type="hidden" name="idempotency_key" value={key} />
      <Feedback state={state} />
      <p className="text-sm text-text-secondary">{explanation}</p>
      <p className="text-sm text-white">
        Proposed: take back <strong>{proposedPoints}</strong> point{proposedPoints === 1 ? "" : "s"}.
      </p>
      <Field id="ld-action" label="Decision" error={errorOf(state, "action")}>
        <Select state={state} id="ld-action" name="action" defaultValue="leave">
          <option value="leave">Leave the customer&apos;s points unchanged</option>
          {allowed ? <option value="apply">Take the points back (audited adjustment)</option> : null}
        </Select>
      </Field>
      <Field id="ld-note" label="Note (optional)" error={errorOf(state, "note")}>
        <Input state={state} id="ld-note" name="note" maxLength={500} autoComplete="off" />
      </Field>
      <div>
        <Submit pending={pending} pendingLabel="Saving…">
          Save the decision about the points
        </Submit>
      </div>
    </form>
  );
}

export function AllocateRefundForm({ refundId, amountLabel }: { refundId: string; amountLabel: string }) {
  const [state, action, pending] = useStaffForm(allocateRefundAction);
  return (
    <form action={action} className="flex flex-col gap-3" noValidate data-testid="refund-allocate-form">
      <input type="hidden" name="refund_id" value={refundId} />
      <Feedback state={state} />
      <p className="text-sm text-text-secondary">
        This {amountLabel} refund came from a historical import and is not tied to any order. If you know which order it belongs to, name it: it stays the same refund, so it is never counted twice, and no points or payments are touched.
      </p>
      <div className="grid gap-4 sm:grid-cols-2">
        <Field id="al-ref" label="Order reference" hint="Exactly, like H-2509-00012." error={errorOf(state, "order_ref")}>
          <Input state={state} id="al-ref" name="order_ref" maxLength={20} autoComplete="off" />
        </Field>
        <Field id="al-reason" label="How do you know?" error={errorOf(state, "reason")}>
          <Input state={state} id="al-reason" name="reason" maxLength={500} autoComplete="off" />
        </Field>
      </div>
      <div>
        <Submit pending={pending} pendingLabel="Tying…">
          Tie this refund to the order
        </Submit>
      </div>
    </form>
  );
}
