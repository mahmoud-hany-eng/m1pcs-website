/**
 * The daily recurring-expense run (PLAT-0028). One job for every active schedule, called by the platform's scheduler (Vercel Cron, once a day) and by nobody else:
 *   * it does nothing unless it is switched on: RECURRING_EXPENSES_ENABLED must be "true" AND CRON_SECRET must be set. Production has neither until the owner approves it, so a deployed route is inert there;
 *   * the caller must send `Authorization: Bearer <CRON_SECRET>` (the scheduler adds it by itself); the comparison is constant-time, and a wrong or missing secret gets the same bare 401;
 *   * it takes no input at all (no date, no schedule id): it posts what is due today in Qatar, once each, with the scheduled dates, and answers with counts only;
 *   * posting is safe to repeat (the database allows one entry per schedule and date, and advances a schedule only in the transaction that posted it), so a retried or doubled call cannot duplicate.
 * A failure answers 500 with no detail, and nothing was changed.
 */
import { timingSafeEqual } from "node:crypto";
import { isGatewayConfigured, runRecurringExpensesJob } from "@/lib/staff/gateway";

export const dynamic = "force-dynamic";
export const maxDuration = 30;

const HEADERS = { "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff", "X-Robots-Tag": "noindex, nofollow", "Content-Type": "application/json; charset=utf-8" } as const;
const reply = (status: number, body: Record<string, unknown>): Response => new Response(JSON.stringify(body), { status, headers: HEADERS });

/** Constant-time check of the bearer secret. */
function secretMatches(header: string | null, secret: string): boolean {
  const given = Buffer.from(header ?? "");
  const wanted = Buffer.from(`Bearer ${secret}`);
  return given.length === wanted.length && timingSafeEqual(given, wanted);
}

export async function GET(request: Request): Promise<Response> {
  const env = process.env;
  // Not switched on here (or no database connection): the route does not exist as far as any caller can tell.
  if (env.RECURRING_EXPENSES_ENABLED !== "true" || !env.CRON_SECRET || !isGatewayConfigured(env)) return reply(404, { state: "off" });
  if (!secretMatches(request.headers.get("authorization"), env.CRON_SECRET)) return reply(401, { state: "refused" });
  try {
    const result = await runRecurringExpensesJob();
    return reply(200, { state: "ok", ...result });
  } catch {
    return reply(500, { state: "failed" });
  }
}
