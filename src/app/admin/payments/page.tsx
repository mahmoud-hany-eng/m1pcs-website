import Link from "next/link";
import { AdminShell } from "@/components/admin/AdminShell";
import { AdminMissing } from "@/components/admin/Missing";
import { RefundsTable } from "@/components/admin/refund-panels";
import { Badge, DataTable, Money, Section, Stat } from "@/components/admin/ui";
import { Notice } from "@/components/account/ui";
import { entryLabel, formatWhen, methodLabel, purposeLabel } from "@/lib/staff/format";
import { formatQar } from "@/lib/platform/money";
import { REFUND_METHODS, isRealDay, refundMethodLabel, refundStatusLabel } from "@/lib/staff/refunds";
import { requireStaff } from "@/lib/staff/session";
import { settle } from "@/lib/staff/settle";
import type { RefundsPage } from "@/lib/staff/refund-types";

type PaymentsSearch = Record<string, string | string[] | undefined>;
const first = (value: string | string[] | undefined): string => (Array.isArray(value) ? value[0] : value) ?? "";
const PAGE_SIZE = 25;
const STATUS_CHOICES = ["pending", "confirmed", "cancelled", "failed", "corrected", "unallocated"] as const;

const tabClass = (active: boolean) =>
  `inline-flex min-h-[2.5rem] items-center rounded-full px-4 text-sm font-semibold ${active ? "btn-red" : "btn-glass"}`;

/** The refunds list's own address: only the choices that were made, so the page is shareable and the back button works. */
function refundsHref(f: { q: string; status: string; method: string; from: string; to: string; kind: string; page: number }): string {
  const q = new URLSearchParams({ tab: "refunds" });
  for (const [k, v] of Object.entries({ q: f.q, status: f.status, method: f.method, from: f.from, to: f.to, kind: f.kind })) if (v) q.set(k, v);
  if (f.page > 1) q.set("page", String(f.page));
  return `/admin/payments?${q.toString()}`;
}

export default async function PaymentsPage({ searchParams }: { searchParams: Promise<PaymentsSearch> }) {
  const { staff, api, can } = await requireStaff("/admin/payments");
  if (!can("payments.read") && !can("refunds.read")) return <AdminMissing active="payments" email={staff.email} can={can} />;
  const params = await searchParams;
  const showRefunds = first(params.tab) === "refunds" && can("refunds.read");
  const tabs = (
    <nav aria-label="Payments and refunds" className="flex flex-wrap gap-2" data-testid="payments-tabs">
      {can("payments.read") ? (
        <Link href="/admin/payments" className={tabClass(!showRefunds)} aria-current={!showRefunds ? "page" : undefined} data-testid="tab-payments">
          Payments
        </Link>
      ) : null}
      {can("refunds.read") ? (
        <Link href="/admin/payments?tab=refunds" className={tabClass(showRefunds)} aria-current={showRefunds ? "page" : undefined} data-testid="tab-refunds">
          Refunds
        </Link>
      ) : null}
    </nav>
  );
  if (showRefunds) return RefundsView({ staff, api, can, params, tabs });
  if (!can("payments.read")) return <AdminMissing active="payments" email={staff.email} can={can} />;
  const rows = await api.listPayments(200, 0);
  return (
    <AdminShell
      active="payments"
      email={staff.email}
      can={can}
      title="Payments"
      description="Every payment and reversal, newest first. Entries are never edited or deleted: a mistake is corrected by a reversal."
      previewLabel={process.env.CUSTOMER_ACCOUNTS_PREVIEW_LABEL?.slice(0, 160) ?? null}
    >
      {tabs}
      <Section title="Transaction history" aside={<span className="text-xs text-text-muted">{rows.length} entries</span>}>
        <DataTable
          rows={rows}
          rowKey={(r) => r.id}
          rowHref={(r) => `/admin/orders/${r.order_id}`}
          empty="No payment has been recorded yet."
          columns={[
            { key: "receipt", header: "Receipt", cell: (r) => <span className="font-mono text-xs">{r.receipt_number ?? "—"}</span>, primary: true },
            { key: "order", header: "Order", cell: (r) => r.order_ref },
            { key: "customer", header: "Customer", cell: (r) => r.customer_name },
            { key: "type", header: "Type", cell: (r) => (r.entry_type === "payment" ? purposeLabel(r.purpose) : entryLabel(r.entry_type)) },
            { key: "amount", header: "Amount", cell: (r) => <Money minor={r.amount_minor} />, align: "right" },
            { key: "method", header: "Method", cell: (r) => methodLabel(r.method) },
            { key: "when", header: "Received", cell: (r) => formatWhen(r.received_at) },
            { key: "state", header: "State", cell: (r) => (r.reversed ? <Badge tone="cancelled">Reversed</Badge> : r.entry_type === "reversal" ? <Badge tone="paused">Reversal</Badge> : <Badge tone="done">Recorded</Badge>), hideOnCard: true },
          ]}
        />
      </Section>
    </AdminShell>
  );
}

async function RefundsView({ staff, api, can, params, tabs }: { staff: { email: string | null }; api: Awaited<ReturnType<typeof requireStaff>>["api"]; can: (p: string) => boolean; params: PaymentsSearch; tabs: React.ReactNode }) {
  const q = first(params.q).trim().slice(0, 80);
  const status = (STATUS_CHOICES as readonly string[]).includes(first(params.status)) ? first(params.status) : "";
  const method = (REFUND_METHODS as readonly string[]).includes(first(params.method)) ? first(params.method) : "";
  const from = isRealDay(first(params.from)) ? first(params.from) : "";
  const to = isRealDay(first(params.to)) ? first(params.to) : "";
  const kind = first(params.kind) === "full" || first(params.kind) === "partial" ? first(params.kind) : "";
  const page = Math.max(1, Math.min(10_000, Number.parseInt(first(params.page) || "1", 10) || 1));
  const result = await settle<RefundsPage>(() =>
    api.listRefunds({ search: q || null, status: status || null, method: method || null, from: from || null, to: to || null, scope: kind || null, limit: PAGE_SIZE, offset: (page - 1) * PAGE_SIZE }),
  );
  const data = result.ok ? result.value : null;
  const filters = { q, status, method, from, to, kind };
  const pages = data ? Math.max(1, Math.ceil(data.total / PAGE_SIZE)) : 1;
  return (
    <AdminShell
      active="payments"
      email={staff.email}
      can={can}
      title="Refunds"
      description="Money given back after a sale. A refund is a record: pending until the owner confirms the money was returned. Reports use the refund date."
      previewLabel={process.env.CUSTOMER_ACCOUNTS_PREVIEW_LABEL?.slice(0, 160) ?? null}
    >
      {tabs}
      <section aria-label="Refund filters" className="glass glass-flat p-4 sm:p-5">
        <form method="get" action="/admin/payments" className="grid gap-3 sm:grid-cols-2 lg:grid-cols-6" data-testid="refund-filters">
          <input type="hidden" name="tab" value="refunds" />
          <label className="flex flex-col gap-1 text-xs text-text-muted lg:col-span-2">
            Search order, refund or customer
            <input name="q" defaultValue={q} maxLength={80} placeholder="Order reference, RF-…, customer or phone" className="glass-input min-h-[2.75rem] px-3 py-2 text-sm" data-testid="refund-search" />
          </label>
          <label className="flex flex-col gap-1 text-xs text-text-muted">
            Status
            <select name="status" defaultValue={status} className="glass-input min-h-[2.75rem] px-3 py-2 text-sm" data-testid="refund-status-filter">
              <option value="">Any status</option>
              {STATUS_CHOICES.map((s) => (
                <option key={s} value={s}>
                  {s === "unallocated" ? "Unallocated (historical)" : refundStatusLabel(s)}
                </option>
              ))}
            </select>
          </label>
          <label className="flex flex-col gap-1 text-xs text-text-muted">
            Method
            <select name="method" defaultValue={method} className="glass-input min-h-[2.75rem] px-3 py-2 text-sm" data-testid="refund-method-filter">
              <option value="">Any method</option>
              {REFUND_METHODS.map((m) => (
                <option key={m} value={m}>
                  {refundMethodLabel(m)}
                </option>
              ))}
            </select>
          </label>
          <label className="flex flex-col gap-1 text-xs text-text-muted">
            Kind
            <select name="kind" defaultValue={kind} className="glass-input min-h-[2.75rem] px-3 py-2 text-sm" data-testid="refund-kind-filter">
              <option value="">Any kind</option>
              <option value="full">Full refunds</option>
              <option value="partial">Partial refunds</option>
            </select>
          </label>
          <label className="flex flex-col gap-1 text-xs text-text-muted">
            From (refund date)
            <input type="date" name="from" defaultValue={from} className="glass-input min-h-[2.75rem] px-3 py-2 text-sm" data-testid="refund-from" />
          </label>
          <label className="flex flex-col gap-1 text-xs text-text-muted">
            To
            <input type="date" name="to" defaultValue={to} className="glass-input min-h-[2.75rem] px-3 py-2 text-sm" data-testid="refund-to" />
          </label>
          <div className="flex items-end gap-2 lg:col-span-2">
            <button type="submit" className="btn-sheen btn-glass inline-flex min-h-[2.75rem] items-center justify-center rounded-full px-5 text-sm font-semibold" data-testid="refund-filter-apply">
              Apply
            </button>
            {q || status || method || from || to || kind ? (
              <Link href="/admin/payments?tab=refunds" className="text-xs font-semibold text-text-secondary underline-offset-4 hover:text-white hover:underline" data-testid="refund-filter-clear">
                Clear filters
              </Link>
            ) : null}
          </div>
        </form>
      </section>
      {!result.ok ? <Notice tone="error">{result.error}</Notice> : null}
      {data ? (
        <>
          <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4" data-testid="refund-totals">
            <Stat label="Refunded (confirmed)" value={<Money minor={data.totals.confirmed_minor} />} hint={`${data.totals.confirmed_count} refund${data.totals.confirmed_count === 1 ? "" : "s"} · ${data.totals.full_count} full, ${data.totals.partial_count} partial`} tone="red" />
            <Stat label="Pending (not yet returned)" value={<Money minor={data.totals.pending_minor} />} hint={`${data.totals.pending_count} pending`} />
            <Stat label="Unallocated historical" value={<Money minor={data.totals.unallocated_minor} />} hint={`${data.totals.unallocated_count} not tied to an order`} />
            <Stat label="Refunds in this list" value={String(data.total)} hint={from || to ? `${from || "…"} to ${to || "…"}` : "all dates"} />
            {data.totals.recovered_minor !== undefined ? (
              <Stat label="Product cost recovered" value={<Money minor={data.totals.recovered_minor} />} hint={`${formatQar(data.totals.proposed_recovery_minor ?? 0)} proposed on pending refunds · staff only`} />
            ) : null}
          </div>
          <Section title="Refunds" aside={<span className="text-xs text-text-muted">{data.total} refund{data.total === 1 ? "" : "s"}</span>}>
            <RefundsTable rows={data.rows} empty={q || status || method || from || to || kind ? "No refund matches these filters." : "No refund has been recorded yet."} />
            {pages > 1 ? (
              <nav aria-label="Refunds pages" className="mt-4 flex items-center justify-between gap-3 text-sm">
                {page > 1 ? <Link href={refundsHref({ ...filters, page: page - 1 })} className="btn-glass rounded-full px-4 py-2 font-semibold">Previous</Link> : <span />}
                <span className="text-text-muted">Page {page} of {pages}</span>
                {page < pages ? <Link href={refundsHref({ ...filters, page: page + 1 })} className="btn-glass rounded-full px-4 py-2 font-semibold">Next</Link> : <span />}
              </nav>
            ) : null}
          </Section>
        </>
      ) : null}
    </AdminShell>
  );
}
