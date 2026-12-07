"use client";

/**
 * The compact forms of the simplified workflow (PLAT-0013): a new order, a package's tracking, a direct cost, a payment, and the compact
 * confirmation dialog for removing a cost or reversing a payment. Each form posts to a server action (simplify-actions.ts); the server
 * validates everything again and the database authorizes again. Nothing here holds an id the server page did not render for it.
 */
import { useId, useRef, useState, type ReactNode } from "react";
import {
  addCostSimpleAction,
  addPackageAction,
  addPaymentSimpleAction,
  createSimpleOrderAction,
  removeCostSimpleAction,
  reversePaymentSimpleAction,
  updatePackageAction,
} from "@/lib/staff/simplify-actions";
import { ORDER_TYPES, PACKAGE_STATUSES, PAYMENT_TYPES, SIMPLE_PAYMENT_METHODS, VENDORS, packageStatusLabel } from "@/lib/staff/simplify";
import { formatWhen } from "@/lib/staff/format";
import type { OrderPackage } from "@/lib/staff/types";
import { Feedback, Field, Input, Select, Submit, errorOf, useStaffForm } from "./forms";
import { useIdempotencyKey } from "./use-idempotency-key";

// ---------------------------------------------------------------------------------------------------------------
// New order: customer (chosen on the page before), type, one-line description, packages, total price. One action.
// ---------------------------------------------------------------------------------------------------------------
export function SimpleOrderForm({ customerId, customerName, idempotencyKey }: { customerId: string; customerName: string; idempotencyKey: string }) {
  const [state, action, pending] = useStaffForm(createSimpleOrderAction);
  const key = useIdempotencyKey(`simple-order:${customerId}`, idempotencyKey, "", state);
  const created = state.status === "success";
  return (
    <form action={action} noValidate className="flex flex-col gap-4" data-testid="simple-order-form">
      <fieldset disabled={created} className="contents">
        <input type="hidden" name="customer_id" value={customerId} />
        <input type="hidden" name="idempotency_key" value={key} />
        <Feedback state={state} />
        <p className="text-sm text-text-secondary">
          Customer: <span className="font-semibold text-white">{customerName}</span>
        </p>
        <Field id="so-type" label="Order type" error={errorOf(state, "order_type")} required>
          <Select state={state} id="so-type" name="order_type" defaultValue="">
            <option value="" disabled>
              Choose…
            </option>
            {ORDER_TYPES.map((t) => (
              <option key={t.value} value={t.value}>
                {t.label}
              </option>
            ))}
          </Select>
        </Field>
        <Field id="so-desc" label="Description" hint="One line, for example: Ryzen 7 9800X3D + RTX 5070 Ti Gaming PC" error={errorOf(state, "description")} required>
          <Input state={state} id="so-desc" name="description" maxLength={200} autoComplete="off" />
        </Field>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field id="so-packages" label="Number of packages" error={errorOf(state, "packages")}>
            <Input state={state} id="so-packages" name="packages" inputMode="numeric" defaultValue="1" maxLength={2} />
          </Field>
          <Field id="so-total" label="Total selling price (QAR)" error={errorOf(state, "total")} required>
            <Input state={state} id="so-total" name="total" inputMode="decimal" placeholder="0.00" maxLength={16} autoComplete="off" />
          </Field>
        </div>
        <div>
          <Submit pending={pending} disabled={created} pendingLabel="Creating…">
            {created ? "Order created" : "Create order"}
          </Submit>
        </div>
      </fieldset>
    </form>
  );
}

// ---------------------------------------------------------------------------------------------------------------
// Packages: "Package 2 of 3", the latest update by default, the whole history only when asked for.
// ---------------------------------------------------------------------------------------------------------------
export function PackageTracker({ orderId, packages, canUpdate, locked }: { orderId: string; packages: OrderPackage[]; canUpdate: boolean; locked: boolean }) {
  const [selected, setSelected] = useState(0);
  const [showHistory, setShowHistory] = useState(false);
  const [editing, setEditing] = useState(false);
  const [addState, addAction, addPending] = useStaffForm(addPackageAction);
  const current = packages[Math.min(selected, packages.length - 1)];
  const latest = current?.events[0] ?? null;
  const pick = (i: number) => {
    setSelected(i);
    setShowHistory(false);
    setEditing(false);
  };
  return (
    <div className="flex flex-col gap-4" data-testid="package-tracker">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div role="tablist" aria-label="Packages" className="flex flex-wrap gap-2">
          {packages.map((p, i) => (
            <button
              key={p.id}
              type="button"
              role="tab"
              aria-selected={i === selected}
              onClick={() => pick(i)}
              className={`inline-flex min-h-[2.25rem] items-center rounded-full px-3.5 text-xs font-semibold ${i === selected ? "btn-red" : "btn-glass"}`}
              data-testid={`package-tab-${p.position}`}
            >
              Package {p.position} of {packages.length}
            </button>
          ))}
        </div>
        {canUpdate && !locked ? (
          <form action={addAction}>
            <input type="hidden" name="order_id" value={orderId} />
            <button type="submit" disabled={addPending} className="btn-glass inline-flex min-h-[2.25rem] items-center rounded-full px-3.5 text-xs font-semibold" data-testid="add-package">
              {addPending ? "Adding…" : "Add a package"}
            </button>
          </form>
        ) : null}
      </div>
      <Feedback state={addState} />
      {current ? (
        <div className="rounded-glass-sm border border-border bg-white/[0.025] p-4" data-testid="package-panel" data-package={current.position}>
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="min-w-0">
              <p className="text-sm font-semibold text-white" data-testid="package-status">
                {packageStatusLabel(current.status)}
              </p>
              <p className="mt-1 break-words text-xs text-text-secondary" data-testid="package-number">
                {current.tracking_number ? `Tracking number: ${current.tracking_number}` : "No tracking number yet"}
                {current.carrier ? ` · ${current.carrier}` : ""}
              </p>
            </div>
            {canUpdate && !locked ? (
              <button type="button" onClick={() => setEditing((v) => !v)} className="btn-glass inline-flex min-h-[2.25rem] items-center rounded-full px-3.5 text-xs font-semibold" aria-expanded={editing} data-testid="update-package">
                {editing ? "Close" : "Update this package"}
              </button>
            ) : null}
          </div>
          <p className="mt-3 text-sm text-text-secondary" data-testid="package-latest">
            {latest ? (
              <>
                <span className="text-text-muted">Latest update · {formatWhen(latest.created_at)}: </span>
                {latest.message ?? packageStatusLabel(latest.status)}
              </>
            ) : (
              "No update yet."
            )}
          </p>
          {current.events.length > 1 ? (
            <div className="mt-2">
              <button type="button" onClick={() => setShowHistory((v) => !v)} className="text-xs font-semibold text-accent hover:underline" aria-expanded={showHistory} data-testid="package-history-toggle">
                {showHistory ? "Hide tracking history" : "View Full Tracking History"}
              </button>
              {showHistory ? (
                <ol className="mt-3 flex flex-col gap-2" data-testid="package-history">
                  {current.events.map((e) => (
                    <li key={e.id} className="rounded-glass-sm border border-border p-2.5 text-sm">
                      <span className="font-semibold text-white">{packageStatusLabel(e.status)}</span>
                      <span className="text-xs text-text-muted"> · {formatWhen(e.created_at)}{e.by ? ` · ${e.by}` : ""}</span>
                      {e.message ? <p className="mt-1 text-text-secondary">{e.message}</p> : null}
                    </li>
                  ))}
                </ol>
              ) : null}
            </div>
          ) : null}
          {editing && canUpdate ? <PackageUpdateForm key={current.id} orderId={orderId} pack={current} onDone={() => setEditing(false)} /> : null}
        </div>
      ) : (
        <p className="text-sm text-text-muted">This order has no package yet.</p>
      )}
    </div>
  );
}

function PackageUpdateForm({ orderId, pack, onDone }: { orderId: string; pack: OrderPackage; onDone: () => void }) {
  const [state, action, pending] = useStaffForm(updatePackageAction);
  const done = useRef<unknown>(null);
  if (state.status === "success" && done.current !== state) {
    done.current = state;
    queueMicrotask(onDone);
  }
  return (
    <form action={action} noValidate className="mt-4 flex flex-col gap-3 border-t border-border pt-4" data-testid="package-update-form">
      <input type="hidden" name="order_id" value={orderId} />
      <input type="hidden" name="package_id" value={pack.id} />
      <Feedback state={state} />
      <div className="grid gap-3 sm:grid-cols-2">
        <Field id={`pk-number-${pack.id}`} label="Tracking number" error={errorOf(state, "tracking_number")}>
          <Input state={state} id={`pk-number-${pack.id}`} name="tracking_number" defaultValue={pack.tracking_number ?? ""} maxLength={80} autoComplete="off" />
        </Field>
        <Field id={`pk-carrier-${pack.id}`} label="Carrier or tracking link" error={errorOf(state, "carrier")}>
          <Input state={state} id={`pk-carrier-${pack.id}`} name="carrier" defaultValue={pack.carrier ?? ""} maxLength={200} autoComplete="off" />
        </Field>
        <Field id={`pk-status-${pack.id}`} label="Status" error={errorOf(state, "status")}>
          <Select state={state} id={`pk-status-${pack.id}`} name="status" defaultValue={pack.status}>
            {PACKAGE_STATUSES.map((s) => (
              <option key={s.value} value={s.value}>
                {s.label}
              </option>
            ))}
          </Select>
        </Field>
        <Field id={`pk-msg-${pack.id}`} label="Update (optional)" error={errorOf(state, "message")}>
          <Input state={state} id={`pk-msg-${pack.id}`} name="message" maxLength={500} autoComplete="off" />
        </Field>
      </div>
      <div>
        <Submit pending={pending} pendingLabel="Saving…">
          Save update
        </Submit>
      </div>
    </form>
  );
}

// ---------------------------------------------------------------------------------------------------------------
// Costs and payments: two buttons, never both open; both forms stay mounted so nothing typed is lost when switching.
// ---------------------------------------------------------------------------------------------------------------
export function MoneySections({ costs, payments }: { costs: ReactNode | null; payments: ReactNode | null }) {
  const [open, setOpen] = useState<"cost" | "payment" | null>(null);
  const toggle = (which: "cost" | "payment") => setOpen((current) => (current === which ? null : which));
  const button = (which: "cost" | "payment", label: string) => (
    <button
      type="button"
      onClick={() => toggle(which)}
      aria-expanded={open === which}
      aria-controls={`money-${which}`}
      className={`inline-flex min-h-[3rem] flex-1 items-center justify-center rounded-full px-6 text-sm font-semibold ${open === which ? "btn-red" : "btn-glass"}`}
      data-testid={`open-${which}`}
    >
      {label}
    </button>
  );
  return (
    <section aria-label="Costs and payments" className="flex flex-col gap-4" data-testid="money-sections">
      <div className="flex flex-col gap-3 sm:flex-row">
        {costs ? button("cost", "Add Cost") : null}
        {payments ? button("payment", "Add Payment") : null}
      </div>
      {costs ? (
        <div id="money-cost" hidden={open !== "cost"} data-testid="costs-panel">
          {costs}
        </div>
      ) : null}
      {payments ? (
        <div id="money-payment" hidden={open !== "payment"} data-testid="payments-panel">
          {payments}
        </div>
      ) : null}
    </section>
  );
}

export function SimpleCostForm({ orderId, entryId, entries }: { orderId: string; entryId: string; entries: number }) {
  const [state, action, pending] = useStaffForm(addCostSimpleAction);
  // The entry id is chosen once per entry: a double click or a retry saves nothing twice. It changes after a saved entry.
  const key = useIdempotencyKey(`simple-cost:${orderId}`, entryId, String(entries), state);
  return (
    <form action={action} noValidate className="flex flex-col gap-3" data-testid="simple-cost-form">
      <input type="hidden" name="order_id" value={orderId} />
      <input type="hidden" name="idempotency_key" value={key} />
      <Feedback state={state} />
      <div className="grid gap-3 sm:grid-cols-[12rem_1fr_10rem_auto] sm:items-end">
        <Field id="sc-vendor" label="Vendor" error={errorOf(state, "vendor")}>
          <Select state={state} id="sc-vendor" name="vendor" defaultValue="">
            <option value="" disabled>
              Choose…
            </option>
            {VENDORS.map((v) => (
              <option key={v} value={v}>
                {v}
              </option>
            ))}
          </Select>
        </Field>
        <Field id="sc-desc" label="Description" error={errorOf(state, "description")}>
          <Input state={state} id="sc-desc" name="description" maxLength={200} autoComplete="off" />
        </Field>
        <Field id="sc-amount" label="Amount (QAR)" error={errorOf(state, "amount")}>
          <Input state={state} id="sc-amount" name="amount" inputMode="decimal" placeholder="0.00" maxLength={16} autoComplete="off" />
        </Field>
        <Submit pending={pending} pendingLabel="Saving…">
          Add cost
        </Submit>
      </div>
    </form>
  );
}

export function SimplePaymentForm({ orderId, idempotencyKey, expectedPaidMinor }: { orderId: string; idempotencyKey: string; expectedPaidMinor: number }) {
  const [state, action, pending] = useStaffForm(addPaymentSimpleAction);
  // Bound to the amount already paid, like the earlier form: when the balance moves it is a new decision with a new key.
  const key = useIdempotencyKey(`simple-payment:${orderId}`, idempotencyKey, String(expectedPaidMinor), state);
  const [type, setType] = useState("deposit");
  return (
    <form action={action} noValidate className="flex flex-col gap-3" data-testid="simple-payment-form">
      <input type="hidden" name="order_id" value={orderId} />
      <input type="hidden" name="idempotency_key" value={key} />
      <input type="hidden" name="expected_paid_minor" value={String(expectedPaidMinor)} />
      <Feedback state={state} />
      <div className="grid gap-3 sm:grid-cols-[1fr_1fr_10rem_auto] sm:items-end">
        <Field id="sp-type" label="Payment type" error={errorOf(state, "payment_type")}>
          <Select state={state} id="sp-type" name="payment_type" value={type} onChange={(e) => setType(e.target.value)}>
            {PAYMENT_TYPES.map((t) => (
              <option key={t.value} value={t.value}>
                {t.label}
              </option>
            ))}
          </Select>
        </Field>
        <Field id="sp-method" label="Payment method" error={errorOf(state, "method")}>
          <Select state={state} id="sp-method" name="method" defaultValue="">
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
        <Field id="sp-amount" label="Amount (QAR)" error={errorOf(state, "amount")}>
          <Input state={state} id="sp-amount" name="amount" inputMode="decimal" placeholder="0.00" maxLength={16} autoComplete="off" />
        </Field>
        <Submit pending={pending} pendingLabel="Saving…">
          Add payment
        </Submit>
      </div>
      {type === "paylater" ? (
        <p className="text-xs text-text-muted" data-testid="paylater-note">
          A PayLater approval is recorded but not counted as received. When the money arrives, record a Finalized Payment.
        </p>
      ) : null}
    </form>
  );
}

// ---------------------------------------------------------------------------------------------------------------
// The compact confirmation: identify the record, say the consequence, Cancel or Delete. No sentence to type.
// ---------------------------------------------------------------------------------------------------------------
export function ConfirmRemove({
  label, title, consequence, confirmLabel, fields, action,
}: {
  label: string;
  title: string;
  consequence: string;
  confirmLabel: string;
  fields: Record<string, string>;
  action: "cost" | "payment";
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const [state, formAction, pending] = useStaffForm(action === "cost" ? removeCostSimpleAction : reversePaymentSimpleAction);
  return (
    <>
      <button type="button" onClick={() => ref.current?.showModal()} className="text-xs font-semibold text-text-secondary hover:text-error" aria-label={`${label}: ${title}`} data-testid={`${action}-remove`}>
        {label}
      </button>
      <dialog ref={ref} aria-labelledby={titleId} className="glass w-[min(92vw,26rem)] rounded-glass p-5 text-white backdrop:bg-black/60" data-testid="confirm-dialog">
        <form action={formAction} className="flex flex-col gap-4">
          {Object.entries(fields).map(([k, v]) => (
            <input key={k} type="hidden" name={k} value={v} />
          ))}
          <h3 id={titleId} className="font-display text-base font-semibold">
            {title}
          </h3>
          <p className="text-sm text-text-secondary">{consequence}</p>
          <Feedback state={state} />
          <div className="flex justify-end gap-3">
            <button type="button" onClick={() => ref.current?.close()} className="btn-glass inline-flex min-h-[2.5rem] items-center rounded-full px-5 text-sm font-semibold" data-testid="confirm-cancel">
              Cancel
            </button>
            <Submit pending={pending} tone="danger" pendingLabel="Working…">
              {confirmLabel}
            </Submit>
          </div>
        </form>
      </dialog>
    </>
  );
}

