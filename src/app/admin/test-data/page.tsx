import Link from "next/link";
import { notFound } from "next/navigation";
import { AdminShell } from "@/components/admin/AdminShell";
import { AdminMissing } from "@/components/admin/Missing";
import { Badge, DataTable, Money, SearchBar, Section } from "@/components/admin/ui";
import { Notice } from "@/components/account/ui";
import { formatWhen } from "@/lib/staff/format";
import { requireStaff } from "@/lib/staff/session";
import { settle } from "@/lib/staff/settle";
import { SYNTHETIC_CLEANUP_PERMISSION, isSyntheticCleanupAvailable } from "@/lib/staff/synthetic-cleanup";
import type { ImportBatchListRow } from "@/lib/staff/historical/types";
import type { CustomerListRow } from "@/lib/staff/types";

export const metadata = { title: "Test data" };

const SEARCH_LIMIT = 25;

const STATUS: Record<ImportBatchListRow["status"], { label: string; tone: "progress" | "done" | "neutral" }> = {
  staged: { label: "Waiting for review", tone: "progress" },
  committed: { label: "Imported", tone: "done" },
  discarded: { label: "Discarded", tone: "neutral" },
};

/**
 * SYNTHETIC DEV ONLY, owner only. The ordinary 404 unless the website's own gate is open (never on Production); nothing on this page changes data. A deletion is
 * always a separate page: the preview, then the typed confirmation.
 */
export default async function TestDataPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const { staff, api, can } = await requireStaff("/admin/test-data");
  if (!isSyntheticCleanupAvailable(process.env)) notFound();
  if (!can(SYNTHETIC_CLEANUP_PERMISSION)) return <AdminMissing active="test-data" email={staff.email} can={can} />;
  const raw = (await searchParams).q;
  const q = (typeof raw === "string" ? raw : "").trim().slice(0, 80);
  const [status, batches] = await Promise.all([settle(() => api.syntheticStatus()), settle(() => api.histListBatches())]);
  const matches = q && can("customers.read") ? await settle(() => api.searchCustomers(q, SEARCH_LIMIT)) : null;
  const ready = status.ok && status.value.enabled;

  return (
    <AdminShell
      active="test-data"
      email={staff.email}
      can={can}
      title="Test data"
      description="Permanently delete synthetic test records from this development database. Always a preview first; nothing here changes data by itself."
      previewLabel={process.env.CUSTOMER_ACCOUNTS_PREVIEW_LABEL?.slice(0, 160) ?? null}
    >
      <Notice tone="error">
        This tool exists only in the synthetic development database. Deleting is permanent: there is no recycle bin. Every deletion shows exactly what it affects, asks you to type a confirmation,
        needs your second factor, and is checked again, under a lock, at the moment you confirm.
      </Notice>
      {!status.ok ? (
        <Notice tone="error">The cleanup tool could not be reached in this database ({status.error}). It may not be installed here. Nothing was changed.</Notice>
      ) : !status.value.enabled ? (
        <Notice tone="info">The cleanup tool is installed but switched off in the database. Nothing can be previewed or deleted until it is switched on.</Notice>
      ) : null}

      <Section title="An import batch">
        <p className="mb-3 text-sm text-text-secondary">
          Removes a whole imported historical batch: its orders, their loyalty awards, and the customer profiles that only this import created. Anything else that is in use stays.
        </p>
        {!batches.ok ? (
          <Notice tone="error">{batches.error} The list could not be loaded.</Notice>
        ) : (
          <DataTable<ImportBatchListRow>
            rows={batches.value}
            rowKey={(b) => b.id}
            empty="There are no imports."
            columns={[
              { key: "when", header: "Prepared", primary: true, cell: (b) => formatWhen(b.created_at) },
              { key: "status", header: "Status", cell: (b) => <Badge tone={STATUS[b.status].tone}>{STATUS[b.status].label}</Badge> },
              { key: "orders", header: "Orders", align: "right", cell: (b) => b.orders },
              { key: "revenue", header: "Revenue", align: "right", cell: (b) => <Money minor={b.revenue_minor} /> },
              {
                key: "go",
                header: "",
                cell: (b) =>
                  ready && b.status === "committed" ? (
                    <Link href={`/admin/test-data/batches/${b.id}`} className="inline-flex min-h-[2.75rem] items-center text-accent hover:underline" data-testid="preview-batch">
                      Preview removal
                    </Link>
                  ) : (
                    <span className="text-text-muted">—</span>
                  ),
              },
            ]}
          />
        )}
      </Section>

      <Section title="One test customer">
        <p className="mb-3 text-sm text-text-secondary">
          Find a customer by name, code, phone or email, then preview what deleting them would affect. A customer created by an import cannot be deleted on its own: remove its batch instead.
        </p>
        <SearchBar action="/admin/test-data" value={q} placeholder="Name, code, phone or email" />
        {matches ? (
          !matches.ok ? (
            <div className="mt-3">
              <Notice tone="error">{matches.error} The search could not be completed.</Notice>
            </div>
          ) : (
            <div className="mt-4">
              <DataTable<CustomerListRow>
                rows={matches.value}
                rowKey={(c) => c.id}
                empty="No customer matches."
                columns={[
                  { key: "name", header: "Customer", primary: true, cell: (c) => c.full_name },
                  { key: "code", header: "Code", cell: (c) => <span className="font-mono text-xs">{c.customer_code}</span> },
                  { key: "orders", header: "Orders", align: "right", cell: (c) => c.order_count },
                  {
                    key: "go",
                    header: "",
                    cell: (c) =>
                      ready ? (
                        <Link href={`/admin/test-data/customers/${c.id}`} className="inline-flex min-h-[2.75rem] items-center text-accent hover:underline" data-testid="preview-customer">
                          Preview deletion
                        </Link>
                      ) : (
                        <span className="text-text-muted">—</span>
                      ),
                  },
                ]}
              />
              {matches.value.length >= SEARCH_LIMIT ? <p className="mt-2 text-xs text-text-muted">Showing the first {SEARCH_LIMIT} matches. Narrow the search.</p> : null}
            </div>
          )
        ) : null}
      </Section>

      <Section title="What permanent deletion means">
        <ul className="list-disc space-y-1.5 pl-5 text-sm text-text-secondary">
          <li>
            <strong className="text-white">Database rows</strong> are deleted for good. Nothing can bring them back through this website. Backups taken by the hosting provider, if the plan keeps any,
            may still hold older copies until they expire.
          </li>
          <li>
            <strong className="text-white">Sign-in accounts</strong> used only by a deleted profile are deleted with their sessions. Staff accounts, and accounts linked to any other profile, are never deleted.
            Sessions already issued stay valid until they expire but belong to no account any more.
          </li>
          <li>
            <strong className="text-white">Stored files</strong>: this project keeps no file outside the database. Receipts and import attachments are rows, and go with their order or import.
          </li>
          <li>
            <strong className="text-white">Audit records</strong> are never edited or removed. Each deletion adds one entry that holds identifiers and counts only: no name, phone number or address.
            Earlier entries about the deleted records stay as they were.
          </li>
          <li>Reports, balances and totals are recomputed from what remains. A deletion is refused, and rolled back, if any of them would stop adding up.</li>
        </ul>
      </Section>
    </AdminShell>
  );
}
