/**
 * The customer's orders as a compact table (cards on a phone): order number, description, date, total, paid, balance, status and the shared files. A server component: search,
 * filter, sort and paging are plain GET parameters, so there is no script and no state to lose. A row links to the order; the files open in a popover with View and Download.
 */
import Link from "next/link";
import { ORDER_SORTS, PAGE_SIZES, type OrderRowView, type OrdersQuery, type OrderSort } from "@/lib/accounts/shared/orders-table";
import { StatusPill } from "./ui";

const SORT_LABEL: Record<OrderSort, string> = { date_desc: "Newest first", date_asc: "Oldest first", total_desc: "Highest total", total_asc: "Lowest total", status: "Status" };
const CATEGORY: Record<string, string> = { deposit_receipt: "Deposit receipt", final_receipt: "Final receipt", customer_invoice: "Invoice", warranty: "Warranty", other: "Document" };
const attachmentHref = (ref: string, id: string, download = false) => `/account/orders/${encodeURIComponent(ref)}/attachments/${id}${download ? "?download=1" : ""}`;

function Paperclip() {
  return (
    <svg aria-hidden="true" viewBox="0 0 20 20" className="h-3.5 w-3.5 shrink-0" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      <path d="m15.5 9.2-5.6 5.6a3.4 3.4 0 0 1-4.8-4.8l6-6a2.3 2.3 0 0 1 3.3 3.3l-6 6a1.1 1.1 0 0 1-1.6-1.6l5.4-5.4" />
    </svg>
  );
}

/** The files of one order: a button (the number of files) that opens a small popover; no file means a dash. */
export function AttachmentsButton({ row, view }: { row: OrderRowView; view: "table" | "card" }) {
  const count = row.attachments.length;
  if (count === 0) return <span className="text-text-muted" data-testid="no-attachments">—</span>;
  const id = `files-${view}-${row.summary.ref}`;
  return (
    <>
      <button type="button" popoverTarget={id} aria-label={`Receipts and attachments for order ${row.summary.ref}: ${count}`} data-testid="attachments-button" className="btn-glass inline-flex h-9 min-w-[3.25rem] items-center justify-center gap-1.5 rounded-full px-3 text-xs font-semibold text-white">
        <Paperclip />
        <span className="tabular-nums">{count}</span>
      </button>
      <div id={id} popover="auto" role="dialog" aria-label={`Files for order ${row.summary.ref}`} className="m-auto w-[min(26rem,calc(100vw-2rem))] max-w-none bg-transparent p-0 text-white backdrop:bg-black/60" data-testid="attachments-panel">
        <div className="max-h-[85dvh] overflow-y-auto rounded-glass-lg border border-border-strong bg-surface-elevated p-4 sm:p-5">
          <div className="flex items-start justify-between gap-3">
            <h3 className="font-display text-base font-semibold text-white">Receipts and attachments · {row.summary.ref}</h3>
            <button type="button" popoverTarget={id} popoverTargetAction="hide" aria-label="Close" className="btn-glass inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-full">×</button>
          </div>
          <ul className="mt-2 flex flex-col divide-y divide-border/60">
            {row.attachments.map((f) => (
              <li key={f.id} className="flex items-center justify-between gap-3 py-2.5 text-sm">
                <span className="min-w-0">
                  <span className="block truncate font-medium text-white" title={f.file_name}>{f.file_name}</span>
                  <span className="text-xs text-text-muted">{CATEGORY[f.category] ?? "Document"}</span>
                </span>
                <span className="flex shrink-0 gap-3 text-xs font-semibold">
                  <a href={attachmentHref(row.summary.ref, f.id)} target="_blank" rel="noopener noreferrer" className="text-accent hover:underline">View</a>
                  <a href={attachmentHref(row.summary.ref, f.id, true)} download className="text-accent hover:underline">Download</a>
                </span>
              </li>
            ))}
          </ul>
        </div>
      </div>
    </>
  );
}

function pageHref(query: OrdersQuery, page: number): string {
  const p = new URLSearchParams();
  if (query.q) p.set("q", query.q);
  if (query.status) p.set("status", query.status);
  if (query.sort !== "date_desc") p.set("sort", query.sort);
  if (query.size !== 10) p.set("size", String(query.size));
  if (page > 1) p.set("page", String(page));
  const s = p.toString();
  return `/account/orders${s ? `?${s}` : ""}`;
}

export function OrdersTable({ rows, total, pages, page, query, statuses }: { rows: OrderRowView[]; total: number; pages: number; page: number; query: OrdersQuery; statuses: { code: string; label: string }[] }) {
  return (
    <div className="flex flex-col gap-4" data-testid="orders-table-block">
      <form method="get" action="/account/orders" className="glass glass-flat grid grid-cols-1 gap-3 p-3 sm:grid-cols-2 lg:grid-cols-[minmax(0,1.6fr)_1fr_1fr_auto_auto] lg:items-end" role="search" data-testid="orders-filters">
        <label className="flex flex-col gap-1 text-xs text-text-muted">
          Search
          <input name="q" defaultValue={query.q} placeholder="Order number or description" maxLength={80} className="glass-input min-h-[2.5rem] px-3 py-2 text-sm text-white" data-testid="orders-search" />
        </label>
        <label className="flex flex-col gap-1 text-xs text-text-muted">
          Status
          <select name="status" defaultValue={query.status} className="glass-input min-h-[2.5rem] px-2 py-2 text-sm text-white" data-testid="orders-status">
            <option value="">All statuses</option>
            {statuses.map((s) => (
              <option key={s.code} value={s.code}>{s.label}</option>
            ))}
          </select>
        </label>
        <label className="flex flex-col gap-1 text-xs text-text-muted">
          Sort by
          <select name="sort" defaultValue={query.sort} className="glass-input min-h-[2.5rem] px-2 py-2 text-sm text-white" data-testid="orders-sort">
            {ORDER_SORTS.map((s) => (
              <option key={s} value={s}>{SORT_LABEL[s]}</option>
            ))}
          </select>
        </label>
        <label className="flex flex-col gap-1 text-xs text-text-muted">
          Per page
          <select name="size" defaultValue={String(query.size)} className="glass-input min-h-[2.5rem] px-2 py-2 text-sm text-white">
            {PAGE_SIZES.map((n) => (
              <option key={n} value={n}>{n}</option>
            ))}
          </select>
        </label>
        <button type="submit" className="btn-sheen btn-red inline-flex min-h-[2.5rem] items-center justify-center rounded-full px-5 text-sm font-semibold">Apply</button>
      </form>

      {rows.length === 0 ? (
        <div className="glass glass-flat px-5 py-8 text-center text-sm text-text-secondary" data-testid="orders-none">
          No order matches. <Link href="/account/orders" className="text-accent hover:underline">Clear the filters</Link>
        </div>
      ) : (
        <>
          {/* Tablet and desktop: a table */}
          <div className="glass glass-flat hidden overflow-x-auto md:block" data-testid="orders-table">
            <table className="w-full min-w-[56rem] text-left text-sm">
              <thead className="text-xs uppercase tracking-[0.12em] text-text-muted">
                <tr className="border-b border-border">
                  <th scope="col" className="px-4 py-3 font-semibold">Order</th>
                  <th scope="col" className="px-3 py-3 font-semibold">Description</th>
                  <th scope="col" className="px-3 py-3 font-semibold">Date</th>
                  <th scope="col" className="px-3 py-3 text-right font-semibold">Total</th>
                  <th scope="col" className="px-3 py-3 text-right font-semibold">Paid</th>
                  <th scope="col" className="px-3 py-3 text-right font-semibold">Remaining</th>
                  <th scope="col" className="px-3 py-3 font-semibold">Status</th>
                  <th scope="col" className="px-4 py-3 text-right font-semibold">Files</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r.summary.ref} className="border-b border-border/60 last:border-0 hover:bg-white/[0.03]" data-testid="order-row">
                    <td className="px-4 py-3 font-mono">
                      <Link href={r.summary.href} className="font-semibold text-accent hover:underline" data-testid="order-link">{r.summary.ref}</Link>
                    </td>
                    <td className="max-w-[16rem] px-3 py-3 text-text-secondary">
                      <span className="block truncate" title={r.description}>{r.description || "—"}</span>
                      {r.summary.isHistorical ? <span className="text-xs text-text-muted" data-testid="historical-tag">Historical WhatsApp order</span> : null}
                    </td>
                    <td className="whitespace-nowrap px-3 py-3 text-text-secondary">{r.summary.placedOn}</td>
                    <td className="whitespace-nowrap px-3 py-3 text-right tabular-nums text-white">
                      {r.summary.adjusted ? <span className="block text-xs text-text-muted">Total payable</span> : null}
                      {r.summary.netPayable}
                    </td>
                    <td className="whitespace-nowrap px-3 py-3 text-right tabular-nums text-text-secondary">{r.summary.paid}</td>
                    <td className="whitespace-nowrap px-3 py-3 text-right tabular-nums text-text-secondary">
                      {r.summary.balanceDue}
                      {r.summary.depositOutstanding ? <span className="block text-xs text-warning">Deposit still to pay: {r.summary.depositOutstanding}</span> : null}
                    </td>
                    <td className="px-3 py-3">
                      <StatusPill status={r.summary.status} />
                      {!r.summary.isHistorical && r.summary.status.step ? <span className="mt-1 block text-xs text-text-muted">Stage {r.summary.status.step} of {r.summary.status.steps}</span> : null}
                    </td>
                    <td className="px-4 py-3 text-right"><AttachmentsButton row={r} view="table" /></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {/* Phone: one compact card per order, no sideways scrolling */}
          <ul className="flex flex-col gap-3 md:hidden" data-testid="orders-cards">
            {rows.map((r) => (
              <li key={r.summary.ref} className="glass glass-flat flex flex-col gap-2 p-4 text-sm" data-testid="order-card">
                <div className="flex items-start justify-between gap-3">
                  <Link href={r.summary.href} className="font-mono text-base font-semibold text-accent hover:underline">{r.summary.ref}</Link>
                  <StatusPill status={r.summary.status} />
                </div>
                <p className="text-text-secondary">{r.description || "—"}</p>
                {!r.summary.isHistorical && r.summary.status.step ? <p className="text-xs text-text-muted">Stage {r.summary.status.step} of {r.summary.status.steps}</p> : null}
                <p className="text-xs text-text-muted">{r.summary.dateLabel} {r.summary.placedOn}{r.summary.isHistorical ? " · Historical WhatsApp order" : ""}</p>
                <dl className="grid grid-cols-3 gap-2 text-xs">
                  <div><dt className="text-text-muted">{r.summary.adjusted ? "Total payable" : "Total"}</dt><dd className="tabular-nums text-white">{r.summary.netPayable}</dd></div>
                  <div><dt className="text-text-muted">Paid</dt><dd className="tabular-nums text-text-secondary">{r.summary.paid}</dd></div>
                  <div><dt className="text-text-muted">Remaining</dt><dd className="tabular-nums text-text-secondary">{r.summary.balanceDue}</dd></div>
                </dl>
                {r.summary.depositOutstanding ? <p className="text-xs text-warning">Deposit still to pay: {r.summary.depositOutstanding}</p> : null}
                <div className="flex justify-end"><AttachmentsButton row={r} view="card" /></div>
              </li>
            ))}
          </ul>
        </>
      )}

      <nav aria-label="Orders pages" className="flex flex-wrap items-center justify-between gap-3 text-sm text-text-secondary" data-testid="orders-paging">
        <span>{total === 0 ? "No orders" : `${total} ${total === 1 ? "order" : "orders"} · page ${page} of ${pages}`}</span>
        <span className="flex gap-2">
          {page > 1 ? <Link href={pageHref(query, page - 1)} rel="prev" className="btn-glass inline-flex min-h-[2.25rem] items-center rounded-full px-4 text-sm font-semibold">Previous</Link> : null}
          {page < pages ? <Link href={pageHref(query, page + 1)} rel="next" className="btn-glass inline-flex min-h-[2.25rem] items-center rounded-full px-4 text-sm font-semibold">Next</Link> : null}
        </span>
      </nav>
    </div>
  );
}
