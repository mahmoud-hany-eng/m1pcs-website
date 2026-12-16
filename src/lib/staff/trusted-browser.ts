import "server-only";
/**
 * The staff trusted browser (PLAT-0022). After a genuine authenticator verification a staff member may trust THIS browser for 24 hours, counted once from that verification. The browser keeps a
 * random secret in an HttpOnly cookie ("<record id>.<secret>"); the database keeps only a hash of it, the staff account it belongs to, the fixed deadline, and fingerprints of the password and the
 * authenticators it was made under. A later password sign-in from the browser is BOUND to the record by the database after it checks all of that; the token stays an honest first-level token. Nothing
 * the browser sends (a cookie value, a flag) is a claim of anything: it is only the secret the database compares with its hash.
 */
import { randomBytes } from "node:crypto";
import { cookies, headers } from "next/headers";
import { isSecureRequest } from "@/lib/accounts/shared/cookies";
import { STAFF_TRUST_COOKIE } from "@/lib/accounts/shared/second-step";
import { authCall, type VerifiedAuthSession } from "./gateway";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export async function readTrustCookie(): Promise<{ id: string; secret: string } | null> {
  const raw = (await cookies()).get(STAFF_TRUST_COOKIE)?.value;
  if (!raw || raw.length > 120) return null;
  const [id, secret, extra] = raw.split(".");
  if (extra !== undefined || !id || !secret || !UUID.test(id) || !/^[0-9a-f]{64}$/.test(secret)) return null;
  return { id, secret };
}

export async function clearTrustCookie(): Promise<void> {
  (await cookies()).delete(STAFF_TRUST_COOKIE);
}

async function writeTrustCookie(id: string, secret: string, expiresAt: string): Promise<void> {
  const seconds = Math.floor((new Date(expiresAt).getTime() - Date.now()) / 1000);
  if (!(seconds > 0)) return;
  (await cookies()).set(STAFF_TRUST_COOKIE, `${id}.${secret}`, { httpOnly: true, secure: isSecureRequest(await headers()), sameSite: "lax", path: "/", maxAge: Math.min(seconds, 24 * 60 * 60) });
}

/** After a verified authenticator code: trust this browser (the database refuses unless the verification is fresh and the token is a genuine second-level one). Returns when the trust ends, or null. */
export async function trustThisBrowser(who: VerifiedAuthSession): Promise<string | null> {
  try {
    const existing = await readTrustCookie();
    const secret = randomBytes(32).toString("hex");
    const made = await authCall<{ browser_id: string; expires_at: string }>(who, "trust_browser", [secret, existing?.id ?? null]);
    if (!made?.browser_id || !made.expires_at) return null;
    await writeTrustCookie(made.browser_id, secret, made.expires_at);
    return made.expires_at;
  } catch {
    return null;
  }
}

/** A password-only session on a browser that holds a secret: ask the database to bind it. False for everything else (no cookie, wrong secret, another account, expired, revoked, anything changed). */
export async function bindTrustedBrowser(who: VerifiedAuthSession): Promise<boolean> {
  const cookie = await readTrustCookie();
  if (!cookie) return false;
  try {
    return (await authCall<boolean>(who, "bind_trusted_browser", [cookie.id, cookie.secret])) === true;
  } catch {
    return false;
  }
}
