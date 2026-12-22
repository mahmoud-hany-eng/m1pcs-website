"use client";

/**
 * The Expenses page's compact forms (PLAT-0020): "Add expense", correcting one, and removing one. Each opens in a small dialog; the page behind it is the table. A new expense's entry id is made when
 * the dialog opens, so sending the same form twice saves it once. Nothing else is on the form: no receipt, no approval, no recurrence.
 */
import { useEffect, useRef, useState, useTransition } from "react";
import { addExpenseAction, addRecurringExpenseAction, deleteExpenseAction, refreshExpensesViewAction, stopRecurringExpenseAction, updateExpenseAction } from "@/lib/staff/expense-actions";
import type { StaffFormState } from "@/lib/staff/form-state";
import { EXPENSE_TYPES, FREQUENCIES, nextDay, occurrenceDate, setAsideBreakdown, type AmountMode, type ExpenseRow, type Frequency, type RecurringRow } from "@/lib/staff/expenses";
import { formatQar, parseQarToMinor } from "@/lib/platform/money";
import { formatDay } from "@/lib/staff/format";
import { Feedback, Field, Input, Select, Submit, errorOf, useStaffForm } from "./forms";

/**
 * After a saved change the page behind the form is drawn again by a separate step, started only once the save itself has settled (React joins overlapping transitions, so an earlier start
 * would keep the button on "Saving…" until the page was drawn). If that has not finished after a few seconds the page is loaded afresh, so the table is never left out of date.
 */
function useRefreshAfterSave(state: StaffFormState, pending: boolean): void {
  const [refreshing, startRefresh] = useTransition();
  const done = useRef<unknown>(null);
  useEffect(() => {
    if (state.status === "success" && !pending && done.current !== state) {
      done.current = state;
      startRefresh(async () => {
        await refreshExpensesViewAction();
      });
    }
  }, [state, pending]);
  useEffect(() => {
    if (!refreshing) return;
    const timer = setTimeout(() => window.location.reload(), 6000);
    return () => clearTimeout(timer);
  }, [refreshing]);
}

function Dialog({ open, onClose, title, children, testId, wide = false }: { open: boolean; onClose: () => void; title: string; children: React.ReactNode; testId: string; wide?: boolean }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (open && !d.open) d.showModal();
    if (!open && d.open) d.close();
  }, [open]);
  return (
    <dialog
      ref={ref}
      onClose={onClose}
      onClick={(e) => {
        if (e.target === ref.current) onClose();
      }}
      aria-labelledby={`${testId}-title`}
      data-testid={testId}
      className={`glass m-auto ${wide ? "w-[min(34rem,calc(100vw-2rem))]" : "w-[min(26rem,calc(100vw-2rem))]"} max-w-full rounded-glass p-0 text-white backdrop:bg-black/60`}
    >
      {open ? (
        <div className="flex flex-col gap-4 p-5">
          <div className="flex items-center justify-between gap-3">
            <h2 id={`${testId}-title`} className="font-display text-lg font-semibold">
              {title}
            </h2>
            <button type="button" onClick={onClose} aria-label="Close" className="btn-glass inline-flex min-h-[2.5rem] min-w-[2.5rem] items-center justify-center rounded-full text-lg">
              ×
            </button>
          </div>
          {children}
        </div>
      ) : null}
    </dialog>
  );
}

/** The four fields of an expense; `expense` prefills a correction, otherwise today's date (Qatar) is the default. */
function ExpenseForm({ expense, today, onDone }: { expense?: ExpenseRow; today: string; onDone: () => void }) {
  const [entryId] = useState(() => crypto.randomUUID());
  const [state, action, pending] = useStaffForm(expense ? updateExpenseAction : addExpenseAction);
  useRefreshAfterSave(state, pending);
  useEffect(() => {
    if (state.status === "success") {
      const t = setTimeout(onDone, 900);
      return () => clearTimeout(t);
    }
  }, [state.status, onDone]);
  const k = expense ? `e-${expense.id.slice(0, 8)}` : "e-new";
  return (
    <form action={action} noValidate className="flex flex-col gap-3" data-testid="expense-form">
      {expense ? <input type="hidden" name="expense_id" value={expense.id} /> : <input type="hidden" name="idempotency_key" value={entryId} />}
      <Feedback state={state} />
      <Field id={`${k}-type`} label="Expense type" error={errorOf(state, "expense_type")}>
        <Select state={state} id={`${k}-type`} name="expense_type" defaultValue={expense?.expense_type ?? "advertising"}>
          {EXPENSE_TYPES.map((t) => (
            <option key={t.value} value={t.value}>
              {t.label}
            </option>
          ))}
        </Select>
      </Field>
      <Field id={`${k}-desc`} label="Description" error={errorOf(state, "description")}>
        <Input state={state} id={`${k}-desc`} name="description" maxLength={200} autoComplete="off" defaultValue={expense?.description ?? ""} />
      </Field>
      <div className="grid grid-cols-2 gap-3">
        <Field id={`${k}-amount`} label="Cost (QAR)" error={errorOf(state, "amount")}>
          <Input state={state} id={`${k}-amount`} name="amount" inputMode="decimal" maxLength={14} autoComplete="off" defaultValue={expense ? String(expense.amount_minor / 100) : ""} />
        </Field>
        <Field id={`${k}-date`} label="Expense date" error={errorOf(state, "expense_date")}>
          <Input state={state} id={`${k}-date`} name="expense_date" type="date" max={today} defaultValue={expense?.expense_date ?? today} />
        </Field>
      </div>
      <div className="flex justify-end">
        <Submit pending={pending} pendingLabel="Saving…">
          {expense ? "Save correction" : "Save expense"}
        </Submit>
      </div>
    </form>
  );
}

/**
 * The Add expense dialog: "One-off" (the form as it always was) or "Recurring" (a schedule). Saving a schedule records nothing; the daily job adds each entry on its date.
 * The two kinds are switched here, so the rest of the page and its permissions are the same.
 */
function AddExpenseDialogBody({ today, onDone }: { today: string; onDone: () => void }) {
  const [kind, setKind] = useState<"one_off" | "recurring">("one_off");
  return (
    <div className="flex flex-col gap-4">
      <div role="group" aria-label="Kind of expense" className="inline-flex gap-2" data-testid="expense-kind">
        {(
          [
            ["one_off", "One-off"],
            ["recurring", "Recurring"],
          ] as const
        ).map(([value, label]) => (
          <button
            key={value}
            type="button"
            aria-pressed={kind === value}
            onClick={() => setKind(value)}
            className={`inline-flex min-h-[2.25rem] items-center rounded-full px-4 text-xs font-semibold ${kind === value ? "btn-red" : "btn-glass"}`}
            data-testid={`expense-kind-${value}`}
          >
            {label}
          </button>
        ))}
      </div>
      {kind === "one_off" ? <ExpenseForm today={today} onDone={onDone} /> : <RecurringForm today={today} onDone={onDone} />}
    </div>
  );
}

/**
 * A recurring schedule: Description, Paid to / Vendor, Frequency, First occurrence date and the amount (or, monthly, a yearly amount spread over 12 months). It shows what will happen before saving.
 * It only records entries in this website on their dates; it never pays anyone and never claims that a bank or vendor charged anything.
 */
function RecurringForm({ today, onDone }: { today: string; onDone: () => void }) {
  const [entryId] = useState(() => crypto.randomUUID());
  const [state, action, pending] = useStaffForm(addRecurringExpenseAction);
  useRefreshAfterSave(state, pending);
  const [frequency, setFrequency] = useState<Frequency>("monthly");
  const [mode, setMode] = useState<AmountMode>("fixed");
  const [amount, setAmount] = useState("");
  const [firstDate, setFirstDate] = useState("");
  const split = mode === "split" && frequency === "monthly";
  useEffect(() => {
    if (state.status === "success") {
      const t = setTimeout(onDone, 1600);
      return () => clearTimeout(t);
    }
  }, [state.status, onDone]);
  const minDate = nextDay(today);
  const dateOk = /^\d{4}-\d{2}-\d{2}$/.test(firstDate) && firstDate >= minDate;
  const amountMinor = parseQarToMinor(amount.trim());
  const breakdown = split && dateOk && amountMinor !== null && amountMinor >= 12 ? setAsideBreakdown(amountMinor, firstDate) : null;
  const second = dateOk ? occurrenceDate(firstDate, frequency, 1) : null;
  const effective = split ? "split" : "fixed";
  return (
    <form action={action} noValidate className="flex flex-col gap-3" data-testid="recurring-form">
      <input type="hidden" name="idempotency_key" value={entryId} />
      <input type="hidden" name="amount_mode" value={effective} />
      <Feedback state={state} />
      <Field id="rx-desc" label="Description" error={errorOf(state, "description")}>
        <Input state={state} id="rx-desc" name="description" maxLength={180} autoComplete="off" />
      </Field>
      <Field id="rx-vendor" label="Paid to / Vendor" error={errorOf(state, "vendor")}>
        <Input state={state} id="rx-vendor" name="vendor" maxLength={120} autoComplete="off" />
      </Field>
      <div className="grid grid-cols-2 gap-3">
        <Field id="rx-frequency" label="Frequency" error={errorOf(state, "frequency")}>
          <Select
            state={state}
            id="rx-frequency"
            name="frequency"
            value={frequency}
            onChange={(e) => {
              const next = e.target.value as Frequency;
              setFrequency(next);
              if (next === "yearly") setMode("fixed");
            }}
          >
            {FREQUENCIES.map((f) => (
              <option key={f.value} value={f.value}>
                {f.label}
              </option>
            ))}
          </Select>
        </Field>
        <Field id="rx-first" label="First occurrence date" hint="Must be in the future." error={errorOf(state, "first_date")}>
          <Input state={state} id="rx-first" name="first_date" type="date" min={minDate} value={firstDate} onChange={(e) => setFirstDate(e.target.value)} />
        </Field>
      </div>
      {frequency === "monthly" ? (
        <fieldset className="flex flex-col gap-2" data-testid="amount-mode">
          <legend className="mb-1 text-sm font-medium text-white/90">Amount</legend>
          <label className="flex items-center gap-2 text-sm text-text-secondary">
            <input type="radio" checked={mode === "fixed"} onChange={() => setMode("fixed")} className="accent-primary" data-testid="mode-fixed" />
            Enter the monthly amount
          </label>
          <label className="flex items-center gap-2 text-sm text-text-secondary">
            <input type="radio" checked={mode === "split"} onChange={() => setMode("split")} className="accent-primary" data-testid="mode-split" />
            Spread yearly amount over 12 months
          </label>
        </fieldset>
      ) : null}
      <Field id="rx-amount" label={split ? "Yearly amount (QAR)" : frequency === "yearly" ? "Yearly amount (QAR)" : "Monthly amount (QAR)"} error={errorOf(state, "amount") ?? errorOf(state, "amount_mode")}>
        <Input state={state} id="rx-amount" name="amount" inputMode="decimal" maxLength={14} autoComplete="off" value={amount} onChange={(e) => setAmount(e.target.value)} />
      </Field>

      <div className="rounded-glass-sm border border-border bg-black/20 p-3 text-sm text-text-secondary" data-testid="recurring-preview" aria-live="polite">
        {dateOk ? (
          <>
            <p data-testid="next-occurrence">
              Next occurrence: <span className="font-semibold text-white">{formatDay(firstDate)}</span>
              {second ? `, then ${formatDay(second)}` : ""}, and so on {frequency === "monthly" ? "every month" : "every year"} until you stop it.
            </p>
            <p className="mt-1 text-xs text-text-muted">Saving records nothing now. Each entry is added to the expense log automatically on its date. It only records the entry here; it does not pay anyone.</p>
          </>
        ) : (
          <p className="text-text-muted">Choose a first date in the future to see the next occurrence.</p>
        )}
      </div>

      {split ? (
        <div className="rounded-glass-sm border border-border p-3" data-testid="set-aside-breakdown">
          <p className="mb-2 text-xs font-semibold uppercase tracking-[0.14em] text-text-muted">Set-aside: 12 monthly entries</p>
          {breakdown ? (
            <>
              <ol className="grid grid-cols-2 gap-x-4 gap-y-1 text-sm">
                {breakdown.map((row, i) => (
                  <li key={row.date} className="flex justify-between gap-2" data-testid="set-aside-row">
                    <span className="text-text-secondary">
                      {i + 1}. {formatDay(row.date)}
                    </span>
                    <span className="font-semibold text-white tabular-nums">{formatQar(row.amountMinor)}</span>
                  </li>
                ))}
              </ol>
              <p className="mt-2 text-sm text-text-secondary" data-testid="set-aside-total">
                Total of the 12 entries: <span className="font-semibold text-white">{formatQar(breakdown.reduce((sum, r) => sum + r.amountMinor, 0))}</span>
              </p>
            </>
          ) : (
            <p className="text-sm text-text-muted">Enter the yearly amount and a future first date to see the monthly breakdown.</p>
          )}
          <p className="mt-2 text-xs text-text-muted">Only the monthly set-aside entries are created. No separate yearly expense is added by this schedule.</p>
        </div>
      ) : null}

      <div className="flex justify-end">
        <Submit pending={pending} pendingLabel="Saving…">
          Save schedule
        </Submit>
      </div>
    </form>
  );
}

/** "Add expense": the button at the top right of the page, and the compact form it opens. */
export function AddExpenseButton({ today }: { today: string }) {
  const [open, setOpen] = useState(false);
  const [round, setRound] = useState(0);
  return (
    <>
      <button
        type="button"
        onClick={() => {
          setRound((n) => n + 1);
          setOpen(true);
        }}
        className="btn-sheen btn-red inline-flex min-h-[2.75rem] items-center rounded-full px-5 text-sm font-semibold"
        data-testid="add-expense"
      >
        Add expense
      </button>
      <Dialog open={open} onClose={() => setOpen(false)} title="Add expense" testId="add-expense-dialog" wide>
        <AddExpenseDialogBody key={round} today={today} onDone={() => setOpen(false)} />
      </Dialog>
    </>
  );
}

/** "Stop recurrence" on one schedule, with its one confirmation. Stopping keeps every entry that was already posted. */
export function StopRecurringButton({ schedule }: { schedule: RecurringRow }) {
  const [open, setOpen] = useState(false);
  const [state, action, pending] = useStaffForm(stopRecurringExpenseAction);
  useRefreshAfterSave(state, pending);
  useEffect(() => {
    if (state.status === "success") {
      const t = setTimeout(() => setOpen(false), 1200);
      return () => clearTimeout(t);
    }
  }, [state.status]);
  return (
    <>
      <button type="button" onClick={() => setOpen(true)} className="btn-glass !border-error/50 inline-flex min-h-[2.25rem] items-center rounded-full px-3.5 text-xs font-semibold !text-error" data-testid="stop-recurrence">
        Stop recurrence
      </button>
      <Dialog open={open} onClose={() => setOpen(false)} title="Stop future entries?" testId={`stop-dialog-${schedule.id.slice(0, 8)}`}>
        <form action={action} className="flex flex-col gap-3" data-testid="stop-recurrence-form">
          <input type="hidden" name="schedule_id" value={schedule.id} />
          <Feedback state={state} />
          <p className="text-sm text-text-secondary">
            Stop future entries? Past expenses will stay. “{schedule.description}” will not be added again.
          </p>
          <div className="flex justify-end gap-2">
            <button type="button" onClick={() => setOpen(false)} className="btn-glass inline-flex min-h-[2.75rem] items-center rounded-full px-5 text-sm font-semibold">
              Keep it
            </button>
            <Submit pending={pending} pendingLabel="Stopping…" tone="danger">
              Stop future entries
            </Submit>
          </div>
        </form>
      </Dialog>
    </>
  );
}

/** The two small actions at the end of a row: correct it, or remove it. */
export function ExpenseRowActions({ expense, today }: { expense: ExpenseRow; today: string }) {
  const [mode, setMode] = useState<"edit" | "remove" | null>(null);
  const close = () => setMode(null);
  return (
    <div className="flex justify-end gap-2">
      <button type="button" onClick={() => setMode("edit")} className="btn-glass inline-flex min-h-[2.25rem] items-center rounded-full px-3.5 text-xs font-semibold" data-testid="edit-expense">
        Edit
      </button>
      <button type="button" onClick={() => setMode("remove")} className="btn-glass !border-error/50 inline-flex min-h-[2.25rem] items-center rounded-full px-3.5 text-xs font-semibold !text-error" data-testid="remove-expense">
        Remove
      </button>
      <Dialog open={mode === "edit"} onClose={close} title="Correct expense" testId={`edit-dialog-${expense.id.slice(0, 8)}`}>
        <ExpenseForm expense={expense} today={today} onDone={close} />
      </Dialog>
      <Dialog open={mode === "remove"} onClose={close} title="Remove expense?" testId={`remove-dialog-${expense.id.slice(0, 8)}`}>
        <RemoveForm expense={expense} onDone={close} />
      </Dialog>
    </div>
  );
}

function RemoveForm({ expense, onDone }: { expense: ExpenseRow; onDone: () => void }) {
  const [state, action, pending] = useStaffForm(deleteExpenseAction);
  useRefreshAfterSave(state, pending);
  useEffect(() => {
    if (state.status === "success") {
      const t = setTimeout(onDone, 900);
      return () => clearTimeout(t);
    }
  }, [state.status, onDone]);
  return (
    <form action={action} className="flex flex-col gap-3" data-testid="remove-expense-form">
      <input type="hidden" name="expense_id" value={expense.id} />
      <Feedback state={state} />
      <p className="text-sm text-text-secondary">
        “{expense.description}” will no longer count in any total. The removal is kept in the audit log.
      </p>
      <div className="flex justify-end gap-2">
        <button type="button" onClick={onDone} className="btn-glass inline-flex min-h-[2.75rem] items-center rounded-full px-5 text-sm font-semibold">
          Keep it
        </button>
        <Submit pending={pending} pendingLabel="Removing…" tone="danger">
          Remove expense
        </Submit>
      </div>
    </form>
  );
}
