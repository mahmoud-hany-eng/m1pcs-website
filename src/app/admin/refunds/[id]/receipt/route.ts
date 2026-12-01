/**
 * A refund's receipt (or, while it is pending, its record), as a PDF, for staff with refunds.read. GET only. Anyone else gets the same plain "not found" as for an
 * address that does not exist; the file is never cached or indexed. A refund that was cancelled, failed or corrected has no receipt: nothing was returned.
 */
import { buildRefundReceiptPdf } from "@/lib/platform/refund-pdf";
import { StaffOperationError, StaffPermissionError, StaffUnavailableError } from "@/lib/staff/gateway";
import { getStaffState } from "@/lib/staff/session";
import { isUuid } from "@/lib/staff/validation";

const PRIVATE_HEADERS = {
  "Cache-Control": "private, no-store",
  "X-Content-Type-Options": "nosniff",
  "X-Robots-Tag": "noindex, nofollow",
  "Referrer-Policy": "no-referrer",
  "Cross-Origin-Resource-Policy": "same-origin",
} as const;
const text = (body: string, status: number) => new Response(body, { status, headers: { ...PRIVATE_HEADERS, "Content-Type": "text/plain; charset=utf-8" } });

export async function GET(request: Request, context: { params: Promise<{ id: string }> }): Promise<Response> {
  const { id } = await context.params;
  if (!isUuid(id)) return text("Not found", 404);
  const state = await getStaffState();
  if (state.state === "unavailable") return text("The staff service is not available right now.", 503);
  if (state.state !== "ok" || !state.permissions.has("refunds.read")) return text("Not found", 404);
  try {
    const detail = await state.api.refund(id);
    const r = detail.refund;
    if ((r.status !== "confirmed" && r.status !== "pending") || !detail.order || !detail.customer) return text("Not found", 404);
    const bytes = buildRefundReceiptPdf({
      refundRef: r.refund_ref, orderRef: detail.order.order_ref, customerName: detail.customer.full_name, status: r.status, scope: r.scope, amountMinor: r.amount_minor,
      refundDate: r.refund_date, method: r.method, reference: r.reference, orderAmountMinor: detail.order.net_payable_minor,
    });
    const download = new URL(request.url).searchParams.get("download") === "1";
    return new Response(new Uint8Array(bytes), {
      status: 200,
      headers: {
        ...PRIVATE_HEADERS,
        "Content-Type": "application/pdf",
        "Content-Length": String(bytes.length),
        "Content-Disposition": `${download ? "attachment" : "inline"}; filename="${r.refund_ref}.pdf"`,
      },
    });
  } catch (error) {
    if (error instanceof StaffOperationError || error instanceof StaffPermissionError) return text("Not found", 404);
    if (error instanceof StaffUnavailableError) return text("The staff service is not available right now.", 503);
    return text("Something went wrong.", 500);
  }
}
