/**
 * "What status does this order have now?" (PLAT-0025). When the answer of a status change never reaches the screen (a lost connection, a stalled response), the form asks this route what
 * the database holds, and reconciles against that instead of guessing or repeating the change. It is READ ONLY (it cannot change anything), same-origin POST only, nothing is cached, and
 * only the order's status comes back. It needs the right to read orders, the same as the order page itself.
 */
import { StaffUnavailableError, StaffVerifyError } from "@/lib/staff/gateway";
import { getStaffState } from "@/lib/staff/session";
import { isUuid } from "@/lib/staff/validation";

export const dynamic = "force-dynamic";

const HEADERS = { "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff", "X-Robots-Tag": "noindex, nofollow", "Content-Type": "application/json; charset=utf-8" } as const;
const reply = (status: number, body: Record<string, unknown>): Response => new Response(JSON.stringify(body), { status, headers: HEADERS });

export async function POST(request: Request): Promise<Response> {
  const origin = request.headers.get("origin");
  const host = request.headers.get("x-forwarded-host") ?? request.headers.get("host");
  if (origin && host && new URL(origin).host !== host) return reply(403, { state: "refused" });
  const state = await getStaffState();
  if (state.state === "unavailable") return reply(503, { state: "unknown" });
  if (state.state !== "ok" || !state.permissions.has("orders.read")) return reply(404, { state: "refused" });
  let orderId = "";
  try {
    const body = (await request.json()) as { orderId?: unknown };
    orderId = typeof body.orderId === "string" ? body.orderId : "";
  } catch {
    return reply(400, { state: "refused" });
  }
  if (!isUuid(orderId)) return reply(400, { state: "refused" });
  try {
    const order = await state.api.getOrder(orderId);
    return reply(200, { state: "ok", status: order.status, label: order.status_label });
  } catch (error) {
    if (error instanceof StaffVerifyError) return reply(200, { state: "verify" });
    return reply(error instanceof StaffUnavailableError ? 503 : 500, { state: "unknown" });
  }
}
