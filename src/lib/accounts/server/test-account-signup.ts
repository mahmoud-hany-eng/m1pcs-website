import "server-only";
/**
 * Creates the website login of a TEST account through the ordinary auth service sign-up (PLAT-0031), so the auth service alone stores the password.
 * A separate client that keeps no cookies: the staff member's own session is never read or replaced. The password is never logged or returned.
 */
import { createServerClient } from "@supabase/ssr";
import { headers } from "next/headers";
import { readSupabasePublicConfig } from "@/lib/platform/env";
import { confirmUrl, resolveSiteOrigin } from "../shared/site-url";

export type TestSignUpResult = { ok: true; userId: string } | { ok: false; reason: "unavailable" | "exists" | "weak_password" | "rate_limited" | "failed" };

export async function signUpTestAccount(email: string, password: string): Promise<TestSignUpResult> {
  const config = readSupabasePublicConfig(process.env);
  if (!config.ok) return { ok: false, reason: "unavailable" };
  const supabase = createServerClient(config.config.url, config.config.anonKey, { cookies: { getAll: () => [], setAll: () => {} } });
  const requestHeaders = await headers();
  const origin = resolveSiteOrigin(process.env, requestHeaders.get("x-forwarded-host") ?? requestHeaders.get("host"), requestHeaders.get("x-forwarded-proto"));
  const { data, error } = await supabase.auth.signUp({ email, password, options: { ...(origin ? { emailRedirectTo: confirmUrl(origin) } : {}), data: { full_name: "Test account" } } });
  if (error) {
    console.error(`[test-accounts] sign-up failed (${error.code ?? error.status ?? "no code"})`);
    if (error.code === "weak_password") return { ok: false, reason: "weak_password" };
    if (error.status === 429) return { ok: false, reason: "rate_limited" };
    return { ok: false, reason: "failed" };
  }
  // For an address that already has an account the service answers with a decoy that has no identity.
  if (!data.user || (data.user.identities && data.user.identities.length === 0)) return { ok: false, reason: "exists" };
  return { ok: true, userId: data.user.id };
}
