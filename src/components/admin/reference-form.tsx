"use client";

/** Owner only: give this imported order its existing official number (for example 261007). Shown only while the order still has a legacy reference. */
import { assignOrderReferenceAction } from "@/lib/staff/reference-actions";
import { Feedback, Field, Input, Submit, errorOf, useStaffForm } from "./forms";

export function AssignReferenceForm({ orderId, currentRef }: { orderId: string; currentRef: string }) {
  const [state, action, pending] = useStaffForm(assignOrderReferenceAction);
  return (
    <details className="rounded-glass-sm border border-border p-4" data-testid="assign-reference">
      <summary className="cursor-pointer text-sm font-semibold text-text-secondary hover:text-white">Give this order its official number</summary>
      <form action={action} className="mt-3 flex flex-col gap-3" noValidate data-testid="assign-reference-form">
        <input type="hidden" name="order_id" value={orderId} />
        <Feedback state={state} />
        <p className="text-xs text-text-muted">Its current number is {currentRef}. Enter the official number you already hold for this order, for example 261007. The old number stays searchable.</p>
        <Field id="official-ref" label="Official order number" error={errorOf(state, "official_ref")}>
          <Input state={state} id="official-ref" name="official_ref" inputMode="numeric" maxLength={12} autoComplete="off" placeholder="261007" />
        </Field>
        <div>
          <Submit pending={pending} pendingLabel="Saving…">
            Save the official number
          </Submit>
        </div>
      </form>
    </details>
  );
}
