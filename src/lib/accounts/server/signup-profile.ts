import "server-only";
/**
 * The customer profile of a new account (PLAT-0024). The name and the Qatar mobile number are typed into Create account and travel with that signup attempt as the account's own sign-up data
 * (stored by the auth service when the account is created, never written for an address that already has an account). The first time the confirmed customer opens the dashboard, the profile is made
 * from them: the numbers are normalized again here, the contact email is the one the auth service verified, and the database function refuses a second profile for the same account (and serializes
 * two simultaneous calls), so a refresh or a repeated callback can never create two. An account without sign-up data (an older account) gets a profile named from the start of its email address,
 * which the customer can change under My profile.
 */
import type { User } from "@supabase/supabase-js";
import type { AppSupabaseClient } from "./client";
import { normalizeQatarPhone } from "../shared/validation";

function nameFor(user: User): string {
  const meta = user.user_metadata as { full_name?: unknown } | null;
  const typed = typeof meta?.full_name === "string" ? meta.full_name.trim().replace(/\s+/g, " ").slice(0, 120) : "";
  if (typed) return typed;
  const local = (user.email ?? "").split("@")[0].replace(/[._-]+/g, " ").trim().slice(0, 120);
  return local ? local.replace(/\b\w/g, (c) => c.toUpperCase()) : "New customer";
}

/** True when this account now has its own profile (made now, or already there). False when it could not be made (the caller shows a plain "try again"). */
export async function ensureProfileFromSignup(supabase: AppSupabaseClient): Promise<boolean> {
  const { data } = await supabase.auth.getUser();
  const user = data.user;
  if (!user) {
    console.error("[accounts] profile creation skipped (no verified user)");
    return false;
  }
  const meta = user.user_metadata as { phone?: unknown } | null;
  const phone = typeof meta?.phone === "string" ? normalizeQatarPhone(meta.phone) : null;
  const { error } = await supabase.rpc("create_my_customer_profile", { p_full_name: nameFor(user), p_phone: phone ?? undefined, p_email: user.email ?? undefined, p_preferred_language: "en" });
  if (!error || error.code === "23505") return true;
  console.error(`[accounts] profile creation failed (${error.code ?? "no code"})`);
  return false;
}
