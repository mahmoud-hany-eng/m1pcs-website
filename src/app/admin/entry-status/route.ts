/**
 * "Was that cost, cashback or amount saved?" (PLAT-0026). When the answer of an Add Cost save never reaches the screen (a lost connection), the form asks this route whether the entry with
 * the id the form chose exists, and reconciles against that: the database's own state, never a guess. It is READ ONLY (it cannot add or change anything), same-origin POST only, nothing is
 * cached, and only "saved / not saved" comes back. It needs finance access, the same as the costs area itself. The save is never repeated automatically; a later press of Save reuses the
 * same entry id, so the database's own repeat check makes a second save impossible.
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
  if (state.state !== "ok" || !state.permissions.has("finance.read")) return reply(404, { state: "refused" });
  let body: { orderId?: unknown; entryId?: unknown; type?: unknown } = {};
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return reply(400, { state: "refused" });
  }
  const orderId = typeof body.orderId === "string" ? body.orderId : "";
  const entryId = typeof body.entryId === "string" ? body.entryId : "";
  const type = body.type === "cashback" || body.type === "paid_now" ? body.type : "purchase";
  if (!isUuid(orderId) || !isUuid(entryId)) return reply(400, { state: "refused" });
  try {
    const ids =
      type === "cashback"
        ? (await state.api.orderCashback(orderId)).entries.map((e) => e.id)
        : type === "paid_now"
          ? (await state.api.orderPaidNow(orderId)).entries.map((e) => e.id)
          : (await state.api.orderCosts(orderId)).entries.map((e) => e.id);
    return reply(200, { state: ids.includes(entryId) ? "saved" : "absent" });
  } catch (error) {
    if (error instanceof StaffVerifyError) return reply(200, { state: "verify" });
    return reply(error instanceof StaffUnavailableError ? 503 : 500, { state: "unknown" });
  }
}
