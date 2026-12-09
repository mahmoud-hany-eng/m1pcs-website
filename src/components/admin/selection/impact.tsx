/**
 * What the database says a deletion would do, written for the owner: the money, the points, the customers who stay and the part of a historical import that leaves.
 * Presentational and read only. Every figure is copied from the database's own preview (a plan that wrote nothing); none is computed here from a guess.
 */
import { Notice } from "@/components/account/ui";
import { formatQar } from "@/lib/platform/money";
import { selectionText } from "@/lib/staff/selection";
import { minorOf, type CleanupPreview } from "@/lib/staff/synthetic-cleanup";

const n = (value: number): string => value.toLocaleString("en-US");
const qar = (value: unknown): string => formatQar(minorOf(value));
const points = (value: number): string => `${value > 0 ? "+" : ""}${n(value)}`;

/** One line of the statement: what, and how much. A list, not tiles, so the whole impact reads in one short glance (on a phone too). */
function Line({ label, value, hint, testId }: { label: string; value: string; hint?: string; testId?: string }) {
  return (
    <div className="flex items-baseline justify-between gap-3 border-b border-border/60 px-3 py-2 text-sm last:border-b-0" data-testid={testId}>
      <dt className="min-w-0 text-text-secondary">
        {label}
        {hint ? <span className="block text-xs text-text-muted">{hint}</span> : null}
      </dt>
      <dd className="shrink-0 font-semibold tabular-nums text-white">{value}</dd>
    </div>
  );
}

export function SelectionImpact({ preview }: { preview: CleanupPreview }) {
  const f = preview.financials;
  const deleted = preview.customers.filter((c) => c.action === "delete");
  const kept = preview.customers.filter((c) => c.action === "keep");
  const accountsDeleted = preview.accounts.filter((a) => a.action === "delete").length;
  const tables = preview.scope.tables.filter((t) => t.rows > 0);
  const ticked = preview.target.orders_selected ?? 0;
  const withCustomer = preview.orders_total - ticked;
  const imports = preview.imports ?? [];
  const blocked = preview.blockers.length > 0;

  return (
    <div className="flex flex-col gap-4" data-testid="selection-impact">
      {blocked ? (
        <div className="flex flex-col gap-2" data-testid="selection-blockers">
          <Notice tone="error">Nothing can be deleted yet. Nothing was changed, and nothing from this selection will be deleted until every item below is resolved.</Notice>
          <ul className="flex flex-col gap-2">
            {preview.blockers.map((b, i) => (
              <li key={`${b.code}-${i}`}>
                <Notice tone="error">{b.message}</Notice>
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {(preview.warnings ?? []).length > 0 ? (
        <ul className="flex flex-col gap-2" data-testid="selection-warnings">
          {(preview.warnings ?? []).map((w, i) => (
            <li key={`${w.code}-${i}`} className="rounded-glass-sm border border-warning/50 bg-warning/10 px-3 py-2 text-sm text-warning">
              {w.message}
            </li>
          ))}
        </ul>
      ) : null}

      <p className="text-sm text-text-secondary" data-testid="selection-headline">
        This permanently deletes <strong className="text-white">{selectionText(preview.customers_deleted ?? deleted.length, preview.orders_total) || "nothing"}</strong>
        {withCustomer > 0 && ticked > 0 ? <> ({n(withCustomer)} of the orders belong to the selected customers and go with them)</> : null}
        {withCustomer > 0 && ticked === 0 ? <> (all of them belong to the selected customers and go with them)</> : null}.
      </p>

      {/* The money, the profiles, the orders and the table-by-table list are one optional section: the headline above says what goes, this says everything. */}
      <details className="rounded-glass-sm border border-border bg-white/[0.02] px-3 py-2" data-testid="impact-details">
        <summary className="cursor-pointer text-sm font-semibold text-white/90" data-testid="impact-details-toggle">Show the full impact</summary>
        <div className="mt-3 flex flex-col gap-4">
      <dl className="rounded-glass-sm border border-border bg-white/[0.03]">
        <Line label="Orders" value={n(preview.orders_total)} testId="impact-orders" />
        <Line label="Customer profiles deleted" value={n(deleted.length)} testId="impact-customers-deleted" />
        <Line label="Customer profiles that stay" value={n(kept.length)} hint={kept.length ? "only the selected orders leave them" : undefined} testId="impact-customers-kept" />
        <Line label="Payments deleted" value={qar(f.payments_minor)} hint={`${n(f.payment_rows)} payment ${f.payment_rows === 1 ? "record" : "records"}`} testId="impact-payments" />
        <Line label="Reported revenue removed" value={qar(f.recognised_revenue_minor)} testId="impact-revenue" />
        <Line label="Direct costs removed" value={qar(f.direct_cost_minor)} testId="impact-costs" />
        <Line label="Profit removed" value={qar(f.profit_minor)} testId="impact-profit" />
        <Line label="Loyalty points removed" value={points(f.loyalty_points_net)} hint={`${n(f.loyalty_entries)} ${f.loyalty_entries === 1 ? "entry" : "entries"}`} testId="impact-points" />
        <Line label="Sign-in accounts deleted" value={n(accountsDeleted)} testId="impact-accounts" />
      </dl>

      {kept.length > 0 ? (
        <section aria-label="Customer profiles that stay" data-testid="impact-kept">
          <h3 className="mb-1.5 text-[11px] font-semibold uppercase tracking-[0.16em] text-text-muted">Customer profiles that stay</h3>
          <ul className="flex flex-col divide-y divide-border/60 rounded-glass-sm border border-border">
            {kept.map((c) => {
              const removed = c.award_points ?? 0;
              const before = c.balance_points ?? 0;
              return (
                <li key={c.id} className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 px-3 py-2 text-sm">
                  <span className="min-w-0">
                    <span className="font-mono text-xs text-text-muted">{c.code}</span> <span className="text-white">{c.name}</span>
                    <span className="block text-xs text-text-secondary">
                      {n(c.orders ?? 0)} {c.orders === 1 ? "order leaves" : "orders leave"} this profile; its other orders and details are not touched.
                    </span>
                  </span>
                  <span className="whitespace-nowrap text-xs text-text-secondary" data-testid="impact-balance">
                    Points balance {n(before)} → <strong className="text-white">{n(before - removed)}</strong>
                  </span>
                </li>
              );
            })}
          </ul>
        </section>
      ) : null}

      {imports.length > 0 ? (
        <section aria-label="Historical imports" data-testid="impact-imports">
          <h3 className="mb-1.5 text-[11px] font-semibold uppercase tracking-[0.16em] text-text-muted">Historical imports</h3>
          <ul className="flex flex-col gap-1.5 text-sm text-text-secondary">
            {imports.map((effect) => (
              <li key={effect.batch_id} className="rounded-glass-sm border border-border bg-white/[0.03] px-3 py-2">
                {effect.label ? <strong className="text-white">{effect.label}</strong> : <strong className="text-white">A historical import</strong>}: {selectionText(effect.customers_removed, effect.orders_removed)} leave it.
                {" "}
                It keeps its other {n(effect.orders_remaining)} {effect.orders_remaining === 1 ? "order" : "orders"} and {n(effect.customers_remaining)} {effect.customers_remaining === 1 ? "customer" : "customers"}, its record and its decisions. The whole import does not need to go.
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      {deleted.length > 0 ? (
        <details className="rounded-glass-sm border border-border px-3 py-2 text-sm text-text-secondary">
          <summary className="cursor-pointer text-white/90">
            Customer profiles deleted ({n(deleted.length)})
          </summary>
          <ul className="mt-2 flex flex-col gap-1">
            {deleted.map((c) => (
              <li key={c.id} className="flex flex-wrap justify-between gap-2">
                <span>
                  <span className="font-mono text-xs text-text-muted">{c.code}</span> {c.name}
                </span>
                <span className="text-xs text-text-muted">{n(c.orders ?? 0)} {c.orders === 1 ? "order" : "orders"}</span>
              </li>
            ))}
          </ul>
        </details>
      ) : null}

      {preview.orders.length > 0 ? (
        <details className="rounded-glass-sm border border-border px-3 py-2 text-sm text-text-secondary" data-testid="impact-order-list">
          <summary className="cursor-pointer text-white/90">
            Orders deleted ({n(preview.orders_total)}
            {preview.orders_total > preview.orders.length ? `, the first ${n(preview.orders.length)} listed` : ""})
          </summary>
          <ul className="mt-2 flex flex-col divide-y divide-border/60">
            {preview.orders.map((o) => (
              <li key={o.order_ref} className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5 py-1.5">
                <span>
                  <span className="font-mono text-xs text-white">{o.order_ref}</span> <span className="text-text-muted">{o.customer_name ?? o.customer_code ?? ""}</span>
                  {o.with_customer ? <span className="ml-2 rounded-full border border-border px-2 py-0.5 text-[10px] uppercase tracking-wider text-text-muted">with its customer</span> : null}
                </span>
                <span className="whitespace-nowrap tabular-nums">{qar(o.net_payable_minor)}</span>
              </li>
            ))}
          </ul>
        </details>
      ) : null}

      <details className="rounded-glass-sm border border-border px-3 py-2 text-sm text-text-secondary">
        <summary className="cursor-pointer text-white/90">Everything that is deleted, table by table ({n(tables.reduce((sum, t) => sum + t.rows, 0))} rows)</summary>
        <ul className="mt-2 grid gap-x-4 gap-y-1 sm:grid-cols-2">
          {tables.map((t) => (
            <li key={t.table} className="flex justify-between gap-3">
              <span>{t.label}</span>
              <span className="tabular-nums text-text-muted">{n(t.rows)}</span>
            </li>
          ))}
        </ul>
      </details>

        </div>
      </details>

      <p className="text-xs text-text-muted" data-testid="impact-note">
        This is a permanent deletion of test data. It is not a cancellation, a refund or a correction, and it cannot be undone from this website. Earlier audit entries are kept; one new entry
        records what was deleted (identifiers and counts only). Every other customer, order, payment, loyalty entry and balance is left exactly as it is.
      </p>
    </div>
  );
}
