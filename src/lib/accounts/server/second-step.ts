import "server-only";
/**
 * The server half of the customer second step (PLAT-0021). Everything here works on the VERIFIED session of the request: the token's claims as the auth service signed them, and the
 * database's own record of the authorization. Nothing comes from the browser except the typed code and the Remember me choice, and neither decides access by itself.
 */
import { createHash } from "node:crypto";
import { cookies, headers } from "next/headers";
import { authCall, type VerifiedAuthSession } from "@/lib/staff/gateway";
import { isSecureRequest } from "../shared/cookies";
import { PENDING_COOKIE_SECONDS, PENDING_REMEMBER_COOKIE, SESSION_DEADLINE_COOKIE } from "../shared/second-step";
import type { AppSupabaseClient } from "./client";
import { loginCodeEmail } from "./email-templates";
import { EmailDeliveryError, sendSecurityEmail, type MailFailure } from "./mailer";
import { resolveSiteOrigin } from "../shared/site-url";

export interface AuthStatus {
  verified: boolean;
  method: "email_otp" | "totp" | null;
  remember: boolean | null;
  expires_at: string | null;
  password_authenticated: boolean;
  authenticator_enabled: boolean;
  authorized_factor_id: string | null;
  unrecognized_authenticator: boolean;
  code_sent_at: string | null;
  code_live: boolean;
  enforced: boolean;
}

/** The token of this request, verified by the auth service's signature: the user, the session, the assurance level and the methods used. Null when there is none. */
export async function readVerifiedAuth(supabase: AppSupabaseClient): Promise<VerifiedAuthSession | null> {
  const { data, error } = await supabase.auth.getClaims();
  const c = data?.claims as { sub?: string; session_id?: string; aal?: string; amr?: { method: string; timestamp?: number }[] } | undefined;
  if (error || !c?.sub || !c.session_id) return null;
  return { userId: c.sub, sessionId: c.session_id, aal: c.aal ?? "aal1", amr: Array.isArray(c.amr) ? c.amr : [] };
}

export async function getAuthStatus(supabase: AppSupabaseClient): Promise<AuthStatus | null> {
  const { data, error } = await supabase.rpc("my_auth_status");
  if (error || !data) return null;
  return data as unknown as AuthStatus;
}

/** A one-way hash of the network address (and an optional salt) for the per-address limits; the address itself is never stored. */
export async function clientAddressHash(): Promise<string | null> {
  const h = await headers();
  const ip = (h.get("x-forwarded-for") ?? "").split(",")[0].trim() || h.get("x-real-ip") || "";
  if (!ip) return null;
  return createHash("sha256").update(`${process.env.AUTH_IP_SALT ?? ""}|${ip}`).digest("hex").slice(0, 32);
}

export async function siteOrigin(): Promise<string> {
  const h = await headers();
  return resolveSiteOrigin(process.env, h.get("x-forwarded-host") ?? h.get("host"), h.get("x-forwarded-proto")) ?? "https://monepcs.qa";
}

// The Remember me choice is carried through the second step in an HttpOnly cookie for up to an hour; the e-mail code carries it inside the challenge too.
export async function setPendingRemember(remember: boolean): Promise<void> {
  const store = await cookies();
  const secure = isSecureRequest(await headers());
  if (remember) store.set(PENDING_REMEMBER_COOKIE, "1", { httpOnly: true, secure, sameSite: "lax", path: "/", maxAge: PENDING_COOKIE_SECONDS });
  else store.delete(PENDING_REMEMBER_COOKIE);
}
export async function readPendingRemember(): Promise<boolean> {
  return (await cookies()).get(PENDING_REMEMBER_COOKIE)?.value === "1";
}

/** After the second step: remember the deadline for the cookies, rewrite the session cookies under it, forget the pending choice. */
export async function finishSecondStep(supabase: AppSupabaseClient, expiresAt: string): Promise<void> {
  const store = await cookies();
  const secure = isSecureRequest(await headers());
  const seconds = Math.floor(new Date(expiresAt).getTime() / 1000);
  store.set(SESSION_DEADLINE_COOKIE, String(seconds), { httpOnly: true, secure, sameSite: "lax", path: "/", maxAge: Math.max(1, seconds - Math.floor(Date.now() / 1000)) });
  store.delete(PENDING_REMEMBER_COOKIE);
  // A refresh writes the auth cookies again, now under the deadline cookie above. The session (and its authorization) is the same one.
  await supabase.auth.refreshSession();
}

export type SendCodeResult = { ok: true } | { ok: false; reason: "cooldown" | "limit" | "delivery" | "refused" | "unavailable"; message: string; category?: MailFailure };

/** Issues a code through the server's connection and e-mails it to the account's own address. A failure to deliver cancels the code. */
export async function issueAndEmailCode(supabase: AppSupabaseClient, remember: boolean): Promise<SendCodeResult> {
  const auth = await readVerifiedAuth(supabase);
  if (!auth) return { ok: false, reason: "refused", message: "Please sign in again." };
  let issued: { challenge_id: string; code: string; email: string };
  try {
    issued = await authCall<typeof issued>(auth, "issue_login_code", [remember, await clientAddressHash()]);
  } catch (error) {
    const message = (error as Error).message ?? "";
    if (/wait a minute/.test(message)) return { ok: false, reason: "cooldown", message };
    if ((error as Error).name === "AuthLimitError") return { ok: false, reason: "limit", message };
    if ((error as Error).name === "StaffPermissionError") return { ok: false, reason: "refused", message: "Please sign in again." };
    return { ok: false, reason: "unavailable", message: "We could not send a code just now. Please try again in a moment." };
  }
  try {
    await sendSecurityEmail(issued.email, loginCodeEmail(issued.code, await siteOrigin()));
  } catch (error) {
    if (!(error instanceof EmailDeliveryError)) throw error;
    await authCall(auth, "cancel_login_code", [issued.challenge_id]).catch(() => undefined);
    return { ok: false, reason: "delivery", message: "We could not send the email just now, so nothing was changed. Please try again in a moment.", category: error.category };
  }
  return { ok: true };
}
