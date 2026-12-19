"use client";

/**
 * The compact forms of the simplified workflow (PLAT-0013): a new order, a package's tracking, a direct cost, a payment, and the compact
 * confirmation dialog for removing a cost or reversing a payment. Each form posts to a server action (simplify-actions.ts); the server
 * validates everything again and the database authorizes again. Nothing here holds an id the server page did not render for it.
 */
import { useEffect, useId, useMemo, useRef, useState, useTransition, type ReactNode } from "react";
import {
  addCostSimpleAction,
  addPackageAction,
  correctPackageAction,
  addPaymentSimpleAction,
  checkOrderNumberAction,
  createSimpleOrderAction,
  deletePackageAction,
  refreshOrderViewAction,
  removeCashbackSimpleAction,
  removePaidNowAction,
  removeCostSimpleAction,
  reversePaymentSimpleAction,
  setPackageContentsAction,
  setTestOrderAction,
  updatePackageAction,
} from "@/lib/staff/simplify-actions";
import { ENTRY_TYPES, ORDER_TYPES, PACKAGE_STATUSES, PAYMENT_TYPES, SIMPLE_PAYMENT_METHODS, VENDORS } from "@/lib/staff/simplify";
import { parseQarToMinor } from "@/lib/platform/money";
import { derivePricingView, EMPTY_PRICING_FORM, type PricingContextView, type PricingFormState } from "@/lib/staff/pricing-form";
import { Feedback, Field, Input, PricingRewardsSection, Select, Submit, errorOf, useStaffForm } from "./forms";
import { echoValues, type StaffFormState } from "@/lib/staff/form-state";
import { useIdempotencyKey } from "./use-idempotency-key";
import { usePackageSelection } from "@/components/workflow/package-selection";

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
          <Field id="so-total" label="Gross selling price (QAR)" hint="Before any discount or points. This price sets the deposit rate; the deposit is calculated on the total after discount." error={errorOf(state, "total")} required>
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
  /** The owner's own note of what is in the package (admin only). */
  contents?: string | null;
}

/**
 * The small "+" button right after the package tabs. It uses the existing Add a package action; the new package is opened as soon as the page shows it. There is exactly one add button:
 * the earlier "Add a package" button at the bottom of the form is gone.
 */
export function AddPackageButton({ orderId }: { orderId: string }) {
  const [state, action, pending] = useStaffForm(addPackageAction);
  const selection = usePackageSelection();
  const handled = useRef<unknown>(null);
  useEffect(() => {
    if (state.status === "success" && state.packageId && handled.current !== state) {
      handled.current = state;
      selection?.select(state.packageId);
    }
  }, [state, selection]);
  return (
    <form action={action} noValidate className="contents" data-testid="add-package-form">
      <input type="hidden" name="order_id" value={orderId} />
      <button
        type="submit"
        disabled={pending}
        aria-label="Add package"
        title="Add package"
        aria-busy={pending}
        className="btn-glass inline-flex h-9 w-9 items-center justify-center rounded-full text-lg font-semibold leading-none disabled:cursor-not-allowed disabled:opacity-60"
        data-testid="add-package"
      >
        <span aria-hidden="true">{pending ? "…" : "+"}</span>
      </button>
      {state.status !== "idle" ? (
        <span role={state.status === "error" ? "alert" : "status"} className={`text-xs ${state.status === "error" ? "text-error" : "text-text-secondary"}`} data-testid="add-package-notice">
          {state.message}
        </span>
      ) : null}
    </form>
  );
}

/** "Delete package" under the selected package: one simple confirmation that names the package. The database keeps the package's history and refuses to delete the last package. */
export function DeletePackageButton({ orderId, packageId, position, total, contents }: { orderId: string; packageId: string; position: number; total: number; contents: string | null }) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const [state, action, pending] = useStaffForm(deletePackageAction);
  const selection = usePackageSelection();
  const handled = useRef<unknown>(null);
  useEffect(() => {
    if (state.status === "success" && handled.current !== state) {
      handled.current = state;
      if (state.packageId) selection?.select(state.packageId);
      ref.current?.close();
    }
  }, [state, selection]);
  const only = total <= 1;
  return (
    <div className="flex flex-wrap items-center gap-2" data-testid="delete-package-wrap">
      <button
        type="button"
        onClick={() => ref.current?.showModal()}
        disabled={only}
        title={only ? "An order keeps at least one package" : undefined}
        className="text-xs font-semibold text-text-secondary hover:text-error disabled:cursor-not-allowed disabled:opacity-50"
        data-testid="delete-package"
      >
        Delete package
      </button>
      <dialog ref={ref} aria-labelledby={titleId} className="glass w-[min(92vw,26rem)] rounded-glass p-5 text-white backdrop:bg-black/60" data-testid="delete-package-dialog">
        <form action={action} className="flex flex-col gap-4">
          <input type="hidden" name="order_id" value={orderId} />
          <input type="hidden" name="package_id" value={packageId} />
          <h3 id={titleId} className="font-display text-base font-semibold">
            Delete Package {position} of {total}{contents ? ` (${contents})` : ""}?
          </h3>
          <p className="text-sm text-text-secondary">
            It leaves the active tracking and the package count. Its tracking details and history are kept in the order&apos;s records. The other packages are not changed.
          </p>
          <Feedback state={state} />
          <div className="flex justify-end gap-3">
            <button type="button" onClick={() => ref.current?.close()} className="btn-glass inline-flex min-h-[2.5rem] items-center rounded-full px-5 text-sm font-semibold" data-testid="delete-package-cancel">
              Cancel
            </button>
            <Submit pending={pending} tone="danger" pendingLabel="Deleting…">
              Delete package
            </Submit>
          </div>
        </form>
      </dialog>
    </div>
  );
}

export function PackageUpdateCompactForm({ orderId, packages, mode }: { orderId: string; packages: PackageChoice[]; mode: "live" | "correction" }) {
  const correction = mode === "correction";
  const [state, action, pending] = useStaffForm(correction ? correctPackageAction : updatePackageAction);
  const [labelState, labelAction, labelPending] = useStaffForm(setPackageContentsAction);
  // The tabs, the "+" button and this form follow one choice (on the staff page); a form shown elsewhere keeps its own.
  const shared = usePackageSelection();
  const [localSelected, setLocalSelected] = useState(packages[0]?.id ?? "");
  const selected = shared?.selectedId ?? localSelected;
  const choose = (id: string) => {
    setLocalSelected(id);
    shared?.select(id);
  };
  // after a saved update the description, the place and the reason are cleared (a new form), while the package stays chosen
  const [saved, setSaved] = useState(0);
  const seen = useRef<unknown>(null);
  if (state.status === "success" && seen.current !== state) {
    seen.current = state;
    queueMicrotask(() => setSaved((n) => n + 1));
  }
  const current = packages.find((p) => p.id === selected) ?? packages[0];
  // The label is typed in a controlled field, so saving it (which resets an uncontrolled form) never wipes it, and switching package loads that package's own label.
  const [draft, setDraft] = useState<{ id: string; text: string }>({ id: current?.id ?? "", text: current?.contents ?? "" });
  const contentsText = draft.id === current?.id ? draft.text : (current?.contents ?? "");
  if (!current) return <p className="text-sm text-text-muted">This order has no package yet.</p>;
  return (
    <div className="flex flex-col gap-3" data-testid={correction ? "package-correction-form-wrap" : "package-update-form-wrap"}>
      <form action={action} noValidate className="flex flex-col gap-3" data-testid={correction ? "package-correction-form" : "package-update-form"} key={`${current.id}-${saved}`}>
        <input type="hidden" name="order_id" value={orderId} />
        <Feedback state={state} />
        <Feedback state={labelState} />
        {/* First row: the wider contents label on the left, the two smaller dropdowns on its right. They stack on a narrow screen. */}
        <div className={`grid gap-3 ${correction ? "sm:grid-cols-2" : "sm:grid-cols-[minmax(0,2fr)_minmax(0,1fr)_minmax(0,1fr)]"}`}>
          {correction ? null : (
          <Field id="pu-contents" label="Package contents" hint="Your own note, for example CPU or CPU, RAM and SSD. Only staff see it." error={errorOf(labelState, "contents") ?? errorOf(state, "contents")}>
            <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
              <Input state={state} id="pu-contents" name="contents" value={contentsText} onChange={(e) => setDraft({ id: current.id, text: e.target.value })} maxLength={200} autoComplete="off" placeholder="What is in this package" />
              <button
                  type="submit"
                  formAction={labelAction}
                  formNoValidate
                  disabled={labelPending}
                  className="btn-glass inline-flex min-h-[2.5rem] shrink-0 items-center justify-center rounded-full px-4 text-xs font-semibold disabled:opacity-60"
                  data-testid="save-package-label"
                >
                  {labelPending ? "Saving…" : "Save label"}
                </button>
            </div>
          </Field>
          )}
          <Field id="pu-package" label="Package" error={errorOf(state, "package_id")}>
            <Select state={state} id="pu-package" name="package_id" value={current.id} onChange={(e) => choose(e.target.value)}>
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
        </div>
        <div className="grid gap-3 sm:grid-cols-2">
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
        </div>
      </form>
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

/**
 * The two views of the costs area: "Costs & cashback" (the default: the purchase-cost and cashback tables) and "Amount paid now" (only the owner's private entries). Both views are drawn by the
 * server and only one is shown; the two summary bars live OUTSIDE this switch, so every total stays readable in either view.
 */
export function CostsViewToggle({ costsView, paidNowView }: { costsView: ReactNode; paidNowView: ReactNode }) {
  const [view, setView] = useState<"costs" | "paid">("costs");
  const options = [
    { value: "costs", label: "Costs & cashback" },
    { value: "paid", label: "Amount paid now" },
  ] as const;
  return (
    <div className="flex flex-col gap-4" data-testid="costs-view-toggle" data-view={view}>
      <div role="group" aria-label="Show" className="inline-flex flex-wrap gap-2">
        {options.map((o) => (
          <button
            key={o.value}
            type="button"
            aria-pressed={view === o.value}
            onClick={() => setView(o.value)}
            className={`inline-flex min-h-[2.25rem] items-center rounded-full px-4 text-xs font-semibold ${view === o.value ? "btn-red" : "btn-glass"}`}
            data-testid={`costs-view-button-${o.value}`}
          >
            {o.label}
          </button>
        ))}
      </div>
      <div hidden={view !== "costs"} data-testid="costs-view-costs">{costsView}</div>
      <div hidden={view !== "paid"} data-testid="costs-view-paid">{paidNowView}</div>
    </div>
  );
}

/**
 * Asks the database (read only) whether the entry with the id this form chose was saved, after the answer to a save was lost. It never repeats the save: a later press of Save reuses the
 * same entry id, so the database's own repeat check cannot save it twice (PLAT-0026).
 */
async function reconcileEntry(formData: FormData): Promise<StaffFormState> {
  const orderId = String(formData.get("order_id") ?? "");
  const entryId = String(formData.get("idempotency_key") ?? "");
  const type = String(formData.get("entry_type") ?? "purchase");
  try {
    const response = await fetch("/admin/entry-status", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ orderId, entryId, type }), cache: "no-store", credentials: "same-origin" });
    const answer = (await response.json()) as { state?: unknown };
    if (answer.state === "saved") return { status: "success", message: "The entry was saved." };
    if (answer.state === "absent") {
      return { status: "error", values: echoValues(formData), message: "The change did not reach the database, so nothing was saved. What you typed is still here: press Save again (the same entry id is used, so it cannot be saved twice)." };
    }
  } catch {
    // fall through: the check itself failed
  }
  return { status: "error", unknown: true, values: echoValues(formData), message: "The answer was lost and the entry could not be checked. Reload the page to see whether it was saved before pressing Save again." };
}

/** The save itself (the server action), with a lost answer reconciled against the saved entry instead of left hanging. */
async function addOrReconcile(previous: StaffFormState, formData: FormData): Promise<StaffFormState> {
  try {
    return await addCostSimpleAction(previous, formData);
  } catch {
    return reconcileEntry(formData);
  }
}

export function SimpleCostForm({ orderId, entryId, entries, allowPaidNow = false }: { orderId: string; entryId: string; entries: number; allowPaidNow?: boolean }) {
  const [state, action, pending] = useStaffForm(addOrReconcile);
  // The save answers at once; the rows and totals are then refreshed in a step of their own, so the button never waits for the page to be drawn again. The entry type, the table view and
  // everything else on the page stay as they are (a refresh keeps the page's own state).
  const [refreshing, startRefresh] = useTransition();
  const refreshed = useRef<unknown>(null);
  useEffect(() => {
    // Only once the save has fully settled (not pending): React joins overlapping transitions, so a refresh started earlier would keep the button busy until the page was drawn.
    if (state.status === "success" && !pending && refreshed.current !== state) {
      refreshed.current = state;
      startRefresh(async () => {
        await refreshOrderViewAction(orderId);
      });
    }
  }, [state, pending, orderId]);
  // Safety net: if the page has not been drawn again a few seconds after a saved entry (the router can leave a refresh unfinished after a connection was lost and retried), the page is loaded
  // afresh, so the rows and totals are never left out of date. Nothing is lost: the entry is already saved and the form is empty.
  useEffect(() => {
    if (!refreshing) return;
    const timer = setTimeout(() => window.location.reload(), 6000);
    return () => clearTimeout(timer);
  }, [refreshing]);
  // The entry id is chosen once per entry: a double click or a retry saves nothing twice. It changes after a saved entry.
  const key = useIdempotencyKey(`simple-cost:${orderId}`, entryId, String(entries), state);
  // The two kinds of entry share the same fields, so what is typed survives a switch between them.
  const [type, setType] = useState<(typeof ENTRY_TYPES)[number]["value"]>("purchase");
  const cashback = type === "cashback";
  const paidNow = type === "paid_now";
  // "Amount paid now" is offered only to the person who can see it (the page loads it only for them, and the database checks again).
  const types = ENTRY_TYPES.filter((t) => allowPaidNow || t.value !== "paid_now");
  return (
    <form action={action} noValidate className="flex flex-col gap-3" data-testid="simple-cost-form" data-entry-type={type}>
      <input type="hidden" name="order_id" value={orderId} />
      <input type="hidden" name="idempotency_key" value={key} />
      {/* The entry type that is sent is this hidden field, not the radio buttons: React resets a form after every save, which would put a radio back to its first value while the screen
          still showed the chosen one, and the next entry would then be saved as the wrong type. */}
      <input type="hidden" name="entry_type" value={type} />
      <Feedback state={state} />
      {refreshing ? (
        <p role="status" className="text-xs text-text-muted" data-testid="costs-refreshing">
          Updating the rows and totals…
        </p>
      ) : null}
      <fieldset className="flex flex-col gap-2">
        <legend className="mb-1 text-xs font-semibold uppercase tracking-[0.16em] text-text-muted">Entry type</legend>
        <div role="radiogroup" aria-label="Entry type" className="inline-flex flex-wrap gap-2">
          {types.map((t) => (
            <label key={t.value} className={`inline-flex min-h-[2.25rem] cursor-pointer items-center rounded-full px-4 text-xs font-semibold ${type === t.value ? "btn-red" : "btn-glass"}`}>
              <input type="radio" value={t.value} checked={type === t.value} onChange={() => setType(t.value)} className="sr-only" data-testid={`entry-type-${t.value}`} />
              {t.label}
            </label>
          ))}
        </div>
        {paidNow ? (
          <p className="text-xs text-text-muted" data-testid="paid-now-note">
            A private note for you. It is not a cost, a cashback or a customer payment, and it changes no total, balance or report. The date is recorded automatically.
          </p>
        ) : null}
        {cashback ? (
          <p className="text-xs text-text-muted" data-testid="cashback-note">
            Only cashback you have actually received. It is recorded as a separate credit and lowers the direct costs; it never changes what the customer pays or owes.
          </p>
        ) : null}
      </fieldset>
      {paidNow ? (
        <div className="grid gap-3 sm:grid-cols-[1fr_10rem_auto] sm:items-end" data-testid="paid-now-fields">
          <Field id="sc-desc" label="Description" error={errorOf(state, "description")}>
            <Input state={state} id="sc-desc" name="description" maxLength={200} autoComplete="off" />
          </Field>
          <Field id="sc-amount" label="Amount (QAR)" error={errorOf(state, "amount")}>
            <Input state={state} id="sc-amount" name="amount" inputMode="decimal" placeholder="0.00" maxLength={16} autoComplete="off" />
          </Field>
          <Submit pending={pending} pendingLabel="Saving…">
            Save amount
          </Submit>
        </div>
      ) : (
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
      )}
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
  action: "cost" | "payment" | "cashback" | "paid_now";
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const [state, formAction, pending] = useStaffForm(action === "cost" ? removeCostSimpleAction : action === "cashback" ? removeCashbackSimpleAction : action === "paid_now" ? removePaidNowAction : reversePaymentSimpleAction);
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

