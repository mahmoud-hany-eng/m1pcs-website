"use server";
import "server-only";

/**
 * The second factor for staff: an authenticator app (TOTP) through Supabase Auth. Enrolment and verification run on
 * the server with the person's own session; the browser never holds a Supabase client. A session reaches `aal2` only
 * when the auth service accepts the code, and only an `aal2` session is accepted by the staff functions.
 */
import { requireStaffCandidate } from "./session";
import { authCall } from "./gateway";
import { clearTrustCookie, readTrustCookie, trustThisBrowser } from "./trusted-browser";
import { readVerifiedAuth } from "@/lib/accounts/server/second-step";
import { revalidatePath } from "next/cache";
import { isUuid } from "./validation";
import { safeAdminHref, type StaffFormState } from "./form-state";
import { safeNextPath } from "@/lib/accounts/shared/redirect";

const CODE = /^[0-9]{6}$/;
const WRONG_CODE = "That code did not work. Check the time on your phone and try again with the newest code.";
const UNAVAILABLE = "The sign-in service is not available right now. Please try again in a moment.";

/** Only an active staff member may set up or use the second step; anyone else gets the ordinary 404. */
async function signedIn() {
  return requireStaffCandidate("/admin/mfa");
}

/** Creates a new authenticator factor for the signed-in person and returns its QR code once. */
export async function enrolTotpAction(): Promise<StaffFormState> {
  const { supabase } = await signedIn();
  try {
    // A factor that was started and never confirmed would otherwise block a new attempt.
    const existing = await supabase.auth.mfa.listFactors();
    for (const factor of existing.data?.all ?? []) {
      if (factor.factor_type === "totp" && factor.status === "unverified") await supabase.auth.mfa.unenroll({ factorId: factor.id });
    }
    const { data, error } = await supabase.auth.mfa.enroll({ factorType: "totp", friendlyName: `M1 staff ${new Date().toISOString().slice(0, 10)}` });
    if (error || !data) return { status: "error", message: UNAVAILABLE };
    return {
      status: "success",
      message: "Scan the picture with an authenticator app, then enter the 6-digit code it shows.",
      enrol: { factorId: data.id, qr: data.totp.qr_code, setupKey: data.totp.secret },
    };
  } catch {
    return { status: "error", message: UNAVAILABLE };
  }
}

/** Checks a code against the person's factor and, when it is right, upgrades this session to the second level. */
export async function verifyTotpAction(_previous: StaffFormState, formData: FormData): Promise<StaffFormState> {
  const { supabase } = await signedIn();
  const factorId = typeof formData.get("factor_id") === "string" ? String(formData.get("factor_id")) : "";
  const code = typeof formData.get("code") === "string" ? String(formData.get("code")).replace(/\s+/g, "") : "";
  if (!isUuid(factorId)) return { status: "error", message: WRONG_CODE };
  if (!CODE.test(code)) return { status: "error", fieldErrors: { code: "Enter the 6-digit code." } };
  try {
    // The factor must belong to this person: the auth service enforces it, and the code is checked there too.
    const challenge = await supabase.auth.mfa.challenge({ factorId });
    if (challenge.error || !challenge.data) return { status: "error", message: WRONG_CODE };
    const verified = await supabase.auth.mfa.verify({ factorId, challengeId: challenge.data.id, code });
    if (verified.error) return { status: "error", message: WRONG_CODE };
    // "Trust this browser for 24 hours": only now, after the auth service accepted the code. The database re-checks that the verification is this very session's and fresh; the deadline is fixed from now.
    let trustNote = "";
    if (formData.get("trust") === "on") {
      const auth = await readVerifiedAuth(supabase);
      const until = auth ? await trustThisBrowser(auth) : null;
      if (!until) trustNote = " This browser could not be trusted this time.";
    }
    // Back to the admin page the person was heading to (an address inside /admin only, checked here again), otherwise the dashboard.
    const back = safeAdminHref(safeNextPath(formData.get("next"), ""));
    return { status: "success", message: `Verified. Opening the dashboard…${trustNote}`, href: back && back !== "/admin/mfa" ? back : "/admin" };
  } catch {
    return { status: "error", message: UNAVAILABLE };
  }
}

/** "Forget this device": ends the trust of THIS browser at once (the cookie goes too). Sign-in still works as usual; the authenticator is asked for next time. */
export async function forgetThisBrowserAction(): Promise<void> {
  const { supabase, staff, aal, amr } = await signedIn();
  void supabase;
  const cookie = await readTrustCookie();
  if (cookie) await authCall({ userId: staff.userId, sessionId: staff.sessionId, aal, amr }, "forget_browser", [cookie.id]).catch(() => undefined);
  await clearTrustCookie();
  revalidatePath("/admin/security");
}

/** Ends the trust of every browser of this account (for example after a lost device). */
export async function revokeAllMyTrustedBrowsersAction(): Promise<void> {
  const { staff, aal, amr } = await signedIn();
  await authCall({ userId: staff.userId, sessionId: staff.sessionId, aal, amr }, "revoke_my_trusted_browsers", ["revoked"]).catch(() => undefined);
  await clearTrustCookie();
  revalidatePath("/admin/security");
}
