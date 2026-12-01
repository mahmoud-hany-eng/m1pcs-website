import { randomUUID } from "node:crypto";
import Link from "next/link";
import { AdminShell } from "@/components/admin/AdminShell";
import { AdminMissing } from "@/components/admin/Missing";
import { RefundForm } from "@/components/admin/refund-forms";
import { Section } from "@/components/admin/ui";
import { Notice } from "@/components/account/ui";
import { StaffOperationError } from "@/lib/staff/gateway";
import { requireStaff } from "@/lib/staff/session";
import { isUuid } from "@/lib/staff/validation";

/** Issue a refund on one order. The form shows the order, what was paid, what is already refunded and what can still be, and the database previews every choice. */
export default async function IssueRefundPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const { staff, api, can } = await requireStaff(`/admin/orders/${isUuid(id) ? id : ""}/refund`);
  if (!isUuid(id) || !can("refunds.read")) return <AdminMissing active="orders" email={staff.email} can={can} />;
  let preview;
  try {
    preview = await api.refundPreview(id, "full", [], null);
  } catch (error) {
    if (error instanceof StaffOperationError) return <AdminMissing active="orders" email={staff.email} can={can} />;
    throw error;
  }
  const e = preview.eligibility;
  return (
    <AdminShell
      active="orders"
      email={staff.email}
      can={can}
      title={`Issue refund · ${preview.order.order_ref}`}
      description={`${preview.order.customer_name} · refunds are recorded here; no money is sent by this screen`}
      previewLabel={process.env.CUSTOMER_ACCOUNTS_PREVIEW_LABEL?.slice(0, 160) ?? null}
      actions={
        <Link href={`/admin/orders/${id}`} className="btn-glass inline-flex items-center justify-center rounded-full px-4 py-2 text-sm font-semibold">
          Back to the order
        </Link>
      }
    >
      {!can("refunds.manage") ? (
        <Notice tone="error">Only the owner can record refunds. You can look at this order&apos;s refunds, but not add one.</Notice>
      ) : !e.eligible ? (
        <Section title="This order cannot be refunded">
          <p className="text-sm text-text-secondary" data-testid="refund-ineligible">{e.reason}</p>
        </Section>
      ) : (
        <Section title="Refund details">
          <RefundForm
            orderId={id}
            orderRef={preview.order.order_ref}
            customerName={preview.order.customer_name}
            netPayableMinor={preview.order.net_payable_minor}
            paidMinor={preview.order.amount_paid_minor}
            activeMinor={e.active_minor}
            confirmedMinor={e.confirmed_minor}
            pendingMinor={e.pending_minor}
            remainingMinor={e.remaining_minor}
            refundStatus={e.refund_status}
            revenueEffect={e.revenue_effect === true}
            basis={e.basis}
            items={preview.items}
            idempotencyKey={randomUUID()}
            initialRecovery={preview.recovery ?? null}
          />
        </Section>
      )}
    </AdminShell>
  );
}
