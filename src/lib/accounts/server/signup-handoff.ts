import "server-only";
/**
 * The two-device signup (PLAT-0023). The person signs up on the COMPUTER and opens the confirmation link on the PHONE (or any other browser). The phone never receives a session:
 *   1. the link is verified on the server with a throw-away, cookie-less client, so the address is genuinely confirmed and nothing is stored in the phone;
 *   2. the fresh session is sealed to the public key of the computer that started the signup (see handoff-crypto.ts) and stored; the phone keeps only a random approval token in an HttpOnly cookie;
 *   3. the phone must then show the six-digit code the computer displays (so the person is approving THAT browser, not whichever one typed the address); five wrong codes end the attempt;
 *   4. the computer, which holds the secret and the private key in its own cookie, takes the sealed session once, opens it and signs in. No password, no email lookup, no token in any address or poll answer.
 * Anything missing, expired, used or refused ends in the ordinary sign-in page: the address is confirmed and the person signs in normally.
 */
import { randomBytes } from "node:crypto";
import { cookies, headers } from "next/headers";
import { createServerClient } from "@supabase/ssr";
import type { EmailOtpType } from "@supabase/supabase-js";
import { readSupabasePublicConfig } from "@/lib/platform/env";
import { handoffCall, isGatewayConfigured } from "@/lib/staff/gateway";
import { isSecureRequest } from "../shared/cookies";
import { isSecondStepEnforced } from "../shared/second-step";
import { sealSession } from "./handoff-crypto";
import { readSignupContext } from "./signup-context";

export const APPROVE_COOKIE = "m1_approve";
const APPROVE_MAX_AGE = 10 * 60;

/** A cookie-less client: it holds the session of this one call in memory and writes nothing anywhere. */
function throwawayClient() {
  const config = readSupabasePublicConfig(process.env);
  if (!config.ok) return null;
  return createServerClient(config.config.url, config.config.anonKey, { cookies: { getAll: () => [], setAll: () => undefined }, auth: { persistSession: false, autoRefreshToken: false } });
}

/** True when this link should be handed off: the second step is on, the gateway is there, and THIS browser did not start a signup (it holds no continuation secret). */
export async function shouldHandOff(): Promise<boolean> {
  if (!isSecondStepEnforced(process.env) || !isGatewayConfigured()) return false;
  const ctx = await readSignupContext();
  return !ctx?.secret;
}

export type StageResult = "staged" | "ended" | "invalid";

/** Verifies the confirmation link (the address becomes confirmed) and stages its session for the computer. The phone gets an approval cookie and no session. */
export async function stageHandoffFromLink(tokenHash: string, type: EmailOtpType): Promise<StageResult> {
  const client = throwawayClient();
  if (!client) return "invalid";
  const { data, error } = await client.auth.verifyOtp({ type, token_hash: tokenHash });
  if (error || !data.session || !data.user) return "invalid";
  const end = async (): Promise<StageResult> => {
    // This session was never given to anybody: end it, so the link leaves nothing open.
    await client.auth.signOut({ scope: "local" }).catch(() => undefined);
    return "ended";
  };
  try {
    const publicKey = await handoffCall<string>("signup_handoff_key", [data.user.id]);
    if (typeof publicKey !== "string" || publicKey.length < 40) return await end();
    const sealed = sealSession(publicKey, { a: data.session.access_token, r: data.session.refresh_token });
    const token = randomBytes(32).toString("hex");
    if ((await handoffCall<boolean>("stage_signup_handoff", [data.user.id, sealed, token])) !== true) return await end();
    (await cookies()).set(APPROVE_COOKIE, token, { httpOnly: true, secure: isSecureRequest(await headers()), sameSite: "lax", path: "/auth", maxAge: APPROVE_MAX_AGE });
    return "staged";
  } catch {
    return await end();
  }
}

export async function readApproveToken(): Promise<string | null> {
  const v = (await cookies()).get(APPROVE_COOKIE)?.value;
  return v && /^[0-9a-f]{64}$/.test(v) ? v : null;
}
