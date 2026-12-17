import { NextResponse, type NextRequest } from "next/server";
import { redirect } from "next/navigation";
import type { EmailOtpType } from "@supabase/supabase-js";
import { customerAccountsGate } from "@/lib/accounts/shared/flag";
import { continueUrl } from "@/lib/accounts/shared/post-auth";
import { safeNextPath } from "@/lib/accounts/shared/redirect";
import { createSupabaseServerClient } from "@/lib/accounts/server/client";
import { continueNewSignup, openSetupAfterSignup } from "@/lib/accounts/server/signup-continue";
import { shouldHandOff, stageHandoffFromLink } from "@/lib/accounts/server/signup-handoff";
import { isSecondStepEnforced } from "@/lib/accounts/shared/second-step";

/**
 * Where the link in a confirmation or password-recovery email lands. It completes the step on the server, so the session is
 * set in an HttpOnly cookie and never touches script on the page. There is no passwordless sign-in on this site: the only way in is an
 * email address and password, so a "magiclink" token is not accepted here (see ALLOWED_TYPES below).
 *
 * Two link formats are accepted, so it works with either email template in the auth dashboard:
 *   ?token_hash=...&type=...   the recommended template; works on any device the email is opened on
 *   ?code=...                  the default template (PKCE); works only in the browser that asked for it
 *
 * A link that does not work (used, expired or malformed) always ends at the same page with the same message. The
 * `next` address is checked, so this route cannot be used to send someone to another site.
 *
 * A link that works ends at the sign-in router (/auth/continue), which asks the server whether this verified session belongs to staff or to a
 * customer and sends the person to the right dashboard (see src/lib/accounts/shared/post-auth.ts). A recovery link goes to the new-password page
 * and nowhere else.
 */
export const dynamic = "force-dynamic";

// Only the kinds of email this feature sends: account confirmation ("email" is the type the confirmation template in supabase/templates carries,
// "signup" the older name for it) and password recovery. Invitations, address changes and sign-in (magic) links are not offered, so a link of
// those kinds ends at the same "That link did not work" page and creates no session.
const ALLOWED_TYPES: readonly EmailOtpType[] = ["signup", "email", "recovery"];
// A recovery link signs the person in for one purpose and always ends at the same page, whatever `next` says.

function isAllowedType(value: string | null): value is EmailOtpType {
  return value !== null && (ALLOWED_TYPES as readonly string[]).includes(value);
}

/**
 * A confirmation that is not the first signup continuation (an older account, another browser, a used continuation). With the second step on, the confirmation session is only a link session: it
 * cannot open the account, so it is ended (this device only) and the caller sends the person to the sign-in page with a plain message. Without the second step the router decides, as before.
 */
async function endLinkOnlySession(supabase: NonNullable<Awaited<ReturnType<typeof createSupabaseServerClient>>>): Promise<boolean> {
  if (!isSecondStepEnforced(process.env)) return false;
  await supabase.auth.signOut({ scope: "local" });
  return true;
}

export async function GET(request: NextRequest) {
  if (!customerAccountsGate(process.env).enabled) return new NextResponse(null, { status: 404 });

  const { searchParams } = request.nextUrl;
  const next = safeNextPath(searchParams.get("next"), "");
  const tokenHash = searchParams.get("token_hash");
  const type = searchParams.get("type");
  const code = searchParams.get("code");

  const supabase = await createSupabaseServerClient();
  if (!supabase) return redirect("/auth/error?reason=unavailable");

  // A confirmation link opened in a browser that did NOT start a signup (a phone, a mail app's own browser): the address is confirmed here, the session is sealed for the browser that signed up, and
  // this browser is asked for that browser's approval code. It never receives the session. Recovery links never take this road.
  if (tokenHash && isAllowedType(type) && type !== "recovery" && (await shouldHandOff())) {
    const staged = await stageHandoffFromLink(tokenHash, type);
    if (staged === "staged") return redirect("/auth/approve");
    if (staged === "ended") return redirect("/auth/sign-in?reason=confirmed");
    return redirect("/auth/error?reason=link");
  }

  if (tokenHash && isAllowedType(type)) {
    const { error } = await supabase.auth.verifyOtp({ type, token_hash: tokenHash });
    if (!error && type === "recovery") return redirect("/auth/reset-password");
    // A NEW signup confirmed in the browser that signed up goes on to the onboarding choice; anything else signs in the normal way.
    if (!error && (await continueNewSignup(supabase))) {
      if (await openSetupAfterSignup(supabase)) return redirect("/auth/verify/setup");
      return redirect("/auth/welcome");
    }
    if (!error) {
      if (await endLinkOnlySession(supabase)) return redirect("/auth/sign-in?reason=confirmed");
      return redirect(continueUrl(next));
    }
  } else if (code && code.length <= 512) {
    const { error } = await supabase.auth.exchangeCodeForSession(code);
    // The default (PKCE) recovery link carries no type; it is recognised by the reset page it asks to land on.
    if (!error && searchParams.get("next") === "/auth/reset-password") return redirect("/auth/reset-password");
    if (!error && (await continueNewSignup(supabase))) {
      if (await openSetupAfterSignup(supabase)) return redirect("/auth/verify/setup");
      return redirect("/auth/welcome");
    }
    if (!error) {
      if (await endLinkOnlySession(supabase)) return redirect("/auth/sign-in?reason=confirmed");
      return redirect(continueUrl(next));
    }
  }
  return redirect("/auth/error?reason=link");
}
