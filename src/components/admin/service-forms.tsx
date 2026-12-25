"use client";

/**
 * One-time services (PLAT-0031): assembly with the customer's own parts, activation and the like. A service has a description, a full price and a payment; no packages or tracking.
 * Recording the payment and completing is one step, and only after an explicit confirmation that the money was received.
 */
import { useState, type ReactNode } from "react";
import { completeServiceOrderAction, createServiceOrderAction } from "@/lib/staff/simplify-actions";
import { SIMPLE_PAYMENT_METHODS } from "@/lib/staff/simplify";
import { formatQar, parseQarToMinor } from "@/lib/platform/money";
import { Check, Feedback, Field, Input, Select, Submit, errorOf, useStaffForm } from "./forms";
import { useIdempotencyKey } from "./use-idempotency-key";

function MethodField({ id, state }: { id: string; state: ReturnType<typeof useStaffForm>[0] }) {
  return (
    <Field id={id} label="Payment method" error={errorOf(state, "method")} required>
      <Select state={state} id={id} name="method" defaultValue="">
        <option value="" disabled>
          Choose…
        </option>
        {SIMPLE_PAYMENT_METHODS.map((m) => (
          <option key={m.value} value={m.value}>
            {m.label}
          </option>
        ))}
      </Select>
    </Field>
  );
}

export function ServiceOrderForm({ customerId, customerName, idempotencyKey, canTakePayment }: { customerId: string; customerName: string; idempotencyKey: string; canTakePayment: boolean }) {
  const [state, action, pending] = useStaffForm(createServiceOrderAction);
  const key = useIdempotencyKey(`service-order:${customerId}`, idempotencyKey, "", state);
  const [price, setPrice] = useState("");
  const [received, setReceived] = useState(false);
  const minor = price.trim() === "" ? null : parseQarToMinor(price.trim());
  const created = state.status === "success";
  return (
    <form action={action} noValidate className="flex flex-col gap-4" data-testid="service-order-form">
      <fieldset disabled={created} className="contents">
        <input type="hidden" name="customer_id" value={customerId} />
        <input type="hidden" name="idempotency_key" value={key} />
        <Feedback state={state} />
        <p className="text-sm text-text-secondary">
          Customer: <span className="font-semibold text-white">{customerName}</span>
        </p>
        <Field id="sv-desc" label="Service" hint="One line, for example: PC assembly with the customer's own parts" error={errorOf(state, "description")} required>
          <Input state={state} id="sv-desc" name="description" maxLength={200} autoComplete="off" />
        </Field>
        <Field id="sv-price" label="Full price (QAR)" error={errorOf(state, "price")} required>
          <Input state={state} id="sv-price" name="price" inputMode="decimal" placeholder="0.00" maxLength={16} autoComplete="off" value={price} onChange={(e) => setPrice(e.target.value)} />
        </Field>
        {canTakePayment ? (
          <div className="flex flex-col gap-3 rounded-glass-sm border border-border-strong bg-white/[0.04] p-4">
            <label className="flex items-start gap-2.5 text-sm text-text-secondary" htmlFor="sv-received">
              <input id="sv-received" type="checkbox" name="received" value="yes" checked={received} onChange={(e) => setReceived(e.target.checked)} className="mt-0.5 h-4 w-4 shrink-0 accent-[rgb(var(--color-primary))]" />
              <span>
                I have received the full payment{minor ? <span className="font-semibold text-white"> of {formatQar(minor)}</span> : null}. Record it and complete the service.
              </span>
            </label>
            {received ? (
              <div className="grid gap-4 sm:grid-cols-2">
                <MethodField id="sv-method" state={state} />
                <Field id="sv-ref" label="Payment reference" hint="Optional" error={errorOf(state, "reference")}>
                  <Input state={state} id="sv-ref" name="reference" maxLength={100} autoComplete="off" />
                </Field>
              </div>
            ) : null}
          </div>
        ) : null}
        <div>
          <Submit pending={pending} disabled={created} pendingLabel="Saving…">
            {created ? "Saved" : received ? "Record payment and complete" : "Save unpaid service"}
          </Submit>
        </div>
      </fieldset>
    </form>
  );
}

export function CompleteServiceForm({ orderId, owedMinor, canTakePayment }: { orderId: string; owedMinor: number; canTakePayment: boolean }) {
  const [state, action, pending] = useStaffForm(completeServiceOrderAction);
  if (owedMinor > 0 && !canTakePayment) return <p className="text-sm text-text-muted">The payment has to be recorded before this service can be completed.</p>;
  return (
    <form action={action} noValidate className="flex flex-col gap-4" data-testid="complete-service-form">
      <input type="hidden" name="order_id" value={orderId} />
      <input type="hidden" name="expected_paid_minor" value={owedMinor} />
      <Feedback state={state} />
      {owedMinor > 0 ? (
        <>
          <Check state={state} id="cs-received" name="received">
            I have received the remaining <span className="font-semibold text-white">{formatQar(owedMinor)}</span>. Record it and complete the service.
          </Check>
          <div className="grid gap-4 sm:grid-cols-2">
            <MethodField id="cs-method" state={state} />
            <Field id="cs-ref" label="Payment reference" hint="Optional" error={errorOf(state, "reference")}>
              <Input state={state} id="cs-ref" name="reference" maxLength={100} autoComplete="off" />
            </Field>
          </div>
        </>
      ) : null}
      <div>
        <Submit pending={pending} disabled={state.status === "success"}>
          {owedMinor > 0 ? "Record payment and complete" : "Complete service"}
        </Submit>
      </div>
    </form>
  );
}

/** The first choice on New order: parts or a PC (with packages and tracking), or a one-time service. */
export function OrderKindSwitch({ goods, service }: { goods: ReactNode; service: ReactNode }) {
  const [kind, setKind] = useState<"goods" | "service">("goods");
  const choice = (value: "goods" | "service", label: string) => (
    <button type="button" onClick={() => setKind(value)} aria-pressed={kind === value} data-testid={`order-kind-${value}`} className={`inline-flex min-h-[2.75rem] items-center rounded-full px-5 text-sm font-semibold ${kind === value ? "btn-red btn-sheen" : "btn-glass"}`}>
      {label}
    </button>
  );
  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-wrap gap-2" role="group" aria-label="What is this order?">
        {choice("goods", "PC or parts")}
        {choice("service", "Services")}
      </div>
      {kind === "goods" ? goods : service}
    </div>
  );
}
