/**
 * A customer's own refund receipt (or, while the refund is only recorded, its record), as a PDF. GET only.
 *
 * Everything comes from the customer's own session and row level security: the order, the refund and the customer's name are read as the signed-in customer, so an order or a
 * refund that is not theirs finds nothing, exactly like an address that does not exist (a plain 404 either way). The document never holds an internal note, a reason or a staff
 * name: the customer's session cannot read them. A refund that was cancelled, failed or corrected is not visible to a customer and has no document. The file is never cached.
 */
import { customerAccountsGate } from "@/lib/accounts/shared/flag";
import { getSession } from "@/lib/accounts/server/session";
import { clientForAccount } from "@/lib/accounts/server/test-view";
import { isOrderRef } from "@/lib/accounts/shared/view-models";
import { buildRefundReceiptPdf } from "@/lib/platform/refund-pdf";

const PRIVATE_HEADERS = {
  "Cache-Control": "private, no-store",
  "X-Content-Type-Options": "nosniff",
  "X-Robots-Tag": "noindex, nofollow",
  "Referrer-Policy": "no-referrer",
  "Cross-Origin-Resource-Policy": "same-origin",
} as const;
const text = (body: string, status: number) => new Response(body, { status, headers: { ...PRIVATE_HEADERS, "Content-Type": "text/plain; charset=utf-8" } });
const REFUND_REF = /^(?:RF-[0-9]{4}-[0-9]{5}|R-[A-Z0-9][A-Z0-9-]*|RU-[0-9]{2}[0-9]{3,})$/;

export async function GET(request: Request, context: { params: Promise<{ ref: string; refundRef: string }> }): Promise<Response> {
  if (!customerAccountsGate(process.env).enabled) return text("Not found", 404);
  const params = await context.params;
  const orderRef = decodeURIComponent(params.ref);
  const refundRef = decodeURIComponent(params.refundRef);
  if (!isOrderRef(orderRef) || !REFUND_REF.test(refundRef)) return text("Not found", 404);

  const session = await getSession();
  if (session.state === "unavailable" || session.state === "not_configured") return text("This is not available right now.", 503);
  if (session.state !== "signed_in") return text("Not found", 404);
  const supabase = await clientForAccount(session.supabase, session.user.id, session.user.email);

  const order = await supabase.from("orders").select("id, order_ref, customer_id, net_payable_minor").eq("order_ref", orderRef).maybeSingle();
  if (order.error) return text("Something went wrong.", 500);
  if (!order.data) return text("Not found", 404);
  const refund = await supabase.from("order_refunds").select("*").eq("order_id", order.data.id).eq("refund_ref", refundRef).maybeSingle();
  if (refund.error) return text("Something went wrong.", 500);
  const r = refund.data;
  if (!r || (r.status !== "confirmed" && r.status !== "pending")) return text("Not found", 404);
  const customer = await supabase.from("customers").select("full_name").eq("id", order.data.customer_id).maybeSingle();
  if (customer.error) return text("Something went wrong.", 500);

  const bytes = buildRefundReceiptPdf({
    refundRef: r.refund_ref,
    orderRef: order.data.order_ref,
    customerName: customer.data?.full_name ?? "Customer",
    status: r.status,
    scope: r.scope,
    amountMinor: r.amount_minor,
    refundDate: r.refund_date,
    method: r.method,
    reference: r.reference,
    orderAmountMinor: order.data.net_payable_minor,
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
}
