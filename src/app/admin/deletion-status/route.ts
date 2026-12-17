/**
 * "Did that deletion happen?" (PLAT-0023). When the answer of a permanent deletion never reaches the screen (a lost connection, a stalled response), the dialog asks this route which of the records it
 * named still exist, and reconciles against that: the database's own state, never a guess. It is READ ONLY and cannot delete or change anything, so asking again is always safe; the deletion itself is
 * never repeated automatically. Owner only (records.delete), same-origin POST only, nothing cached, and only counts come back (no name, no address).
 */
import { cleanSelection } from "@/lib/staff/selection";
import { StaffUnavailableError, StaffVerifyError } from "@/lib/staff/gateway";
import { getStaffState } from "@/lib/staff/session";
import { RECORDS_DELETE_PERMISSION } from "@/lib/staff/synthetic-cleanup";

export const dynamic = "force-dynamic";

const HEADERS = { "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff", "X-Robots-Tag": "noindex, nofollow", "Content-Type": "application/json; charset=utf-8" } as const;
const reply = (status: number, body: Record<string, unknown>): Response => new Response(JSON.stringify(body), { status, headers: HEADERS });

export async function POST(request: Request): Promise<Response> {
  // A cross-site page cannot read this answer, and the cookie is SameSite=Lax, but the origin is checked as well.
  const origin = request.headers.get("origin");
  const host = request.headers.get("x-forwarded-host") ?? request.headers.get("host");
  if (origin && host && new URL(origin).host !== host) return reply(403, { state: "refused" });
  const state = await getStaffState();
  if (state.state === "unavailable") return reply(503, { state: "unknown" });
  if (state.state !== "ok" || !state.permissions.has(RECORDS_DELETE_PERMISSION)) return reply(404, { state: "refused" });
  let body: { customers?: unknown; orders?: unknown } = {};
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return reply(400, { state: "refused" });
  }
  const ids = cleanSelection(body.customers, body.orders);
  if (!ids) return reply(400, { state: "refused" });
  try {
    const found = await state.api.recordsExist(ids.customers, ids.orders);
    const asked = found.customers_asked + found.orders_asked;
    const remaining = found.customers_remaining + found.orders_remaining;
    return reply(200, { state: remaining === 0 ? "deleted" : remaining === asked ? "intact" : "partial", asked, remaining });
  } catch (error) {
    if (error instanceof StaffVerifyError) return reply(200, { state: "verify" });
    return reply(error instanceof StaffUnavailableError ? 503 : 500, { state: "unknown" });
  }
}
