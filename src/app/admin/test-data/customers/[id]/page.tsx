import { notFound } from "next/navigation";
import { AdminShell } from "@/components/admin/AdminShell";
import { AdminMissing } from "@/components/admin/Missing";
import { CleanupPreviewView } from "@/components/admin/synthetic-preview";
import { CleanupForm } from "@/components/admin/synthetic-forms";
import { LinkButton, Section } from "@/components/admin/ui";
import { Notice } from "@/components/account/ui";
import { requireStaff } from "@/lib/staff/session";
import { settle } from "@/lib/staff/settle";
import { isUuid } from "@/lib/staff/validation";
import { SYNTHETIC_CLEANUP_PERMISSION, isSyntheticCleanupAvailable } from "@/lib/staff/synthetic-cleanup";

export const metadata = { title: "Delete a test customer" };

/** SYNTHETIC DEV ONLY, owner only. Previews what deleting ONE customer would affect (read only), then offers the typed confirmation. */
export default async function DeleteTestCustomerPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const { staff, api, can } = await requireStaff(`/admin/test-data/customers/${isUuid(id) ? id : ""}`);
  if (!isSyntheticCleanupAvailable(process.env)) notFound();
  if (!isUuid(id) || !can(SYNTHETIC_CLEANUP_PERMISSION)) return <AdminMissing active="test-data" email={staff.email} can={can} />;
  const preview = await settle(() => api.syntheticCustomerPreview(id));
  return (
    <AdminShell
      active="test-data"
      email={staff.email}
      can={can}
      title="Delete a test customer"
      description={preview.ok ? `${preview.value.target.code} · ${preview.value.target.name}` : "Preview"}
      previewLabel={process.env.CUSTOMER_ACCOUNTS_PREVIEW_LABEL?.slice(0, 160) ?? null}
      actions={<LinkButton href="/admin/test-data">Back to test data</LinkButton>}
    >
      {!preview.ok ? (
        <Notice tone="error">
          {/not found/i.test(preview.error) ? "That customer could not be found. It may already have been deleted. Nothing was changed." : preview.error}
        </Notice>
      ) : (
        <>
          <CleanupPreviewView preview={preview.value} />
          <Section title="Delete permanently">
            <CleanupForm
              kind="customer"
              targetId={id}
              fingerprint={preview.value.fingerprint}
              phrase={preview.value.confirm_phrase}
              needsAck={preview.value.needs_ack}
              blocked={!preview.value.can_execute}
              buttonLabel="Permanently delete this customer"
            />
          </Section>
        </>
      )}
    </AdminShell>
  );
}
