"use client";

/**
 * The Expenses page's compact forms (PLAT-0020): "Add expense", correcting one, and removing one. Each opens in a small dialog; the page behind it is the table. A new expense's entry id is made when
 * the dialog opens, so sending the same form twice saves it once. Nothing else is on the form: no receipt, no approval, no recurrence.
 */
import { useEffect, useRef, useState } from "react";
import { addExpenseAction, deleteExpenseAction, updateExpenseAction } from "@/lib/staff/expense-actions";
import { EXPENSE_TYPES, type ExpenseRow } from "@/lib/staff/expenses";
import { Feedback, Field, Input, Select, Submit, errorOf, useStaffForm } from "./forms";

function Dialog({ open, onClose, title, children, testId }: { open: boolean; onClose: () => void; title: string; children: React.ReactNode; testId: string }) {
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
      className="glass m-auto w-[min(26rem,calc(100vw-2rem))] max-w-full rounded-glass p-0 text-white backdrop:bg-black/60"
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
      <Dialog open={open} onClose={() => setOpen(false)} title="Add expense" testId="add-expense-dialog">
        <ExpenseForm key={round} today={today} onDone={() => setOpen(false)} />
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
