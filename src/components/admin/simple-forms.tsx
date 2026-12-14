"use client";

/**
 * The compact forms of the simplified workflow (PLAT-0013): a new order, a package's tracking, a direct cost, a payment, and the compact
 * confirmation dialog for removing a cost or reversing a payment. Each form posts to a server action (simplify-actions.ts); the server
 * validates everything again and the database authorizes again. Nothing here holds an id the server page did not render for it.
 */
import { useId, useMemo, useRef, useState, type ReactNode } from "react";
import {
  addCostSimpleAction,
  addPackageAction,
  correctPackageAction,
  addPaymentSimpleAction,
  checkOrderNumberAction,
  createSimpleOrderAction,
  removeCashbackSimpleAction,
  removeCostSimpleAction,
  reversePaymentSimpleAction,
  setTestOrderAction,
  updatePackageAction,
} from "@/lib/staff/simplify-actions";
import { ENTRY_TYPES, ORDER_TYPES, PACKAGE_STATUSES, PAYMENT_TYPES, SIMPLE_PAYMENT_METHODS, VENDORS } from "@/lib/staff/simplify";
import { parseQarToMinor } from "@/lib/platform/money";
import { derivePricingView, EMPTY_PRICING_FORM, type PricingContextView, type PricingFormState } from "@/lib/staff/pricing-form";
import { Feedback, Field, Input, PricingRewardsSection, Select, Submit, errorOf, useStaffForm } from "./forms";
import { useIdempotencyKey } from "./use-idempotency-key";

// ---------------------------------------------------------------------------------------------------------------
// New order: customer (chosen on the page before), type, one-line description, packages, total price. One action.
// ---------------------------------------------------------------------------------------------------------------
export function SimpleOrderForm({ customerId, customerName, idempotencyKey, pricing, suggestedOrderNumber = "" }: { customerId: string; customerName: string; idempotencyKey: string; pricing: PricingContextView; suggestedOrderNumber?: string }) {
  const [state, action, pending] = useStaffForm(createSimpleOrderAction);
  // The order number: shown before anything is created (opening, refreshing or leaving this page uses no number), editable, resettable to the automatic number, and checked as it is typed.
  const [orderNumber, setOrderNumber] = useState(suggestedOrderNumber);
  const [numberProblem, setNumberProblem] = useState<string | null>(null);
  const checkNumber = async (value: string) => {
    const trimmed = value.trim();
    if (trimmed === "" || trimmed === suggestedOrderNumber) return setNumberProblem(null);
    const result = await checkOrderNumberAction(trimmed);
    setNumberProblem(result.ok ? null : result.problem);
  };
  const key = useIdempotencyKey(`simple-order:${customerId}`, idempotencyKey, "", state);
  const created = state.status === "success";
  // The gross price is typed here; the Pricing & Rewards section works the discount, the points, the payable amount and the deposit out from it as it is typed.
  // The deposit is always on this gross price. The database works everything out again and refuses the order if it disagrees with what is shown.
  const [gross, setGross] = useState("");
  const grossMinor = useMemo(() => (gross.trim() === "" ? null : parseQarToMinor(gross.trim())), [gross]);
  const [pricingForm, setPricingForm] = useState<PricingFormState>(EMPTY_PRICING_FORM);
  const pricingView = useMemo(() => derivePricingView(pricingForm, grossMinor, pricing), [pricingForm, grossMinor, pricing]);
  const patchPricing = (patch: Partial<PricingFormState>) => setPricingForm((current) => ({ ...current, ...patch }));
  return (
    <form action={action} noValidate className="flex flex-col gap-4" data-testid="simple-order-form">
      <fieldset disabled={created} className="contents">
        <input type="hidden" name="customer_id" value={customerId} />
        <input type="hidden" name="idempotency_key" value={key} />
        <input type="hidden" name="suggested_order_number" value={suggestedOrderNumber} />
        <Feedback state={state} />
        <div className="rounded-glass-sm border border-border-strong bg-white/[0.04] p-4" data-testid="order-number-block">
          <Field id="so-number" label="Order number" hint="The next free number is filled in. Change it if this order already has a number, for example from a receipt. Nothing is used up until you save." error={numberProblem ?? errorOf(state, "order_number")}>
            <div className="flex flex-wrap items-center gap-2">
              <Input
                state={state}
                id="so-number"
                name="order_number"
                inputMode="numeric"
                autoComplete="off"
                maxLength={20}
                className="font-display text-xl font-semibold tracking-wide"
                value={orderNumber}
                onChange={(e) => {
                  setOrderNumber(e.target.value);
                  setNumberProblem(null);
                }}
                onBlur={(e) => void checkNumber(e.target.value)}
                data-testid="order-number"
              />
              <button
                type="button"
                className="btn-glass inline-flex min-h-[2.5rem] items-center rounded-full px-4 text-sm font-semibold"
                onClick={() => {
                  setOrderNumber(suggestedOrderNumber);
                  setNumberProblem(null);
                }}
                disabled={orderNumber === suggestedOrderNumber}
                data-testid="order-number-reset"
              >
                Reset to automatic number
              </button>
            </div>
          </Field>
        </div>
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
          <Field id="so-total" label="Gross selling price (QAR)" hint="Before any discount or points. The deposit is worked out from this price." error={errorOf(state, "total")} required>
            <Input state={state} id="so-total" name="total" inputMode="decimal" placeholder="0.00" maxLength={16} autoComplete="off" value={gross} onChange={(e) => setGross(e.target.value)} />
          </Field>
        </div>
        <PricingRewardsSection state={state} gross={grossMinor} context={pricing} form={pricingForm} setForm={patchPricing} view={pricingView} />
        <div className="flex flex-wrap items-center gap-3">
          <Submit pending={pending} disabled={created || !pricingView.canSubmit} pendingLabel="Creating…">
            {created ? "Order created" : "Create order"}
          </Submit>
          {!created && pricingView.submitHint ? (
            <p className="min-w-0 text-sm text-text-muted" data-testid="submit-hint">
              {pricingView.submitHint}
            </p>
          ) : null}
        </div>
      </fieldset>
    </form>
  );
}

// ---------------------------------------------------------------------------------------------------------------
// Tracking updates (inside the Live Tracking stage): ONE compact form for the whole order. Choose the package, enter what the supplier or carrier reported, add it.
// It never changes the order's status: the order stays in Live Tracking while its packages receive as many updates as they need.
// ---------------------------------------------------------------------------------------------------------------
export interface PackageChoice {
  id: string;
  position: number;
  /** Is the tracking number / carrier shared with the customer now? (A new package starts private.) */
  share: boolean;
  trackingNumber: string | null;
  carrier: string | null;
  status: string;
}

export function PackageUpdateCompactForm({ orderId, packages, mode, canAddPackage }: { orderId: string; packages: PackageChoice[]; mode: "live" | "correction"; canAddPackage: boolean }) {
  const correction = mode === "correction";
  const [state, action, pending] = useStaffForm(correction ? correctPackageAction : updatePackageAction);
  const [addState, addAction, addPending] = useStaffForm(addPackageAction);
  const [selected, setSelected] = useState(packages[0]?.id ?? "");
  // after a saved update the description, the place and the reason are cleared (a new form), while the package stays chosen
  const [saved, setSaved] = useState(0);
  const seen = useRef<unknown>(null);
  if (state.status === "success" && seen.current !== state) {
    seen.current = state;
    queueMicrotask(() => setSaved((n) => n + 1));
  }
  const current = packages.find((p) => p.id === selected) ?? packages[0];
  if (!current) return <p className="text-sm text-text-muted">This order has no package yet.</p>;
  return (
    <div className="flex flex-col gap-3" data-testid={correction ? "package-correction-form-wrap" : "package-update-form-wrap"}>
      <form action={action} noValidate className="flex flex-col gap-3" data-testid={correction ? "package-correction-form" : "package-update-form"} key={`${current.id}-${saved}`}>
        <input type="hidden" name="order_id" value={orderId} />
        <Feedback state={state} />
        <div className="grid gap-3 sm:grid-cols-2">
          <Field id="pu-package" label="Package" error={errorOf(state, "package_id")}>
            <Select state={state} id="pu-package" name="package_id" value={current.id} onChange={(e) => setSelected(e.target.value)}>
              {packages.map((p) => (
                <option key={p.id} value={p.id}>
                  Package {p.position} of {packages.length}
                </option>
              ))}
            </Select>
          </Field>
          <Field id="pu-status" label="Package status" hint="Keeps the current status unless you change it." error={errorOf(state, "status")}>
            <Select state={state} id="pu-status" name="status" defaultValue={current.status}>
              {PACKAGE_STATUSES.map((st) => (
                <option key={st.value} value={st.value}>
                  {st.label}
                </option>
              ))}
            </Select>
          </Field>
          <Field id="pu-number" label="Tracking number" error={errorOf(state, "tracking_number")}>
            <Input state={state} id="pu-number" name="tracking_number" defaultValue={current.trackingNumber ?? ""} maxLength={80} autoComplete="off" />
          </Field>
          <Field id="pu-carrier" label="Carrier or tracking link" error={errorOf(state, "carrier")}>
            <Input state={state} id="pu-carrier" name="carrier" defaultValue={current.carrier ?? ""} maxLength={200} autoComplete="off" />
          </Field>
          <Field id="pu-location" label="Location" error={errorOf(state, "location")}>
            <Input state={state} id="pu-location" name="location" maxLength={120} autoComplete="off" placeholder="For example Miami, USA" />
          </Field>
          <Field id="pu-message" label="Tracking update" error={errorOf(state, "message")}>
            <Input state={state} id="pu-message" name="message" maxLength={500} autoComplete="off" placeholder="What the carrier reported" />
          </Field>
        </div>
        {correction ? null : (
          <label className="flex items-center gap-2 text-sm text-text-secondary" htmlFor="pu-share">
            <input type="hidden" name="share_present" value="1" />
            <input id="pu-share" type="checkbox" name="share_tracking" value="yes" defaultChecked={current.share} className="h-4 w-4 shrink-0 accent-primary" data-testid="share-tracking" />
            <span>Share tracking details with customer</span>
          </label>
        )}
        {correction ? (
          <Field id="pu-reason" label="Reason for the correction" hint="Kept in the audit trail; the customer sees only that it is a correction." error={errorOf(state, "reason")}>
            <Input state={state} id="pu-reason" name="reason" maxLength={500} autoComplete="off" />
          </Field>
        ) : null}
        <div className="flex flex-wrap items-center gap-3">
          <Submit pending={pending} pendingLabel="Saving…">
            {correction ? "Add correction" : "Add tracking update"}
          </Submit>
          {canAddPackage ? (
            <button type="submit" formAction={addAction} formNoValidate disabled={addPending} className="btn-glass inline-flex min-h-[2.5rem] items-center rounded-full px-4 text-sm font-semibold" data-testid="add-package">
              {addPending ? "Adding…" : "Add a package"}
            </button>
          ) : null}
        </div>
      </form>
      <Feedback state={addState} />
    </div>
  );
}

// ---------------------------------------------------------------------------------------------------------------
// DEV test database only: the owner designates THIS order as a test order. Only an order designated here can be deleted with its financial history.
// The page renders this only where the database says the designation is available (its DEV marker is on, the person is the owner, the order is not an imported historical record).
// ---------------------------------------------------------------------------------------------------------------
export function TestOrderToggle({ orderId, marked }: { orderId: string; marked: boolean }) {
  const [state, action, pending] = useStaffForm(setTestOrderAction);
  return (
    <form action={action} noValidate className="glass glass-flat flex flex-wrap items-center gap-x-4 gap-y-2 px-4 py-3" data-testid="test-order-toggle" data-marked={marked ? "true" : "false"}>
      <input type="hidden" name="order_id" value={orderId} />
      <input type="hidden" name="is_test" value={marked ? "no" : "yes"} />
      <p className="min-w-0 flex-1 text-xs text-text-secondary">
        {marked ? "Test order: it can be deleted with its financial history from the Orders page." : "DEV test database. This order is not marked as a test order, so its financial history is protected."}
      </p>
      <Submit pending={pending} tone="glass" pendingLabel="Saving…">
        {marked ? "Remove test mark" : "Mark as test order"}
      </Submit>
      <div className="basis-full empty:hidden">
        <Feedback state={state} />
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
  // The two kinds of entry share the same fields, so what is typed survives a switch between them.
  const [type, setType] = useState<"purchase" | "cashback">("purchase");
  const cashback = type === "cashback";
  return (
    <form action={action} noValidate className="flex flex-col gap-3" data-testid="simple-cost-form" data-entry-type={type}>
      <input type="hidden" name="order_id" value={orderId} />
      <input type="hidden" name="idempotency_key" value={key} />
      <Feedback state={state} />
      <fieldset className="flex flex-col gap-2">
        <legend className="mb-1 text-xs font-semibold uppercase tracking-[0.16em] text-text-muted">Entry type</legend>
        <div role="radiogroup" aria-label="Entry type" className="inline-flex flex-wrap gap-2">
          {ENTRY_TYPES.map((t) => (
            <label key={t.value} className={`inline-flex min-h-[2.25rem] cursor-pointer items-center rounded-full px-4 text-xs font-semibold ${type === t.value ? "btn-red" : "btn-glass"}`}>
              <input type="radio" name="entry_type" value={t.value} checked={type === t.value} onChange={() => setType(t.value)} className="sr-only" data-testid={`entry-type-${t.value}`} />
              {t.label}
            </label>
          ))}
        </div>
        {cashback ? (
          <p className="text-xs text-text-muted" data-testid="cashback-note">
            Only cashback you have actually received. It is recorded as a separate credit and lowers the direct costs; it never changes what the customer pays or owes.
          </p>
        ) : null}
      </fieldset>
      <div className="grid gap-3 sm:grid-cols-[12rem_1fr_10rem_auto] sm:items-end">
        <Field id="sc-vendor" label={cashback ? "Cashback vendor" : "Vendor"} error={errorOf(state, "vendor")}>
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
        <Field id="sc-amount" label={cashback ? "Cashback received (QAR)" : "Amount (QAR)"} error={errorOf(state, "amount")}>
          <Input state={state} id="sc-amount" name="amount" inputMode="decimal" placeholder="0.00" maxLength={16} autoComplete="off" />
        </Field>
        <Submit pending={pending} pendingLabel="Saving…">
          {cashback ? "Add cashback" : "Add cost"}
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
  action: "cost" | "payment" | "cashback";
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const [state, formAction, pending] = useStaffForm(action === "cost" ? removeCostSimpleAction : action === "cashback" ? removeCashbackSimpleAction : reversePaymentSimpleAction);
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

