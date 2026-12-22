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

// ---------------------------------------------------------------------------------------------------------------------------------
// Recurring expenses (PLAT-0028). The calendar and the 12-way split are worked out here for the preview and in SQL (private.occurrence_date, private.set_aside_amount) for the real thing;
// a test runs both over the same inputs and requires them to agree. Dates are Qatar calendar dates written YYYY-MM-DD; nothing here uses the clock or a time zone.
// ---------------------------------------------------------------------------------------------------------------------------------
export const FREQUENCIES = [
  { value: "monthly", label: "Monthly" },
  { value: "yearly", label: "Yearly" },
] as const;
export type Frequency = (typeof FREQUENCIES)[number]["value"];
export type AmountMode = "fixed" | "split";

const pad = (n: number): string => String(n).padStart(2, "0");
const daysInMonth = (year: number, month: number): number => new Date(Date.UTC(year, month, 0)).getUTCDate();

/** The k-th occurrence (0 = the first date), always counted from the FIRST date: a day that a month does not have becomes the month's last day, and the original day returns when a month has it. */
export function occurrenceDate(first: string, frequency: Frequency, index: number): string {
  const [y0, m0, d0] = first.split("-").map(Number);
  const monthIndex = frequency === "monthly" ? m0 - 1 + index : m0 - 1;
  const year = frequency === "monthly" ? y0 + Math.floor(monthIndex / 12) : y0 + index;
  const month = (((monthIndex % 12) + 12) % 12) + 1;
  return `${year}-${pad(month)}-${pad(Math.min(d0, daysInMonth(year, month)))}`;
}

/** One month's share of a yearly amount, in minor units. The first (yearly mod 12) months of each cycle carry one minor unit more, so 12 entries add up to the yearly amount exactly. */
export function setAsideAmount(yearlyMinor: number, index: number): number {
  return Math.floor(yearlyMinor / 12) + (index % 12 < yearlyMinor % 12 ? 1 : 0);
}

/** The first 12 set-asides, with their dates, for the breakdown shown before saving. */
export function setAsideBreakdown(yearlyMinor: number, first: string): { date: string; amountMinor: number }[] {
  return Array.from({ length: 12 }, (_, i) => ({ date: occurrenceDate(first, "monthly", i), amountMinor: setAsideAmount(yearlyMinor, i) }));
}

/** The day after a Qatar date (a first occurrence must be later than today). */
export function nextDay(date: string): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}

export interface RecurringRow {
  id: string;
  description: string;
  vendor: string;
  frequency: Frequency;
  amount_mode: AmountMode;
  amount_minor: number;
  next_amount_minor: number;
  first_date: string;
  next_due: string;
  posted_count: number;
}
export interface RecurringView {
  schedules: RecurringRow[];
  stopped_count: number;
}
export type EntryKind = "expense" | "recurring" | "set_aside";
export type EntryInfo = Record<string, { kind: EntryKind; vendor: string | null }>;

export interface RecurringInput {
  description: string;
  vendor: string;
  amountMinor: number;
  frequency: Frequency;
  firstDate: string;
  mode: AmountMode;
}

export function parseRecurring(form: FormData, today: string): { ok: true; value: RecurringInput } | { ok: false; errors: StaffFieldErrors } {
  const errors: StaffFieldErrors = {};
  const description = text(form, "description", 300);
  if (description.length < 1 || description.length > 180 || /[\u0000-\u001f\u007f]/.test(description)) errors.description = "Describe the expense in a few words (180 characters at most).";
  const vendor = text(form, "vendor", 200);
  if (vendor.length < 1 || vendor.length > 120 || /[\u0000-\u001f\u007f]/.test(vendor)) errors.vendor = "Say who it is paid to (120 characters at most).";
  const frequency = text(form, "frequency") as Frequency;
  if (!FREQUENCIES.some((f) => f.value === frequency)) errors.frequency = "Choose monthly or yearly.";
  const mode: AmountMode = text(form, "amount_mode") === "split" ? "split" : "fixed";
  if (mode === "split" && frequency !== "monthly") errors.amount_mode = "A yearly amount can only be spread over 12 months on a monthly schedule.";
  const amountMinor = parseQarToMinor(text(form, "amount", 30));
  if (amountMinor === null || amountMinor <= 0 || (mode === "split" && amountMinor < 12)) errors.amount = mode === "split" ? "Enter the yearly amount in QAR, like 500." : "Enter the amount in QAR, like 380 or 1,250.50.";
  const firstDate = text(form, "first_date", 10);
  if (!isRealDate(firstDate) || firstDate <= today) errors.first_date = "Choose a first date in the future.";
  if (Object.keys(errors).length || amountMinor === null) return { ok: false, errors };
  return { ok: true, value: { description, vendor, amountMinor, frequency, firstDate, mode } };
}
