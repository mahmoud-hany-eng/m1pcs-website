/**
 * Business expenses (PLAT-0020): money the business spends that belongs to no order. The few fields, their validation and the labels. Nothing here talks to a database; the database functions
 * check every rule again (owner permission, type list, amount, date). Expenses are kept apart from order costs: they never appear on an order and never change an order's profit.
 */
import { parseQarToMinor } from "@/lib/platform/money";
import type { StaffFieldErrors } from "./form-state";

export const EXPENSE_TYPES = [
  { value: "advertising", label: "Advertising" },
  { value: "subscription", label: "Subscription" },
  { value: "licensing", label: "Licensing" },
  { value: "transportation", label: "Transportation" },
  { value: "equipment", label: "Equipment" },
  { value: "other", label: "Other" },
] as const;
export type ExpenseType = (typeof EXPENSE_TYPES)[number]["value"];
export const expenseTypeLabel = (value: string): string => EXPENSE_TYPES.find((t) => t.value === value)?.label ?? "Other";

export interface ExpenseRow {
  id: string;
  expense_type: ExpenseType;
  description: string;
  amount_minor: number;
  expense_date: string;
  created_at: string;
}
export interface ExpensesView {
  year: number;
  month: number | null;
  total_minor: number;
  count: number;
  rows: ExpenseRow[];
  years: number[];
}
export interface ExpenseInput {
  type: ExpenseType;
  description: string;
  amountMinor: number;
  date: string;
}

const text = (form: FormData, name: string, max = 400): string => {
  const value = form.get(name);
  return typeof value === "string" ? value.trim().slice(0, max) : "";
};

/** A real calendar day written YYYY-MM-DD (31 February is not one). */
export const isRealDate = (value: string): boolean => /^\d{4}-\d{2}-\d{2}$/.test(value) && new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) === value;

export function parseExpense(form: FormData, today: string): { ok: true; value: ExpenseInput } | { ok: false; errors: StaffFieldErrors } {
  const errors: StaffFieldErrors = {};
  const type = text(form, "expense_type");
  if (!EXPENSE_TYPES.some((t) => t.value === type)) errors.expense_type = "Choose the type of expense.";
  const description = text(form, "description", 300);
  if (description.length < 1 || description.length > 200 || /[\u0000-\u001f\u007f]/.test(description)) errors.description = "Describe the expense in a few words (200 characters at most).";
  const amountMinor = parseQarToMinor(text(form, "amount", 30));
  if (amountMinor === null || amountMinor <= 0) errors.amount = "Enter the cost in QAR, like 380 or 1,250.50.";
  const date = text(form, "expense_date", 10);
  if (!isRealDate(date) || date < "2020-01-01" || date > today) errors.expense_date = "Enter the date of the expense (not in the future).";
  if (Object.keys(errors).length || amountMinor === null) return { ok: false, errors };
  return { ok: true, value: { type: type as ExpenseType, description, amountMinor, date } };
}

/** The profit the Overview shows: the order profit (after refunds) minus the year's business expenses. Null stays null (no order cost is recorded yet), and it may be negative. */
export function profitAfterExpenses(orderProfitMinor: number | null, expensesMinor: number): number | null {
  return orderProfitMinor === null ? null : orderProfitMinor - expensesMinor;
}
/** The margin of that profit on the net revenue, in basis points; null when there is no revenue to measure it on. */
export function marginAfterExpensesBps(profitMinor: number | null, netRevenueMinor: number): number | null {
  return profitMinor === null || netRevenueMinor <= 0 ? null : Math.round((profitMinor * 10000) / netRevenueMinor);
}
