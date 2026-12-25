/**
 * A file staff shared on the customer's own order (a receipt, an invoice, a warranty document). GET only; the customer has read and download access and nothing else.
 *
 * Every request asks the database again, as the signed-in customer: the order must be theirs, the file must be active and shared, and the address' order reference must be the file's
 * order. Anything else (another customer's file, a private file, a removed file, a file whose visibility was withdrawn, an order that was moved by a reversed merge) is the same plain 404.
 * The file lives in a private table (no storage URL exists), and it is never cached.
 */
import { customerAccountsGate } from "@/lib/accounts/shared/flag";
import { getSession } from "@/lib/accounts/server/session";
import { clientForAccount } from "@/lib/accounts/server/test-view";
import { isOrderRef } from "@/lib/accounts/shared/view-models";

const PRIVATE_HEADERS = {
  "Cache-Control": "private, no-store, max-age=0",
  "X-Content-Type-Options": "nosniff",
  "X-Robots-Tag": "noindex, nofollow",
  "Referrer-Policy": "no-referrer",
  "Cross-Origin-Resource-Policy": "same-origin",
} as const;
const text = (body: string, status: number) => new Response(body, { status, headers: { ...PRIVATE_HEADERS, "Content-Type": "text/plain; charset=utf-8" } });
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function disposition(fileName: string, download: boolean): string {
  const ascii = fileName.replace(/[^\x20-\x7e]/g, "_").replace(/["\;]/g, "_");
  return `${download ? "attachment" : "inline"}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(fileName)}`;
}

export async function GET(request: Request, context: { params: Promise<{ ref: string; id: string }> }): Promise<Response> {
  if (!customerAccountsGate(process.env).enabled) return text("Not found", 404);
  const params = await context.params;
  const ref = decodeURIComponent(params.ref);
  if (!isOrderRef(ref) || !UUID.test(params.id)) return text("Not found", 404);
  const session = await getSession();
  if (session.state === "unavailable" || session.state === "not_configured") return text("This is not available right now.", 503);
  if (session.state !== "signed_in") return text("Not found", 404);
  const supabase = await clientForAccount(session.supabase, session.user.id, session.user.email);

  const file = await supabase.rpc("my_attachment_download", { p_receipt_id: params.id });
  if (file.error) return text("Something went wrong.", 500);
  const data = file.data;
  if (!data) return text("Not found", 404);
  // the order in the address must be the file's own order
  const order = await supabase.from("orders").select("id").eq("order_ref", ref).maybeSingle();
  if (order.error) return text("Something went wrong.", 500);
  if (!order.data || order.data.id !== data.order_id) return text("Not found", 404);
  const bytes = Buffer.from(data.content_base64, "base64");
  const download = new URL(request.url).searchParams.get("download") === "1";
  return new Response(new Uint8Array(bytes), {
    status: 200,
    headers: { ...PRIVATE_HEADERS, "Content-Type": "application/pdf", "Content-Length": String(bytes.length), "Content-Disposition": disposition(data.file_name, download) },
  });
}
