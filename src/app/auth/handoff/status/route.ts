import { NextResponse } from "next/server";
import { customerAccountsGate } from "@/lib/accounts/shared/flag";
import { readSignupContext } from "@/lib/accounts/server/signup-context";
import { handoffCall, isGatewayConfigured } from "@/lib/staff/gateway";

/**
 * "Has the other device approved?" (PLAT-0023). Private to ONE signup attempt: the answer is decided by the secret in this browser's own HttpOnly cookie, never by an address, an id or a query, and it
 * is one word. No email, no token, no session is ever in the answer; nothing is cached; and a browser without the cookie is simply told "none". The page stops asking on any final word, when the tab is closed, and after a
 * fixed time. Read only: it changes nothing.
 */
export const dynamic = "force-dynamic";

const HEADERS = { "Cache-Control": "private, no-store", "X-Robots-Tag": "noindex, nofollow", "Referrer-Policy": "no-referrer" } as const;
const WORDS = new Set(["waiting", "confirmed", "approved", "expired", "used", "none"]);

export async function GET(): Promise<NextResponse> {
  if (!customerAccountsGate(process.env).enabled) return new NextResponse(null, { status: 404 });
  const ctx = await readSignupContext();
  if (!ctx?.secret || !ctx.key || !isGatewayConfigured()) return NextResponse.json({ state: "none" }, { headers: HEADERS });
  const word = await handoffCall<string>("signup_handoff_status", [ctx.secret]);
  return NextResponse.json({ state: typeof word === "string" && WORDS.has(word) ? word : "none" }, { headers: HEADERS });
}
