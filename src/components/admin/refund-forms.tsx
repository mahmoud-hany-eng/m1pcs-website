"use client";

/**
 * The refund screens' forms. They post to server actions (src/lib/staff/refund-actions.ts) and show what comes back. Every figure shown here (the
 * ceiling, the net revenue, the points) is worked out by the DATABASE for the current choices (previewRefundAction) and only displayed: the browser never
 * decides what may be refunded. Recording a refund moves no money, and each screen says so before the person can press the button.
 */
import { useEffect, useMemo, useRef, useState, useTransition } from "react";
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
  NOT_A_TRANSFER, RECOVERY_PENDING_NOTE, REFUND_METHODS, parseRecoveryAmount, projectOrderFinancials, recoveryImpactLines, refundImpactLines, refundMethodLabel,
} from "@/lib/staff/refunds";
import type { OrderRefundStatus, RecoveryHeadroom, RefundItemLine, RefundPreview } from "@/lib/staff/refund-types";
import { parseQarToMinor } from "@/lib/platform/money";
import { Check, Feedback, Field, Input, Select, Submit, errorOf, inputClass, useStaffForm } from "./forms";
import { useIdempotencyKey } from "./use-idempotency-key";
import { RecoveryField } from "./recovery-field";
import { orderRefundLabel } from "@/lib/staff/refunds";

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
  const [qty, setQty] = useState<Record<string, string>>({});
  const [status, setStatus] = useState<"pending" | "issued">("pending");
  const [loyalty, setLoyalty] = useState<"apply" | "leave">("leave");
  const [recoveryText, setRecoveryText] = useState("");
  const [preview, setPreview] = useState<RefundPreview | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [, startPreview] = useTransition();
  const seq = useRef(0);

  const selected = useMemo(
    () =>
      p.items
        .map((i) => ({ item_id: i.item_id, quantity: Number(qty[i.item_id] ?? "0") }))
        .filter((i) => Number.isInteger(i.quantity) && i.quantity > 0),
    [p.items, qty],
  );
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
  const dateDefault = todayQatar();
  const recoveryContext = preview?.recovery ?? p.initialRecovery ?? null;
  const recoveryParsed = parseRecoveryAmount(recoveryText);
  const recoveryMinor = recoveryParsed.ok ? recoveryParsed.minor : null;
  const projected = ready && recoveryContext ? projectOrderFinancials(recoveryContext.financials, amount, recoveryMinor, preview?.eligibility.revenue_effect === true) : null;

  return (
    <form action={action} className="flex flex-col gap-6" noValidate data-testid="refund-form">
      <input type="hidden" name="order_id" value={p.orderId} />
      <input type="hidden" name="idempotency_key" value={key} />
      <input type="hidden" name="expected_active_minor" value={String(p.activeMinor)} />
      <input type="hidden" name="scope" value={scope} />
      <input type="hidden" name="loyalty" value={showLoyalty ? loyalty : "leave"} />
      <Feedback state={state} />
      {state.status === "error" && state.fieldErrors?.form ? <p role="alert" className="text-sm text-error">{state.fieldErrors.form}</p> : null}

      <section aria-label="The order" className="flex flex-col gap-3">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <h2 className="font-display text-lg font-semibold text-white">
            {p.orderRef} <span className="text-sm font-normal text-text-secondary">· {p.customerName}</span>
          </h2>
          {p.refundStatus !== "none" ? <span className="text-xs font-semibold uppercase tracking-[0.12em] text-warning" data-testid="refund-order-status">{orderRefundLabel(p.refundStatus)}</span> : null}
        </div>
        <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
          <Tile label="Original order amount" value={money(p.netPayableMinor)} testId="refund-tile-order" />
          <Tile label={p.basis === "historical_revenue" ? "Revenue recorded" : "Total paid"} value={money(p.basis === "historical_revenue" ? p.netPayableMinor : p.paidMinor)} hint={p.basis === "historical_revenue" ? "Historical order: no payment records" : undefined} testId="refund-tile-paid" />
          <Tile label="Previous refunds" value={money(p.activeMinor)} hint={p.pendingMinor > 0 ? `${money(p.pendingMinor)} still pending` : undefined} testId="refund-tile-previous" />
          <Tile label="Remaining refundable" value={money(p.remainingMinor)} testId="refund-tile-remaining" tone="good" />
        </div>
        <p className="rounded-glass-sm border border-warning/40 bg-warning/10 px-4 py-3 text-sm text-warning" data-testid="refund-not-a-transfer">{NOT_A_TRANSFER}</p>
      </section>

      <fieldset className="flex flex-col gap-2">
        <legend className="mb-1 text-sm font-medium text-white/90">What are you refunding?</legend>
        <div className="grid gap-3 sm:grid-cols-2">
          {(
            [
              ["partial", "Partial refund", "Part of the order: choose items or enter an amount."],
              ["full", "Full refund", `Everything that can still be refunded (${money(p.remainingMinor)}).`],
            ] as const
          ).map(([value, title, text]) => (
            <label key={value} className={`flex cursor-pointer flex-col gap-1 rounded-glass-sm border p-4 text-sm transition-colors ${scope === value ? "border-primary bg-primary/10" : "border-border bg-white/[0.025] hover:bg-white/[0.05]"}`}>
              <span className="flex items-center gap-2 font-semibold text-white">
                <input type="radio" name="scope_choice" value={value} checked={scope === value} onChange={() => setScope(value)} className="h-4 w-4 accent-[rgb(var(--color-primary))]" data-testid={`refund-scope-${value}`} />
                {title}
              </span>
              <span className="pl-6 text-xs text-text-secondary">{text}</span>
            </label>
          ))}
        </div>
      </fieldset>

      {scope === "partial" ? (
        <>
          {p.items.length > 0 ? (
            <fieldset className="flex flex-col gap-2" data-testid="refund-items">
              <legend className="mb-1 text-sm font-medium text-white/90">Items (optional)</legend>
              <p className="text-xs text-text-muted">Choosing items works out the amount and records which lines it was for. It never restocks anything and never changes a cost.</p>
              <ul className="flex flex-col gap-2">
                {p.items.map((i) => {
                  const left = Math.max(i.quantity - i.refunded_quantity, 0);
                  return (
                    <li key={i.item_id} className="flex flex-wrap items-center gap-3 rounded-glass-sm border border-border bg-white/[0.025] px-3 py-2.5 text-sm">
                      <span className="min-w-0 flex-1 text-text-secondary">
                        <span className="text-white">{i.description}</span>
                        <span className="block text-xs text-text-muted">
                          {i.quantity} × {money(i.unit_price_minor)}
                          {i.refunded_quantity > 0 ? ` · ${i.refunded_quantity} already refunded or pending` : ""}
                        </span>
                      </span>
                      <label className="flex items-center gap-2 text-xs text-text-muted" htmlFor={`qty-${i.item_id}`}>
                        Quantity to refund
                        <input
                          id={`qty-${i.item_id}`}
                          name={`qty_${i.item_id}`}
                          type="number"
                          inputMode="numeric"
                          min={0}
                          max={left}
                          step={1}
                          disabled={left === 0}
                          value={qty[i.item_id] ?? ""}
                          placeholder="0"
                          onChange={(e) => setQty((q) => ({ ...q, [i.item_id]: e.target.value }))}
                          className={`${inputClass} !w-20 text-center`}
                          data-testid="refund-item-qty"
                        />
                        <span>of {left}</span>
                      </label>
                    </li>
                  );
                })}
              </ul>
              {state.status === "error" && state.fieldErrors?.items ? <p role="alert" className="text-xs text-error">{state.fieldErrors.items}</p> : null}
            </fieldset>
          ) : (
            <p className="text-xs text-text-muted" data-testid="refund-no-items">This order has no item lines to choose from (an imported historical order), so the refund is by amount.</p>
          )}
          <Field id="rf-amount" label="Refund amount (QAR)" hint={selected.length > 0 && amountText.trim() === "" ? "Left empty: the chosen items set the amount." : "Leave empty only when you choose items."} error={errorOf(state, "amount")}>
            <Input state={state} id="rf-amount" name="amount" inputMode="decimal" maxLength={16} value={amountText} onChange={(e) => setAmountText(e.target.value)} placeholder={resolved?.ok && selected.length > 0 && amountText.trim() === "" ? String((resolved.amount_minor ?? 0) / 100) : "e.g. 220"} data-testid="refund-amount" />
          </Field>
        </>
      ) : null}

      <fieldset className="flex flex-col gap-2">
        <legend className="mb-1 text-sm font-medium text-white/90">Has the money already been returned?</legend>
        <div className="grid gap-3 sm:grid-cols-2">
          {(
            [
              ["pending", "No: record it as pending", "Nothing has been returned yet. You will confirm it later, on the refund page."],
              ["issued", "Yes: the money was already returned", "It is recorded as confirmed and counts in the reports straight away."],
            ] as const
          ).map(([value, title, text]) => (
            <label key={value} className={`flex cursor-pointer flex-col gap-1 rounded-glass-sm border p-4 text-sm transition-colors ${status === value ? "border-primary bg-primary/10" : "border-border bg-white/[0.025] hover:bg-white/[0.05]"}`}>
              <span className="flex items-center gap-2 font-semibold text-white">
                <input type="radio" name="status" value={value} checked={status === value} onChange={() => setStatus(value)} className="h-4 w-4 accent-[rgb(var(--color-primary))]" data-testid={`refund-status-${value}`} />
                {title}
              </span>
              <span className="pl-6 text-xs text-text-secondary">{text}</span>
            </label>
          ))}
        </div>
      </fieldset>

      <div className="grid gap-4 sm:grid-cols-2">
        <Field id="rf-method" label="Refund method" required error={errorOf(state, "method")}>
          <Select state={state} id="rf-method" name="method" defaultValue="">
            <option value="" disabled>
              Choose…
            </option>
            {REFUND_METHODS.map((m) => (
              <option key={m} value={m}>
                {refundMethodLabel(m)}
              </option>
            ))}
          </Select>
        </Field>
        <Field id="rf-date" label="Refund date" hint="Defaults to today (Qatar). Reports use this date." error={errorOf(state, "refund_date")}>
          <Input state={state} id="rf-date" name="refund_date" type="date" defaultValue={dateDefault} max={dateDefault} />
        </Field>
        <Field id="rf-ref" label="Transaction reference (optional)" hint="For example the Fawran or bank transaction number. Shown on the refund document." error={errorOf(state, "reference")}>
          <Input state={state} id="rf-ref" name="reference" maxLength={120} autoComplete="off" />
        </Field>
        <Field id="rf-reason" label="Reason" required hint="Kept private. Not shown to the customer." error={errorOf(state, "reason")}>
          <Input state={state} id="rf-reason" name="reason" maxLength={500} autoComplete="off" />
        </Field>
      </div>
      <Field id="rf-notes" label="Internal notes (optional)" hint="Staff only. Never shown to the customer." error={errorOf(state, "notes")}>
        <Input state={state} id="rf-notes" name="notes" maxLength={1000} autoComplete="off" />
      </Field>
      <RecoveryField
        state={state}
        id="rf-recovery"
        value={recoveryText}
        onChange={setRecoveryText}
        headroom={recoveryContext?.headroom}
        allowed={recoveryContext?.allowed}
        referenceMinor={scope === "partial" && selected.length > 0 ? (preview?.recovery?.item_cost_reference_minor ?? null) : null}
        extraHint={status === "pending" ? RECOVERY_PENDING_NOTE : undefined}
      />

      <section aria-label="What this will change" className="grid gap-4 lg:grid-cols-2" data-testid="refund-preview">
        <div className="flex flex-col gap-2 rounded-glass-sm border border-border bg-white/[0.025] p-4">
          <h3 className="text-xs font-semibold uppercase tracking-[0.14em] text-text-muted">Financial impact</h3>
          {problem ? (
            <p role="alert" className="text-sm text-error" data-testid="refund-problem">
              {problem}
            </p>
          ) : ready && preview?.financial ? (
            <>
              <p className="text-sm text-white" data-testid="refund-impact-amount">
                This refund: <strong>{money(amount)}</strong> {preview.eligibility.revenue_effect ? "(reduces revenue)" : "(deposit returned; revenue unchanged)"}
              </p>
              <dl className="grid grid-cols-2 gap-x-4 gap-y-1 text-sm text-text-secondary">
                <dt>Refunded in total afterwards</dt>
                <dd className="text-right tabular-nums text-white" data-testid="refund-after-total">{money(preview.financial.refunded_after_minor)}</dd>
                <dt>Still refundable afterwards</dt>
                <dd className="text-right tabular-nums text-white" data-testid="refund-after-remaining">{money(preview.financial.remaining_after_minor)}</dd>
                {preview.financial.net_revenue_after_minor !== null ? (
                  <>
                    <dt>Net revenue of this order</dt>
                    <dd className="text-right tabular-nums text-white" data-testid="refund-after-net">
                      {money(preview.financial.net_revenue_before_minor)} → {money(preview.financial.net_revenue_after_minor)}
                    </dd>
                  </>
                ) : null}
              </dl>
              <ul className="list-disc pl-5 text-xs text-text-muted">
                {refundImpactLines({ amountMinor: amount, revenueEffect: preview.eligibility.revenue_effect === true, format: formatQar }).map((l) => (
                  <li key={l}>{l}</li>
                ))}
                {recoveryImpactLines({ refundMinor: amount, recoveryMinor, revenueEffect: preview.eligibility.revenue_effect === true, confirmed: status === "issued", format: formatQar }).map((l) => (
                  <li key={l} data-testid="refund-recovery-impact">{l}</li>
                ))}
              </ul>
              {projected ? (
                <dl className="grid grid-cols-2 gap-x-4 gap-y-1 border-t border-border pt-2 text-sm text-text-secondary" data-testid="refund-projected">
                  <dt>Net revenue afterwards</dt>
                  <dd className="text-right tabular-nums text-white" data-testid="refund-projected-net">{money(projected.netRevenueMinor)}</dd>
                  <dt>Direct costs afterwards</dt>
                  <dd className="text-right tabular-nums text-white" data-testid="refund-projected-costs">{money(projected.adjustedCostsMinor)}</dd>
                  <dt>Profit of this order afterwards</dt>
                  <dd className="text-right tabular-nums text-white" data-testid="refund-projected-profit">{money(projected.adjustedProfitMinor)}</dd>
                  <dt>Profit reduction from this refund</dt>
                  <dd className="text-right tabular-nums text-white" data-testid="refund-projected-reduction">{money(projected.profitReductionMinor)}</dd>
                </dl>
              ) : null}
            </>
          ) : (
            <p className="text-sm text-text-muted">Choose what to refund and the effect appears here.</p>
          )}
        </div>
        <div className="flex flex-col gap-2 rounded-glass-sm border border-border bg-white/[0.025] p-4" data-testid="refund-loyalty">
          <h3 className="text-xs font-semibold uppercase tracking-[0.14em] text-text-muted">Loyalty points</h3>
          {!ready ? (
            <p className="text-sm text-text-muted">Shown once the refund is worked out.</p>
          ) : showLoyalty && loyaltyPlan ? (
            <>
              <p className="text-sm text-text-secondary">{loyaltyPlan.explanation}</p>
              <p className="text-sm text-white">
                Proposed: take back <strong data-testid="refund-loyalty-points">{loyaltyPlan.proposed_points}</strong> point{loyaltyPlan.proposed_points === 1 ? "" : "s"}
                {loyaltyPlan.balance !== undefined ? <span className="text-text-muted"> (balance {loyaltyPlan.balance} → {loyaltyPlan.balance_after})</span> : null}
              </p>
              {loyaltyPlan.allowed ? (
                <div className="flex flex-col gap-1.5 text-sm text-text-secondary">
                  <label className="flex items-center gap-2">
                    <input type="radio" name="loyalty_choice" checked={loyalty === "leave"} onChange={() => setLoyalty("leave")} className="h-4 w-4 accent-[rgb(var(--color-primary))]" data-testid="refund-loyalty-leave" />
                    Leave the customer&apos;s points unchanged
                  </label>
                  <label className="flex items-center gap-2">
                    <input type="radio" name="loyalty_choice" checked={loyalty === "apply"} onChange={() => setLoyalty("apply")} className="h-4 w-4 accent-[rgb(var(--color-primary))]" data-testid="refund-loyalty-apply" />
                    Take the points back (an audited adjustment, made when the refund is confirmed)
                  </label>
                </div>
              ) : (
                <p className="text-xs text-warning" data-testid="refund-loyalty-blocked">The points cannot be taken back automatically. The refund is still recorded; the owner decides about the points afterwards.</p>
              )}
            </>
          ) : (
            <p className="text-sm text-text-secondary" data-testid="refund-loyalty-none">{loyaltyPlan?.explanation ?? "No points are affected by this refund."}</p>
          )}
        </div>
      </section>

      <section aria-label="Confirm" className="flex flex-col gap-3 rounded-glass-sm border border-border-strong bg-white/[0.04] p-4">
        <p className="text-sm text-white" data-testid="refund-confirm-summary">
          {ready
            ? `You are recording a ${status === "issued" ? "CONFIRMED (money already returned)" : "PENDING (money not yet returned)"} ${scope} refund of ${money(amount)} on ${p.orderRef}.`
            : "Choose what to refund to see the summary."}
        </p>
        <Check state={state} name="acknowledged" id="rf-ack">
          {status === "issued" ? "I confirm that this money has really been returned to the customer." : "I understand that recording this refund does not send any money to the customer."}
        </Check>
        <div>
          <Submit pending={pending} pendingLabel="Recording…" disabled={!ready}>
            {status === "issued" ? "Record confirmed refund" : "Record pending refund"}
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
