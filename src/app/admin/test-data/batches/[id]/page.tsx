import { notFound } from "next/navigation";
import { AdminShell } from "@/components/admin/AdminShell";
import { AdminMissing } from "@/components/admin/Missing";
import { CleanupPreviewView } from "@/components/admin/synthetic-preview";
import { CleanupForm } from "@/components/admin/synthetic-forms";
import { LinkButton, Section } from "@/components/admin/ui";
import { Notice } from "@/components/account/ui";
import { formatWhen } from "@/lib/staff/format";
import { requireStaff } from "@/lib/staff/session";
import { settle } from "@/lib/staff/settle";
import { isUuid } from "@/lib/staff/validation";
import { SYNTHETIC_CLEANUP_PERMISSION, isSyntheticCleanupAvailable } from "@/lib/staff/synthetic-cleanup";

export const metadata = { title: "Remove an import batch" };

/** SYNTHETIC DEV ONLY, owner only. Previews what removing ONE import batch would affect (read only), then offers the typed confirmation. */
export default async function RemoveImportBatchPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const { staff, api, can } = await requireStaff(`/admin/test-data/batches/${isUuid(id) ? id : ""}`);
  if (!isSyntheticCleanupAvailable(process.env)) notFound();
  if (!isUuid(id) || !can(SYNTHETIC_CLEANUP_PERMISSION)) return <AdminMissing active="test-data" email={staff.email} can={can} />;
  const preview = await settle(() => api.syntheticBatchPreview(id));
  return (
    <AdminShell
      active="test-data"
      email={staff.email}
      can={can}
      title="Remove an import batch"
      description={preview.ok ? `Imported ${formatWhen(preview.value.target.committed_at ?? preview.value.target.created_at)}` : "Preview"}
      previewLabel={process.env.CUSTOMER_ACCOUNTS_PREVIEW_LABEL?.slice(0, 160) ?? null}
      actions={<LinkButton href="/admin/test-data">Back to test data</LinkButton>}
    >
      {!preview.ok ? (
        <Notice tone="error">
          {/not found/i.test(preview.error) ? "That import could not be found. It may already have been removed. Nothing was changed." : preview.error}
        </Notice>
      ) : (
        <>
          <CleanupPreviewView preview={preview.value} />
          <Section title="Delete permanently">
            <CleanupForm
              kind="batch"
              targetId={id}
              fingerprint={preview.value.fingerprint}
              phrase={preview.value.confirm_phrase}
              needsAck={preview.value.needs_ack}
              blocked={!preview.value.can_execute}
              buttonLabel="Permanently delete this import"
            />
          </Section>
        </>
      )}
    </AdminShell>
  );
}
