/**
 * The simple monthly financial report (PLAT-0013): the selected year, three figures and twelve months. It reads the SAME numbers as the detailed report
 * (admin.financial_report_net: orders counted in the month they were completed, confirmed refunds by refund date, recovered product cost, direct costs); it changes
 * the presentation only. Deposits and final payments are never added as revenue. A missing cost is never counted as zero, so a month with an order whose
 * cost is not entered yet is marked and its profit is provisional.
 */
import { Money, Section } from "@/components/admin/ui";
import { monthName } from "@/lib/staff/finance";
import { simpleReport, type SimpleReportRow } from "@/lib/staff/simplify";
import type { FinancialReport } from "@/lib/staff/types";

const profitClass = (minor: number | null) => (minor === null ? "text-text-muted" : minor < 0 ? "text-error" : "text-white");

function Figure({ label, testId, children, hint }: { label: string; testId: string; children: React.ReactNode; hint?: string }) {
  return (
    <div className="glass glass-flat flex min-w-0 flex-col gap-1 p-4" data-testid={testId}>
      <span className="text-[11px] font-semibold uppercase tracking-[0.16em] text-text-muted">{label}</span>
      <span className="font-display text-xl font-semibold text-white sm:text-2xl">{children}</span>
      {hint ? <span className="text-xs text-text-secondary">{hint}</span> : null}
    </div>
  );
}

const Cells = ({ r }: { r: SimpleReportRow }) => (
  <>
    <td className="px-3 py-2 text-right tabular-nums">{r.revenueMinor === 0 && r.costsMinor === 0 && r.profitMinor === null ? "—" : <Money minor={r.revenueMinor} />}</td>
    <td className="px-3 py-2 text-right tabular-nums">{r.revenueMinor === 0 && r.costsMinor === 0 && r.profitMinor === null ? "—" : <Money minor={r.costsMinor} />}</td>
    <td className={`px-3 py-2 text-right tabular-nums ${profitClass(r.profitMinor)}`}>
      {r.profitMinor === null ? "—" : <Money minor={r.profitMinor} />}
      {r.partial && r.profitMinor !== null ? <span className="ml-1 text-[10px] font-semibold uppercase tracking-[0.1em] text-warning" title="A cost is missing for some completed order">partial</span> : null}
    </td>
    <td className="px-3 py-2 text-right tabular-nums">{r.marginText}</td>
  </>
);

export function SimpleFinancialReport({ report, hidden }: { report: FinancialReport; hidden?: Record<string, string> }) {
  const { rows, total } = simpleReport(report);
  const years = report.years.includes(report.year) ? report.years : [report.year, ...report.years].sort((a, b) => b - a);
  const anyPartial = rows.some((r) => r.partial) || total.partial;
  return (
    <Section id="financial-report" title="Financial report" aside={<span className="text-xs text-text-muted">Amounts in QAR · orders are counted in the month they were completed</span>}>
      <form action="/admin/orders" method="get" className="mb-4 flex flex-wrap items-end gap-3" data-testid="sfin-period-selector">
        {Object.entries(hidden ?? {}).filter(([k]) => k !== "fy" && k !== "fm").map(([name, value]) => (
          <input key={name} type="hidden" name={name} value={value} />
        ))}
        <label className="flex flex-col gap-1 text-[11px] font-semibold uppercase tracking-[0.14em] text-text-muted" htmlFor="sfin-year">
          Year
          <select id="sfin-year" name="fy" defaultValue={String(report.year)} className="glass-input min-h-[2.75rem] px-3 py-2 text-sm normal-case tracking-normal text-white">
            {years.map((y) => (
              <option key={y} value={y}>{y}</option>
            ))}
          </select>
        </label>
        <button type="submit" className="btn-sheen btn-glass inline-flex min-h-[2.75rem] items-center rounded-full px-5 py-2 text-sm font-semibold">Show</button>
      </form>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-3" data-testid="sfin-figures">
        <Figure label="Net Revenue" testId="sfin-net-revenue"><Money minor={total.revenueMinor} /></Figure>
        <Figure label="Total Costs" testId="sfin-cost"><Money minor={total.costsMinor} /></Figure>
        <Figure label="Net Profit" testId="sfin-profit" hint={total.partial ? "Provisional: some costs are not entered yet" : undefined}>
          {total.profitMinor === null ? <span className="text-text-muted">—</span> : <Money minor={total.profitMinor} className={profitClass(total.profitMinor)} />}
        </Figure>
      </div>
      <div className="mt-5 overflow-x-auto">
        <table className="w-full min-w-[34rem] border-collapse text-sm" data-testid="sfin-months">
          <caption className="sr-only">Monthly revenue, costs, profit and margin for {report.year}</caption>
          <thead>
            <tr className="border-b border-border text-left text-[11px] uppercase tracking-[0.14em] text-text-muted">
              <th scope="col" className="px-3 py-2 font-semibold">Month</th>
              <th scope="col" className="px-3 py-2 text-right font-semibold">Revenue</th>
              <th scope="col" className="px-3 py-2 text-right font-semibold">Costs</th>
              <th scope="col" className="px-3 py-2 text-right font-semibold">Profit</th>
              <th scope="col" className="px-3 py-2 text-right font-semibold">Profit Margin (%)</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.month} className="border-b border-border/60" data-testid={`sfin-month-${r.month}`}>
                <th scope="row" className="px-3 py-2 text-left font-medium text-white">{monthName(r.month ?? 1)}</th>
                <Cells r={r} />
              </tr>
            ))}
          </tbody>
          <tfoot>
            <tr className="border-t border-border-strong font-semibold" data-testid="sfin-total">
              <th scope="row" className="px-3 py-2 text-left text-white">{report.year} total</th>
              <Cells r={total} />
            </tr>
          </tfoot>
        </table>
      </div>
      <p className="mt-3 text-xs text-text-muted">
        Revenue is the value of completed orders after confirmed refunds. Costs are the direct costs less any product cost recovered with refunds. The margin is the profit
        over the revenue it covers, worked out for each row. Payments received are not added to revenue.
        {anyPartial ? " A month marked partial includes a completed order whose cost is not entered yet; that cost is never counted as zero." : ""}
      </p>
    </Section>
  );
}
