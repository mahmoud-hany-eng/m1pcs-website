import { Notice } from "@/components/account/ui";
import { Badge, DataTable, KeyValues, Money, Section } from "./ui";
import { minorOf, type CleanupAccountLine, type CleanupCustomerLine, type CleanupOrderLine, type CleanupPreview, type CleanupTableRow } from "@/lib/staff/synthetic-cleanup";

/**
 * What the database says a cleanup would do. Server rendered, read only: every figure is the database's answer to a preview that wrote nothing.
 * Nothing here is computed from a guess: the rows per table, the profiles that stay, the accounts and the blockers are all copied from the answer.
 */
const n = (value: number): string => value.toLocaleString("en-US");

const ACTION_TONE = { delete: "cancelled", keep: "progress", blocked: "cancelled" } as const;
const ACTION_LABEL = { delete: "Deleted", keep: "Stays", blocked: "Blocked" } as const;

export function CleanupPreviewView({ preview }: { preview: CleanupPreview }) {
  const f = preview.financials;
  const deleting = preview.scope.tables.filter((t) => t.rows > 0);
  const totalRows = deleting.reduce((sum, t) => sum + t.rows, 0);
  const deleted = preview.customers.filter((c) => c.action === "delete").length;
  const kept = preview.customers.filter((c) => c.action === "keep").length;
  const accountsDeleted = preview.accounts.filter((a) => a.action === "delete").length;
  const guards = preview.scope.guards;

  return (
    <div className="flex flex-col gap-6" data-testid="cleanup-preview">
      {preview.blockers.length > 0 ? (
        <Section title="Blocked: nothing can be deleted yet">
          <ul className="flex flex-col gap-2" data-testid="cleanup-blockers">
            {preview.blockers.map((b, i) => (
              <li key={`${b.code}-${i}`}>
                <Notice tone="error">{b.message}</Notice>
              </li>
            ))}
          </ul>
        </Section>
      ) : (
        <Notice tone="info">
          The database found nothing that makes this unsafe. This is only a preview: nothing has been changed. When you confirm, it checks everything again, under a lock, and refuses if anything is different.
        </Notice>
      )}

      <Section title="What will be permanently deleted">
        <KeyValues
          items={[
            { label: "Rows", value: `${n(totalRows)} in ${n(deleting.length)} tables` },
            { label: "Orders", value: n(preview.orders_total) },
            { label: "Customer profiles deleted", value: n(deleted) },
            { label: "Customer profiles that stay", value: n(kept) },
            { label: "Sign-in accounts deleted", value: n(accountsDeleted) },
            { label: "Audit entries kept", value: `${n(preview.audit.entries_kept)} (${n(preview.audit.entries_with_typed_text)} contain typed text)` },
          ]}
        />
        <div className="mt-4">
          <DataTable<CleanupTableRow>
            rows={deleting}
            rowKey={(t) => t.table}
            empty="Nothing would be deleted."
            columns={[
              { key: "what", header: "What", primary: true, cell: (t) => t.label },
              { key: "table", header: "Table", hideOnCard: true, cell: (t) => <code className="text-xs text-text-muted">{t.table}</code> },
              { key: "rows", header: "Rows", align: "right", cell: (t) => n(t.rows) },
            ]}
          />
        </div>
      </Section>

      <Section title={preview.kind === "batch" ? "Customer profiles of this import" : "The customer profile"}>
        <DataTable<CleanupCustomerLine>
          rows={preview.customers}
          rowKey={(c) => c.id}
          empty="None."
          columns={[
            { key: "code", header: "Code", primary: true, cell: (c) => <span className="font-mono text-xs">{c.code}</span> },
            { key: "name", header: "Name", cell: (c) => c.name },
            { key: "action", header: "What happens", cell: (c) => <Badge tone={ACTION_TONE[c.action]}>{ACTION_LABEL[c.action]}</Badge> },
            { key: "looks", header: "Looks synthetic", hideOnCard: true, cell: (c) => (c.looks_synthetic ? "Yes" : <span className="text-warning">No</span>) },
            { key: "why", header: "Why", cell: (c) => (c.reasons.length ? c.reasons.join(" ") : "Nothing else uses this profile.") },
          ]}
        />
      </Section>

      <Section title="Sign-in accounts">
        <DataTable<CleanupAccountLine>
          rows={preview.accounts}
          rowKey={(a) => a.user_id}
          empty="No sign-in account is linked to the records above."
          columns={[
            { key: "email", header: "Account", primary: true, cell: (a) => a.email_masked ?? "(no address)" },
            { key: "profile", header: "Profile", hideOnCard: true, cell: (a) => a.customer_code ?? "" },
            { key: "action", header: "What happens", cell: (a) => <Badge tone={ACTION_TONE[a.action]}>{a.action === "delete" ? "Deleted" : a.action === "keep" ? "Kept" : "Blocked"}</Badge> },
            { key: "why", header: "Why", cell: (a) => a.why },
          ]}
        />
        <p className="mt-3 text-xs text-text-muted">Staff accounts and accounts that belong to another profile are never deleted. Only the link to the profile is removed.</p>
      </Section>

      <Section title={preview.orders_total > preview.orders.length ? `Orders (the first ${n(preview.orders.length)} of ${n(preview.orders_total)})` : "Orders"}>
        <DataTable<CleanupOrderLine>
          rows={preview.orders}
          rowKey={(o) => o.order_ref}
          empty="No orders."
          columns={[
            { key: "ref", header: "Order", primary: true, cell: (o) => <span className="font-mono text-xs">{o.order_ref}</span> },
            { key: "customer", header: "Customer", hideOnCard: true, cell: (o) => o.customer_code ?? "" },
            { key: "status", header: "Status", cell: (o) => o.status ?? "completed" },
            { key: "net", header: "Final price", align: "right", cell: (o) => <Money minor={o.net_payable_minor} /> },
          ]}
        />
      </Section>

      <Section title="Money and loyalty points removed">
        <KeyValues
          items={[
            { label: "Reported revenue", value: <Money minor={minorOf(f.recognised_revenue_minor)} /> },
            { label: "Direct costs", value: <Money minor={minorOf(f.direct_cost_minor)} /> },
            { label: "Profit", value: <Money minor={minorOf(f.profit_minor)} /> },
            { label: "Final prices (not cancelled)", value: <Money minor={minorOf(f.net_payable_minor)} /> },
            { label: "Payment records", value: n(f.payment_rows) },
            { label: "Loyalty entries", value: n(f.loyalty_entries) },
            { label: "Points awarded", value: n(f.loyalty_points_awarded) },
            { label: "Points deducted", value: n(f.loyalty_points_deducted) },
          ]}
        />
        {f.payment_rows > 0 ? (
          <p className="mt-3 text-sm text-text-secondary">
            Payments to be deleted: <Money minor={minorOf(f.payments_minor)} /> across {n(f.payment_rows)} payment {f.payment_rows === 1 ? "record" : "records"}.
          </p>
        ) : null}
      </Section>

      <Section title="What does not change">
        <ul className="list-disc space-y-1.5 pl-5 text-sm text-text-secondary">
          <li>Every other customer, order, payment, loyalty entry and balance, and every staff and sign-in account that is not listed above.</li>
          <li>Earlier audit entries. They are kept exactly as they are (identifiers and amounts; typed notes stay as typed). One new entry is added when you delete.</li>
          <li>Files: receipts and import attachments are stored inside the database, so they are deleted with their order or import. No file lives anywhere else.</li>
        </ul>
        {guards.length > 0 ? (
          <details className="mt-4 text-sm text-text-secondary">
            <summary className="cursor-pointer text-white/90">The {n(guards.length)} delete protections that are switched off for the length of the deletion, then back on</summary>
            <ul className="mt-2 grid gap-1 sm:grid-cols-2">
              {guards.map((g) => (
                <li key={`${g.table}.${g.trigger}`} className="font-mono text-xs text-text-muted">
                  {g.table}: {g.trigger}
                </li>
              ))}
            </ul>
          </details>
        ) : null}
      </Section>
    </div>
  );
}
