import "server-only";
/**
 * What the server remembers about a sign-up in progress, in an HttpOnly cookie of the browser that signed up (PLAT-0022): the address, so "send the link again" needs no typing, the moment the
 * last email was handed over (for the countdown), and the secret of the signup continuation (only its hash is in the database). Nothing here is in an address or readable by page script.
 */
import { cookies, headers } from "next/headers";
import { isSecureRequest } from "../shared/cookies";
import { SIGNUP_CONTEXT_COOKIE } from "../shared/second-step";

export interface SignupContext {
  email: string;
  /** Null when the sign-up could not be continued (an address that already has an account gets the same screen, with no secret). */
  secret: string | null;
  sentAt: number;
}

const DAY = 24 * 60 * 60;

export async function writeSignupContext(ctx: SignupContext): Promise<void> {
  const store = await cookies();
  const secure = isSecureRequest(await headers());
  store.set(SIGNUP_CONTEXT_COOKIE, Buffer.from(JSON.stringify({ e: ctx.email, s: ctx.secret, t: ctx.sentAt }), "utf8").toString("base64url"), {
    httpOnly: true,
    secure,
    sameSite: "lax",
    path: "/",
    maxAge: DAY,
  });
}

export async function readSignupContext(): Promise<SignupContext | null> {
  const raw = (await cookies()).get(SIGNUP_CONTEXT_COOKIE)?.value;
  if (!raw || raw.length > 1024) return null;
  try {
    const v = JSON.parse(Buffer.from(raw, "base64url").toString("utf8")) as { e?: unknown; s?: unknown; t?: unknown };
    if (typeof v.e !== "string" || !v.e.includes("@") || v.e.length > 254 || typeof v.t !== "number") return null;
    const secret = typeof v.s === "string" && /^[0-9a-f]{64}$/.test(v.s) ? v.s : null;
    return { email: v.e, secret, sentAt: v.t };
  } catch {
    return null;
  }
}

export async function clearSignupContext(): Promise<void> {
  (await cookies()).delete(SIGNUP_CONTEXT_COOKIE);
}
