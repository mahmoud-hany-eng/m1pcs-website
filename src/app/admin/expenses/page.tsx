import { AdminShell } from "@/components/admin/AdminShell";
import { AdminMissing } from "@/components/admin/Missing";
import { AddExpenseButton, ExpenseRowActions } from "@/components/admin/expense-forms";
import { DataTable, Money, Section, Stat } from "@/components/admin/ui";
import { Notice } from "@/components/account/ui";
import { expenseTypeLabel } from "@/lib/staff/expenses";
import { parseReportParams } from "@/lib/staff/finance";
import { formatDay, qatarToday } from "@/lib/staff/format";
import { requireStaff } from "@/lib/staff/session";
import { settle } from "@/lib/staff/settle";

const first = (value: string | string[] | undefined): string => (Array.isArray(value) ? value[0] : value) ?? "";
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

/** Business expenses: money the business spends that belongs to no order. Owner only. They reduce the Overview profit by their date and never change an order. */
export default async function ExpensesPage({ searchParams }: { searchParams: Promise<{ year?: string | string[]; month?: string | string[] }> }) {
  const { staff, api, can } = await requireStaff("/admin/expenses");
  if (!can("expenses.manage")) return <AdminMissing active="expenses" email={staff.email} can={can} />;
  const params = await searchParams;
  const { year, month } = parseReportParams(first(params.year) || undefined, first(params.month) || undefined);
  const result = await settle(() => api.listExpenses(year, month));
  const today = qatarToday();
  const shell = {
    active: "expenses" as const,
    email: staff.email,
    can,
    title: "Expenses",
    description: "What the business spends that belongs to no order. Each expense reduces the profit shown on the Overview in the period of its date.",
    previewLabel: process.env.CUSTOMER_ACCOUNTS_PREVIEW_LABEL?.slice(0, 160) ?? null,
    actions: <AddExpenseButton today={today} />,
  };
  if (!result.ok) {
    return (
      <AdminShell {...shell}>
        <Notice tone="error">{result.error} The expenses could not be loaded. Nothing was changed. Reload the page to try again.</Notice>
      </AdminShell>
    );
  }
  const v = result.value;
  const period = v.month ? `${MONTHS[v.month - 1]} ${v.year}` : String(v.year);
  return (
    <AdminShell {...shell}>
      <form action="/admin/expenses" method="get" className="flex flex-wrap items-end gap-3" data-testid="expenses-period">
        <label className="flex flex-col gap-1 text-[11px] font-semibold uppercase tracking-[0.14em] text-text-muted" htmlFor="ex-year">
          Year
          <select id="ex-year" name="year" defaultValue={String(v.year)} className="glass-input min-h-[2.75rem] px-3 py-2 text-sm normal-case tracking-normal text-white">
            {v.years.map((y) => (
              <option key={y} value={y}>
                {y}
              </option>
            ))}
          </select>
        </label>
        <label className="flex flex-col gap-1 text-[11px] font-semibold uppercase tracking-[0.14em] text-text-muted" htmlFor="ex-month">
          Month
          <select id="ex-month" name="month" defaultValue={v.month ? String(v.month) : ""} className="glass-input min-h-[2.75rem] px-3 py-2 text-sm normal-case tracking-normal text-white">
            <option value="">All months</option>
            {MONTHS.map((name, i) => (
              <option key={name} value={i + 1}>
                {name}
              </option>
            ))}
          </select>
        </label>
        <button type="submit" className="btn-sheen btn-glass inline-flex min-h-[2.75rem] items-center rounded-full px-5 py-2 text-sm font-semibold">
          Show
        </button>
      </form>

      <div className="grid grid-cols-2 gap-3 sm:gap-4" data-testid="expenses-total">
        <Stat label={`Total expenses, ${period}`} value={<Money minor={v.total_minor} />} hint={`${v.count} ${v.count === 1 ? "expense" : "expenses"}, counted by the date of the expense`} />
      </div>

      <Section title="Expenses">
        <DataTable
          rows={v.rows}
          rowKey={(r) => r.id}
          empty="No expenses in this period."
          columns={[
            { key: "date", header: "Date", cell: (r) => formatDay(r.expense_date), primary: true },
            { key: "type", header: "Type", cell: (r) => expenseTypeLabel(r.expense_type) },
            { key: "description", header: "Description", cell: (r) => r.description },
            { key: "cost", header: "Cost", cell: (r) => <Money minor={r.amount_minor} />, align: "right" },
            { key: "actions", header: "", cell: (r) => <ExpenseRowActions expense={r} today={today} />, align: "right" },
          ]}
        />
      </Section>
    </AdminShell>
  );
}
