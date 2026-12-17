"use server";

/**
 * Server Actions for the customer account forms. Each one:
 *  - answers 404 when the feature flag is off, so an old form post cannot reach a disabled feature;
 *  - validates its input on the server, whatever the browser did;
 *  - reads the signed-in user from the verified session, never from the form (there is no customer-id field anywhere);
 *  - returns fixed messages that cannot be used to learn whether an address, a customer or a claim code exists.
 *
 * Server Actions are POST only and Next.js checks the request origin against the host, which is the CSRF defence.
 */
import type { FormState } from "../shared/form-state";
import type { SecurityState } from "../shared/security-state";
import { headers, cookies } from "next/headers";
import { notFound, redirect } from "next/navigation";
import { authFailureMessage, classifyAuthError, type AuthFailure } from "../shared/auth-errors";
import { CLAIM_FAILED_MESSAGE, normalizeClaimCode } from "../shared/claim-code";
import { customerAccountsGate } from "../shared/flag";
import { continueUrl } from "../shared/post-auth";
import { safeNextPath, signInUrl } from "../shared/redirect";
import { confirmUrl, resolveSiteOrigin } from "../shared/site-url";
import { parseEmailOnly, parseNewPassword, parseProfile, parseSignIn, parseSignUp, STAFF_PASSWORD_MIN_LENGTH } from "../shared/validation";
import { createSupabaseServerClient, type AppSupabaseClient } from "./client";
import { requireCustomerContext, requireLinkedCustomer, requireSignedIn } from "./guard";
import { isSecondStepEnforced, PENDING_REMEMBER_COOKIE, SESSION_DEADLINE_COOKIE, CODE_MESSAGES, normalizeCode } from "../shared/second-step";
import { getAuthStatus, issueAndEmailCode, setPendingRemember, clientAddressHash, finishSecondStep, readPendingRemember, readVerifiedAuth, siteOrigin } from "./second-step";
import { getStaffState } from "@/lib/staff/session";
import { AuthLimitError, authCall, handoffCall, isGatewayConfigured, signupCall, signupStatus } from "@/lib/staff/gateway";
import { randomBytes, randomInt } from "node:crypto";
import { DUPLICATE_EMAIL_MESSAGE, parseCooldownSeconds, pauseSeconds, RESEND_COOLDOWN_SECONDS, secondsLeft, type ResendState } from "../shared/signup";
import { clearSignupContext, readSignupContext, writeSignupContext } from "./signup-context";
import { newHandoffKeys, openSession } from "./handoff-crypto";
import { readApproveToken } from "./signup-handoff";
import { continueNewSignup, openSetupAfterSignup } from "./signup-continue";
import { createServerClient } from "@supabase/ssr";
import { revalidatePath } from "next/cache";
import { readSupabasePublicConfig } from "@/lib/platform/env";
import { securityNoticeEmail, type SecurityNotice } from "./email-templates";
import { aftermathMessage, runAftermath, succeedsWithin, type Aftermath } from "../shared/security-outcome";
import { EmailDeliveryError, sendSecurityEmail } from "./mailer";

/** The sign-up could not check, reliably, whether this address already has an account. Never presented as "already registered". */
const LOOKUP_RETRY_MESSAGE = "We could not check this email address just now. Please try again in a moment.";

function assertEnabled(): void {
  if (!customerAccountsGate(process.env).enabled) notFound();
}

async function emailLinkTarget(next?: string): Promise<string | undefined> {
  const requestHeaders = await headers();
  const origin = resolveSiteOrigin(process.env, requestHeaders.get("x-forwarded-host") ?? requestHeaders.get("host"), requestHeaders.get("x-forwarded-proto"));
  return origin ? confirmUrl(origin, next) : undefined;
}

function failureState(failure: AuthFailure): FormState {
  return { status: "error", message: authFailureMessage(failure) };
}

function logFailure(step: string, error: { code?: string | null; status?: number | null } | null): void {
  // The step and the error code only: never the address, the password or the response body.
  console.error(`[accounts] ${step} failed (${error?.code ?? error?.status ?? "no code"})`);
}

// ---------------------------------------------------------------------------------------------------------------
// Sign up, sign in, sign out
// ---------------------------------------------------------------------------------------------------------------

export async function signUpAction(_previous: FormState, formData: FormData): Promise<FormState> {
  assertEnabled();
  const parsed = parseSignUp(formData);
  if (!parsed.ok) return { status: "error", fieldErrors: parsed.errors };
  const supabase = await createSupabaseServerClient();
  if (!supabase) return failureState("unavailable");
  const { email, password } = parsed.value;
  const redirectTo = await emailLinkTarget();
  const duplicate: FormState = { status: "error", fieldErrors: { email: DUPLICATE_EMAIL_MESSAGE } };

  // 1. The trusted server-side check (PLAT-0022-B): rate limited first, then the actual authentication account status. The auth service hides it on purpose, so its own answer is never the only evidence.
  let known: "new" | "unconfirmed" | "confirmed" | "unknown" = "unknown";
  if (isGatewayConfigured()) {
    const found = await signupStatus(email, await clientAddressHash());
    if (found.status === "limited") return failureState("rate_limited");
    if (found.status === "invalid") return { status: "error", fieldErrors: { email: "Enter a valid email address." } };
    if (found.status !== "unavailable") known = found.status;
  }
  if (known === "confirmed") return duplicate;
  // 2. An address that started registration but never confirmed: the link is sent again. The password typed now is NOT used (a repeated sign-up must not replace the credentials of an account).
  if (known === "unconfirmed") return resendForUnconfirmed(supabase, email, redirectTo);

  const { data, error } = await supabase.auth.signUp({ email, password, options: redirectTo ? { emailRedirectTo: redirectTo } : undefined });
  const alreadyThere = error?.code === "user_already_exists" || (!error && !data?.session && (data?.user?.identities?.length ?? 1) === 0);
  if (error && !alreadyThere) {
    const failure = classifyAuthError(error);
    logFailure("sign-up", error);
    return failureState(["weak_password", "rate_limited", "signups_closed", "unavailable"].includes(failure) ? failure : "unknown");
  }
  if (alreadyThere) {
    // The auth service said so in so many words (user_already_exists): that is reliable. The obfuscated answer (no identities) is not: it fits a confirmed AND an unconfirmed account, so "already
    // registered" is only shown with the trusted status. A lookup that cannot be answered (the gateway is not configured, is unavailable, or says something else) never becomes "already
    // registered": the person is asked to try again.
    if (error?.code === "user_already_exists") return duplicate;
    const again = isGatewayConfigured() ? await signupStatus(email, null) : ({ status: "unavailable" } as const);
    if (again.status === "confirmed") return duplicate;
    if (again.status === "unconfirmed") return resendForUnconfirmed(supabase, email, redirectTo);
    if (again.status === "limited") return failureState("rate_limited");
    return { status: "error", message: LOOKUP_RETRY_MESSAGE };
  }
  // A sign-up that is signed in at once (no confirmation step) goes through the same router as every other sign-in.
  if (data?.session) redirect(continueUrl());
  // Remember the sign-up in this browser (HttpOnly cookie): the address for "send the link again", the moment the email went out, and the secret of the signup continuation (only its hash reaches the database).
  let secret: string | null = null;
  let key: string | null = null;
  let code: string | null = null;
  if (data?.user?.id && isSecondStepEnforced(process.env) && isGatewayConfigured()) {
    const candidate = randomBytes(32).toString("hex");
    if (await signupCall(data.user.id, candidate)) {
      secret = candidate;
      // The handoff to another device (PLAT-0023): a key pair (the private half stays in this browser's cookie), and a six-digit code this page shows and the other device must type.
      const keys = newHandoffKeys();
      const approval = String(randomInt(0, 1_000_000)).padStart(6, "0");
      if ((await handoffCall<boolean>("set_signup_handoff", [data.user.id, candidate, keys.publicKey, approval])) === true) {
        key = keys.privateKey;
        code = approval;
      }
    }
  }
  await writeSignupContext({ email, secret, sentAt: Date.now(), key, code });
  redirect("/auth/check-email");
}

/** The confirmation link again for an address that never completed registration; the cooldown of the auth service becomes the countdown on the next page. */
async function resendForUnconfirmed(supabase: AppSupabaseClient, email: string, redirectTo: string | undefined): Promise<FormState> {
  const previous = await readSignupContext();
  const { error } = await supabase.auth.resend({ type: "signup", email, options: redirectTo ? { emailRedirectTo: redirectTo } : undefined });
  let sentAt = Date.now();
  if (error) {
    // Only what the auth service really said: its own pause becomes the real countdown, a rate limit and an outage are said as such, and ANY other failure is an error. Nothing falls through to
    // "Check your email" unless an email really went out, and no countdown is ever made up.
    const pause = parseCooldownSeconds(error.message);
    if (pause !== null) sentAt = Date.now() - (RESEND_COOLDOWN_SECONDS - pauseSeconds(pause)) * 1000;
    else {
      const failure = classifyAuthError(error);
      logFailure("resend", error);
      return failureState(failure === "rate_limited" || failure === "unavailable" ? failure : "unknown");
    }
  }
  // The secret of an earlier sign-up from this same browser stays valid (the continuation is never replaced by a repeated attempt).
  const same = previous && previous.email === email ? previous : null;
  await writeSignupContext({ email, secret: same?.secret ?? null, sentAt, key: same?.key ?? null, code: same?.code ?? null });
  redirect("/auth/check-email");
}

export async function signInAction(_previous: FormState, formData: FormData): Promise<FormState> {
  assertEnabled();
  const parsed = parseSignIn(formData);
  if (!parsed.ok) return { status: "error", fieldErrors: parsed.errors };
  const next = safeNextPath(formData.get("next"), "");
  const supabase = await createSupabaseServerClient();
  if (!supabase) return failureState("unavailable");

  const { error } = await supabase.auth.signInWithPassword(parsed.value);
  if (error) {
    const failure = classifyAuthError(error);
    if (failure === "unknown") logFailure("sign-in", error);
    return failureState(["invalid_credentials", "email_not_confirmed", "rate_limited", "unavailable"].includes(failure) ? failure : "unknown");
  }
  // PLAT-0021: a customer's password is only the first step. Staff keep their own second step (the authenticator, on /admin/mfa) and are routed exactly as before.
  if (isSecondStepEnforced(process.env)) {
    const remember = formData.get("remember") === "on";
    await setPendingRemember(remember);
    const staff = await getStaffState();
    if (staff.state === "not_staff" || staff.state === "disabled") {
      // The customer always chooses how to verify; nothing is sent until they choose email.
      redirect("/auth/verify");
    }
  }
  // One router for every kind of person: it asks the server whether this verified session belongs to active staff (-> the second step, then
  // /admin) or to a customer (-> /account). The form never says which, and the same wrong-password message is shown for every account.
  redirect(continueUrl(next));
}

/** Sends the confirmation email again. The answer is the same whether or not the address has an account. */
export async function resendConfirmationAction(_previous: FormState, formData: FormData): Promise<FormState> {
  assertEnabled();
  const parsed = parseEmailOnly(formData);
  if (!parsed.ok) return { status: "error", fieldErrors: parsed.errors };
  const supabase = await createSupabaseServerClient();
  if (!supabase) return failureState("unavailable");

  const redirectTo = await emailLinkTarget();
  const { error } = await supabase.auth.resend({
    type: "signup",
    email: parsed.value.email,
    options: redirectTo ? { emailRedirectTo: redirectTo } : undefined,
  });
  if (error) {
    // A failure is never reported as "we have sent the link again".
    const failure = classifyAuthError(error);
    logFailure("resend-confirmation", error);
    return failureState(failure === "rate_limited" || failure === "unavailable" ? failure : "unknown");
  }
  return { status: "success", message: "If that address is waiting for confirmation, we have sent the link again." };
}

/**
 * "Send the link again" on the check-your-email page: the address comes from the cookie of the browser that signed up, never from the form. A pause the auth service asks for comes back as a
 * countdown; every other answer is the same neutral one, so the page cannot be used to find out whether an address has an account.
 */
export async function resendSignupLinkAction(_previous: ResendState, _formData: FormData): Promise<ResendState> {
  assertEnabled();
  void _formData;
  const ctx = await readSignupContext();
  if (!ctx) return { status: "error", message: "We could not find your sign-up in this browser. Please start again.", restart: true };
  const wait = secondsLeft(ctx.sentAt);
  if (wait > 0) return { status: "cooldown", retryAfter: wait };
  const supabase = await createSupabaseServerClient();
  if (!supabase) return { status: "error", message: authFailureMessage("unavailable") };
  const redirectTo = await emailLinkTarget();
  const { error } = await supabase.auth.resend({ type: "signup", email: ctx.email, options: redirectTo ? { emailRedirectTo: redirectTo } : undefined });
  if (error) {
    const pause = parseCooldownSeconds(error.message);
    if (pause !== null) {
      // The auth service's own pause: remember it so a reload shows the same countdown.
      const wait = pauseSeconds(pause);
      await writeSignupContext({ ...ctx, sentAt: Date.now() - (RESEND_COOLDOWN_SECONDS - wait) * 1000 });
      return { status: "cooldown", retryAfter: wait };
    }
    const failure = classifyAuthError(error);
    logFailure("resend-link", error);
    // Whatever else went wrong, no email was sent: never "sent", never a made-up countdown, and the moment of the last real email stays as it was.
    return { status: "error", message: authFailureMessage(failure === "rate_limited" || failure === "unavailable" ? failure : "unknown") };
  }
  await writeSignupContext({ ...ctx, sentAt: Date.now() });
  return { status: "sent", message: "If your address is waiting for confirmation, we have sent the link again.", retryAfter: RESEND_COOLDOWN_SECONDS };
}

/**
 * Starts a password reset. The answer is the same whether or not the address has an account, so this form cannot be used
 * to find out who has one. The link in the email signs the person in for the reset only: it lands on /auth/confirm, which
 * sends a recovery link to the new-password page and nowhere else.
 */
export async function requestPasswordResetAction(_previous: FormState, formData: FormData): Promise<FormState> {
  assertEnabled();
  const parsed = parseEmailOnly(formData);
  if (!parsed.ok) return { status: "error", fieldErrors: parsed.errors };
  const supabase = await createSupabaseServerClient();
  if (!supabase) return failureState("unavailable");

  const redirectTo = await emailLinkTarget("/auth/reset-password");
  const { error } = await supabase.auth.resetPasswordForEmail(parsed.value.email, redirectTo ? { redirectTo } : undefined);
  if (error) {
    const failure = classifyAuthError(error);
    if (failure === "rate_limited" || failure === "unavailable") return failureState(failure);
  }
  return { status: "success", message: "If that address has an account, we have sent a link to choose a new password. It works once and expires soon." };
}

/**
 * Sets a new password for the person who opened a recovery link (or who is signed in). The person is identified by the
 * verified session, never by anything in the form. Other sign-ins of the account are ended, so a stolen session does not
 * survive a password change.
 */
export async function updatePasswordAction(_previous: FormState, formData: FormData): Promise<FormState> {
  assertEnabled();
  const supabase = await createSupabaseServerClient();
  if (!supabase) return failureState("unavailable");
  const { data: current } = await supabase.auth.getUser();
  if (!current.user) return failureState("session_expired");
  // Staff and the owner keep the stricter minimum on this route. (The auth service itself has one project-wide minimum; see AUTH_SESSION_SECURITY.md.) If the staff check cannot be made, the stricter rule applies.
  const staff = await getStaffState();
  const parsed = parseNewPassword(formData, staff.state === "not_staff" || staff.state === "disabled" ? undefined : STAFF_PASSWORD_MIN_LENGTH);
  if (!parsed.ok) return { status: "error", fieldErrors: parsed.errors };

  const { error } = await supabase.auth.updateUser({ password: parsed.value.password });
  if (error) {
    const failure = classifyAuthError(error);
    if (failure === "unknown") logFailure("update password", error);
    return failureState(["weak_password", "same_password", "session_expired", "rate_limited", "unavailable"].includes(failure) ? failure : "unknown");
  }
  if (isSecondStepEnforced(process.env)) {
    // A recovery session is for choosing a password only. Every sign-in of the account ends (this one too), and the customer signs in again with the password and the second step.
    const all = await supabase.auth.signOut({ scope: "global" });
    if (all.error) logFailure("end all sessions", all.error);
    const store = await cookies();
    store.delete(SESSION_DEADLINE_COOKIE);
    store.delete(PENDING_REMEMBER_COOKIE);
    return { status: "success", message: "Your password has been changed. Please sign in again with your new password.", then: "sign_in" };
  }
  const others = await supabase.auth.signOut({ scope: "others" });
  if (others.error) logFailure("end other sessions", others.error);
  return { status: "success", message: "Your password has been changed. Taking you to your account…", then: "account" };
}

export async function signOutAction(): Promise<void> {
  assertEnabled();
  const supabase = await createSupabaseServerClient();
  if (supabase) {
    const { error } = await supabase.auth.signOut();
    if (error) logFailure("sign-out", error);
  }
  const store = await cookies();
  store.delete(SESSION_DEADLINE_COOKIE);
  store.delete(PENDING_REMEMBER_COOKIE);
  redirect("/auth/sign-in?reason=signed_out");
}

// ---------------------------------------------------------------------------------------------------------------
// Profile and claiming
// ---------------------------------------------------------------------------------------------------------------

/** Creates a NEW customer profile for this account. It never attaches the account to an existing customer. */
export async function createProfileAction(_previous: FormState, formData: FormData): Promise<FormState> {
  const { user, supabase, customer } = await requireCustomerContext("/account");
  if (customer) return { status: "success", message: "Your profile is already set up. Taking you to your account…", then: "account" };
  const parsed = parseProfile(formData);
  if (!parsed.ok) return { status: "error", fieldErrors: parsed.errors };

  const { error } = await supabase.rpc("create_my_customer_profile", {
    p_full_name: parsed.value.full_name,
    p_phone: parsed.value.phone,
    // The contact email is the one the auth service verified, never a value typed into the form.
    p_email: user.email,
    p_preferred_language: parsed.value.preferred_language,
  });
  if (error) {
    if (error.code === "23505") return { status: "success", message: "Your profile is already set up. Taking you to your account…", then: "account" };
    logFailure("create profile", error);
    return failureState("unknown");
  }
  // Returned, not redirect()ed: the form follows it with one ordinary navigation. A server-action redirect between
  // two pages of the same layout sometimes failed to move the browser in Next 15.5 (see the architecture notes), which
  // left the old form on screen although the profile had been created.
  return { status: "success", message: "Your profile is ready. Taking you to your account…", then: "welcome" };
}

export async function updateProfileAction(_previous: FormState, formData: FormData): Promise<FormState> {
  const { supabase, customer } = await requireLinkedCustomer("/account/profile");
  const parsed = parseProfile(formData);
  if (!parsed.ok) return { status: "error", fieldErrors: parsed.errors };

  // The customer id comes from the verified session's own link, never from the form. The database also only lets a
  // customer change their own contact columns.
  const { data, error } = await supabase
    .from("customers")
    .update({
      full_name: parsed.value.full_name,
      phone: parsed.value.phone,
      preferred_language: parsed.value.preferred_language,
      delivery_address: parsed.value.delivery_address,
      marketing_consent: parsed.value.marketing_consent,
    })
    .eq("id", customer.id)
    .select("id");
  if (error || !data || data.length === 0) {
    logFailure("update profile", error);
    return failureState("unknown");
  }
  return { status: "success", message: "Your details have been saved." };
}

/**
 * Joins an existing customer record, for example a WhatsApp-managed one, to this account using a one-time code that
 * staff issued. The database does the work and the protection: the code is stored only as a hash, expires, works
 * once, and after five failures in an hour every attempt is refused. This action reports every failure with the same
 * sentence, so it reveals nothing about which customers or codes exist.
 */
export async function claimAction(_previous: FormState, formData: FormData): Promise<FormState> {
  const { supabase } = await requireCustomerContext("/account/claim");
  // An account that already has a profile may link another earlier record: a customer who created a profile before they
  // knew about their WhatsApp orders must not be locked out of them. Each link needs its own staff-issued, single-use code;
  // nothing is ever linked or merged by matching an email address or a phone number.

  const code = normalizeClaimCode(formData.get("code"));
  if (!code) return { status: "error", message: CLAIM_FAILED_MESSAGE };

  const { data, error } = await supabase.rpc("claim_customer_profile", { p_code: code });
  if (error) logFailure("claim", error);
  // One failure path and one sentence: an unexpected error looks the same as a wrong code.
  if (error || !data) return { status: "error", message: CLAIM_FAILED_MESSAGE };
  return { status: "success", message: "Your earlier orders are now linked. Taking you to your account…", then: "linked" };
}

// ---------------------------------------------------------------------------------------------------------------
// The customer second step and the Security page (PLAT-0021)
// ---------------------------------------------------------------------------------------------------------------

function assertOn(): void {
  if (!customerAccountsGate(process.env).enabled || !isSecondStepEnforced(process.env)) notFound();
}

/** The signed-in, password-authenticated session that has not finished the second step; anything else leaves the page. */
async function pendingSession() {
  assertOn();
  const supabase = await createSupabaseServerClient();
  if (!supabase) redirect("/auth/sign-in");
  const status = await getAuthStatus(supabase);
  if (!status) redirect("/auth/sign-in?reason=required");
  if (!status.password_authenticated) redirect("/auth/sign-in?reason=password_required");
  if (status.verified) redirect("/auth/continue");
  return { supabase, status };
}

/** The choice of the e-mail on the method page ("from" = method) and "send a new code" on the e-mail page: the only places the e-mail is sent. "then=setup" carries the first-time authenticator journey. */
export async function sendEmailCodeAction(_previous: FormState, formData: FormData): Promise<FormState> {
  assertEnabled();
  const setup = formData.get("then") === "setup";
  const fromMethodPage = formData.get("from") === "method";
  const { supabase, status } = await pendingSession();
  // Choosing the method again while a code is already live (the customer went back): go on to the code page without sending another one.
  if (fromMethodPage && status.code_live) {
    if (setup) redirect("/auth/verify/email?then=setup");
    redirect("/auth/verify/email");
  }
  const sent = await issueAndEmailCode(supabase, await readPendingRemember());
  if (!sent.ok) {
    if (sent.reason === "refused") redirect("/auth/sign-in?reason=required");
    if (sent.reason === "delivery") {
      return { status: "error", message: sent.category === "missing_config" ? CODE_MESSAGES.delivery_unavailable : sent.category === "rate_limited" ? CODE_MESSAGES.delivery_rate_limited : CODE_MESSAGES.delivery_failed };
    }
    return { status: "error", message: sent.reason === "cooldown" ? CODE_MESSAGES.cooldown : sent.reason === "limit" ? CODE_MESSAGES.limit : sent.message };
  }
  if (setup) redirect("/auth/verify/email?then=setup");
  redirect("/auth/verify/email");
}

export async function verifyEmailCodeAction(_previous: FormState, formData: FormData): Promise<FormState> {
  assertEnabled();
  const { supabase } = await pendingSession();
  const code = normalizeCode(formData.get("code"));
  if (!code) return { status: "error", fieldErrors: { code: CODE_MESSAGES.format } };
  const { data, error } = await supabase.rpc("verify_login_code", { p_code: code });
  if (error) {
    // 42501: the token is not a password sign-in (or the session is gone): start again
    if (error.code === "42501") redirect("/auth/sign-in?reason=required");
    return { status: "error", message: "We could not check the code just now. Nothing was changed. Please try again." };
  }
  const result = data as { ok: boolean; reason?: "invalid" | "expired" | "locked"; expires_at?: string; already?: boolean };
  if (!result.ok) return { status: "error", fieldErrors: { code: CODE_MESSAGES[result.reason ?? "invalid"] } };
  const status = await getAuthStatus(supabase);
  if (status?.expires_at) await finishSecondStep(supabase, status.expires_at);
  // First-time authenticator journey: the e-mail code proved the address; the setup page asks for the password again before it shows the QR code.
  if (formData.get("then") === "setup" && !status?.authenticator_enabled) {
    // The password sign-in plus this e-mail code open a short window (this session only) in which the authenticator can be added without typing the password again.
    const auth = await readVerifiedAuth(supabase);
    if (auth) await authCall(auth, "open_first_enrollment").catch(() => undefined);
    redirect("/auth/verify/setup");
  }
  redirect("/auth/continue");
}

export async function verifyAuthenticatorAction(_previous: FormState, formData: FormData): Promise<FormState> {
  assertEnabled();
  const { supabase, status } = await pendingSession();
  if (!status.authenticator_enabled) redirect("/auth/verify");
  const code = normalizeCode(formData.get("code"));
  if (!code) return { status: "error", fieldErrors: { code: CODE_MESSAGES.format } };
  const auth = await readVerifiedAuth(supabase);
  if (!auth) redirect("/auth/sign-in?reason=required");
  const ip = await clientAddressHash();
  try {
    await authCall(auth, "check_totp_allowed", [ip]);
  } catch (error) {
    if (error instanceof AuthLimitError) return { status: "error", message: CODE_MESSAGES.totp_limit };
    return { status: "error", message: "We could not check the code just now. Nothing was changed. Please try again." };
  }
  // Only the authenticator set up through the Security page counts; the database names it.
  if (!status.authorized_factor_id) redirect("/auth/verify");
  // The challenge is opened here, on the server, for the authorized factor; its id is what the database later checks (and spends) as the proof of this very verification.
  const opened = await supabase.auth.mfa.challenge({ factorId: status.authorized_factor_id });
  if (opened.error || !opened.data) return { status: "error", message: "We could not check the code just now. Nothing was changed. Please try again." };
  const challengeId = opened.data.id;
  // Ownership is fixed BEFORE the code is checked: the database records that this challenge belongs to this customer, this session and this authorized factor. If that fails, the code is never sent
  // to the auth service, so a challenge that someone else registered first can never be verified by this person's code.
  try {
    await authCall(auth, "register_challenge", [challengeId]);
  } catch {
    return { status: "error", message: "We could not check the code just now. Nothing was changed. Please try again." };
  }
  const { error } = await supabase.auth.mfa.verify({ factorId: status.authorized_factor_id, challengeId, code });
  if (error) {
    await authCall(auth, "record_totp_failure", [ip]).catch(() => undefined);
    return { status: "error", fieldErrors: { code: CODE_MESSAGES.totp_invalid } };
  }
  // The auth service has verified the authenticator for this very session (the token is now aal2). The database checks that itself before recording the authorization.
  const { data, error: completeError } = await supabase.rpc("complete_totp_login", { p_challenge: challengeId, p_remember: await readPendingRemember() });
  if (completeError) return { status: "error", message: "We could not finish signing you in. Nothing was changed. Please sign in again." };
  const expires = (data as { expires_at?: string } | null)?.expires_at;
  if (expires) await finishSecondStep(supabase, expires);
  redirect("/auth/continue");
}

/** "Back to sign in": ends this sign-in completely, so nothing about it can be resumed. */
export async function cancelSecondStepAction(): Promise<void> {
  assertEnabled();
  const supabase = await createSupabaseServerClient();
  if (supabase) await supabase.auth.signOut();
  const store = await cookies();
  store.delete(SESSION_DEADLINE_COOKIE);
  store.delete(PENDING_REMEMBER_COOKIE);
  redirect("/auth/sign-in");
}



const GENERIC = "We could not do that just now. Nothing was changed. Please try again.";

async function verifiedContext() {
  if (!customerAccountsGate(process.env).enabled || !isSecondStepEnforced(process.env)) notFound();
  const { user, supabase } = await requireSignedIn("/account/security");
  const auth = await readVerifiedAuth(supabase);
  if (!auth) redirect("/auth/sign-in?reason=required");
  return { user, supabase, auth };
}

/** The aftermath of a change to the second step: the other devices signed out, their authorization revoked, the notice emailed. Reports what really happened (see security-outcome.ts). */
async function securityAftermath(supabase: AppSupabaseClient, email: string | null, kind: SecurityNotice, change: string, factorRecordRevoked?: boolean): Promise<SecurityState> {
  const outcome: Aftermath = await runAftermath({
    signOutOthers: () => supabase.auth.signOut({ scope: "others" }),
    revokeAuthorization: async () => supabase.rpc("revoke_my_other_sessions"),
    sendNotice: async () => {
      if (!email) throw new EmailDeliveryError();
      await sendSecurityEmail(email, securityNoticeEmail(kind, await siteOrigin()));
    },
  });
  if (factorRecordRevoked !== undefined) outcome.factorRecordRevoked = factorRecordRevoked;
  if (!outcome.othersSignedOut || !outcome.notified || outcome.factorRecordRevoked === false) logFailure(`security change aftermath (other devices ${outcome.othersSignedOut}, notice ${outcome.notified}, factor record ${outcome.factorRecordRevoked ?? "n/a"})`, null);
  return { status: "success", message: aftermathMessage(change, outcome).message };
}

/** The password typed again. It is checked by the auth service with a throwaway client (no cookies, no session kept), and the server records, in the database, that it was just checked. */
export async function confirmPasswordAction(_previous: SecurityState, formData: FormData): Promise<SecurityState> {
  assertEnabled();
  const { user, auth } = await verifiedContext();
  const password = formData.get("password");
  if (typeof password !== "string" || password.length === 0 || password.length > 1024 || !user.email) return { status: "error", message: "Enter your password.", field: "password" };
  const config = readSupabasePublicConfig(process.env);
  if (!config.ok) return { status: "error", message: GENERIC };
  // A throwaway client with no cookie jar: the password check leaves no session behind in the browser.
  const probe = createServerClient(config.config.url, config.config.anonKey, { cookies: { getAll: () => [], setAll: () => undefined }, auth: { persistSession: false, autoRefreshToken: false } });
  const { error } = await probe.auth.signInWithPassword({ email: user.email, password });
  if (error) return { status: "error", message: error.status === 429 ? "Too many attempts. Please wait a few minutes." : "That password is not right.", field: "password" };
  await probe.auth.signOut({ scope: "local" });
  try {
    await authCall(auth, "mark_reauth");
  } catch {
    return { status: "error", message: GENERIC };
  }
  revalidatePath("/account/security");
  revalidatePath("/auth/verify/setup");
  return { status: "success", message: "Password confirmed. You can change your security settings for the next 10 minutes." };
}

async function freshOrMessage(auth: Awaited<ReturnType<typeof verifiedContext>>["auth"]): Promise<SecurityState | null> {
  try {
    // A password confirmed in the last 10 minutes, or the first-enrolment window opened by the sign-in journey (see admin.auth_enroll_allowed): the database decides, and checks again itself.
    if (await authCall<boolean>(auth, "enroll_allowed")) return null;
  } catch {
    return { status: "error", message: GENERIC };
  }
  return { status: "error", message: "For your security, confirm your password again first.", field: "password" };
}

/** Creates the authenticator factor (not yet active) and returns the QR code and the manual key for the person who is setting it up. */
export async function startAuthenticatorSetupAction(_previous: SecurityState, _formData: FormData): Promise<SecurityState> {
  assertEnabled();
  void _formData;
  const { supabase, auth } = await verifiedContext();
  const stale = await freshOrMessage(auth);
  if (stale) return stale;
  const status = await getAuthStatus(supabase);
  if (status?.authenticator_enabled) return { status: "error", message: "An authenticator app is already set up. Remove it first to set up another." };
  if (status?.unrecognized_authenticator) return { status: "error", message: "An authenticator that was not set up on this page is on your account, so it cannot be used to sign in. Contact us to have it removed." };
  // An earlier attempt that was never finished is discarded, so abandoned setups do not pile up (an unverified factor never grants anything).
  const { data: factors } = await supabase.auth.mfa.listFactors();
  for (const f of factors?.all ?? []) if (f.factor_type === "totp" && f.status === "unverified") await supabase.auth.mfa.unenroll({ factorId: f.id });
  const { data, error } = await supabase.auth.mfa.enroll({ factorType: "totp", friendlyName: `Authenticator ${new Date().toISOString().slice(0, 10)}`, issuer: "M1 Gaming PCs" });
  if (error || !data) return { status: "error", message: GENERIC };
  // The factor counts for sign-in only if it is begun HERE, by this verified session after the password was confirmed, and activated by the same session after its first code.
  try {
    await authCall(auth, "begin_factor", [data.id]);
  } catch {
    await supabase.auth.mfa.unenroll({ factorId: data.id });
    return { status: "error", message: GENERIC };
  }
  return { status: "enroll", factorId: data.id, qr: data.totp.qr_code, secret: data.totp.secret };
}

/** The first code from the app: only now is the authenticator switched on. */
export async function confirmAuthenticatorSetupAction(_previous: SecurityState, formData: FormData): Promise<SecurityState> {
  assertEnabled();
  const { user, supabase, auth } = await verifiedContext();
  const stale = await freshOrMessage(auth);
  if (stale) return stale;
  const code = normalizeCode(formData.get("code"));
  const factorId = formData.get("factor_id");
  if (!code || typeof factorId !== "string" || !/^[0-9a-f-]{36}$/i.test(factorId)) return { status: "error", message: CODE_MESSAGES.format, field: "code" };
  try {
    await authCall(auth, "check_totp_allowed", [null]);
  } catch (error) {
    return { status: "error", message: error instanceof AuthLimitError ? CODE_MESSAGES.totp_limit : GENERIC };
  }
  // The factor must belong to this account and still be unverified (the auth service enforces both; the list is this account's own).
  const { data: factors } = await supabase.auth.mfa.listFactors();
  if (!factors?.all?.some((f) => f.id === factorId && f.status === "unverified")) return { status: "error", message: GENERIC };
  const { error } = await supabase.auth.mfa.challengeAndVerify({ factorId, code });
  if (error) {
    await authCall(auth, "record_totp_failure", [null]).catch(() => undefined);
    return { status: "error", message: CODE_MESSAGES.totp_invalid, field: "code" };
  }
  // The auth service has verified it; now the database activates it for sign-in, only if it was begun through this page by this session. If that is refused, the factor is removed again.
  try {
    await authCall(auth, "authorize_factor", [factorId]);
  } catch {
    await supabase.auth.mfa.unenroll({ factorId });
    return { status: "error", message: "We could not turn the authenticator app on. Nothing was changed. Please start again." };
  }
  revalidatePath("/account/security");
  const finished = await securityAftermath(supabase, user.email, "authenticator_enabled", "Your authenticator app is set up.");
  // Set up from the sign-in journey: the customer is already verified, so the router takes them on to the dashboard.
  if (formData.get("finish") === "account") {
    const auth = await readVerifiedAuth(supabase);
    if (auth) await authCall(auth, "finish_onboarding").catch(() => undefined);
    redirect("/auth/continue");
  }
  return finished;
}

/** Removing it needs the password again AND a current code from the app (the auth service allows a verified factor to be removed only from a session that used it). */
export async function removeAuthenticatorAction(_previous: SecurityState, formData: FormData): Promise<SecurityState> {
  assertEnabled();
  const { user, supabase, auth } = await verifiedContext();
  const stale = await freshOrMessage(auth);
  if (stale) return stale;
  const code = normalizeCode(formData.get("code"));
  if (!code) return { status: "error", message: CODE_MESSAGES.format, field: "code" };
  try {
    await authCall(auth, "check_totp_allowed", [null]);
  } catch (error) {
    return { status: "error", message: error instanceof AuthLimitError ? CODE_MESSAGES.totp_limit : GENERIC };
  }
  const status = await getAuthStatus(supabase);
  const { data: factors } = await supabase.auth.mfa.listFactors();
  const factor = factors?.totp?.find((f) => f.status === "verified" && (!status?.authorized_factor_id || f.id === status.authorized_factor_id));
  if (!factor) return { status: "error", message: "No authenticator app is set up." };
  const verified = await supabase.auth.mfa.challengeAndVerify({ factorId: factor.id, code });
  if (verified.error) {
    await authCall(auth, "record_totp_failure", [null]).catch(() => undefined);
    return { status: "error", message: CODE_MESSAGES.totp_invalid, field: "code" };
  }
  const { error } = await supabase.auth.mfa.unenroll({ factorId: factor.id });
  if (error) return { status: "error", message: GENERIC };
  // The factor is gone; the database ends its authorization and the sign-ins that used it. A failure is retried once and then reported, never hidden: the removed factor cannot sign anyone in
  // (the auth service no longer has it), and the aftermath below still ends the authorization of every other sign-in, but the user is told when the record could not be closed.
  const recordRevoked = await succeedsWithin(() => authCall(auth, "revoke_factor", [factor.id]));
  revalidatePath("/account/security");
  return securityAftermath(supabase, user.email, "authenticator_removed", "Your authenticator app was removed.", recordRevoked);
}

// ---------------------------------------------------------------------------------------------------------------
// First sign-in after a new signup (PLAT-0022): "Secure your account"
// ---------------------------------------------------------------------------------------------------------------

/** "Yes, set it up": the signup session opens the first-enrolment window (no e-mail code, no password: the confirmation itself was the proof) and the setup page shows the QR code at once. */
export async function startOnboardingSetupAction(): Promise<void> {
  assertOn();
  const { supabase } = await requireSignedIn("/auth/welcome");
  const auth = await readVerifiedAuth(supabase);
  if (!auth) redirect("/auth/sign-in?reason=required");
  try {
    if (!(await authCall<boolean>(auth, "onboarding_pending"))) redirect("/auth/continue");
    await authCall(auth, "open_first_enrollment");
  } catch (error) {
    // a redirect is how the framework leaves an action: let it through (it carries a digest that starts with NEXT_REDIRECT)
    if (String((error as { digest?: unknown } | null)?.digest ?? "").startsWith("NEXT_REDIRECT")) throw error;
    redirect("/auth/continue");
  }
  redirect("/auth/verify/setup");
}

/** "No, I'll do it later": the first authenticated session simply goes on to the dashboard; the authenticator can be added from Account, then Security. */
export async function skipOnboardingAction(): Promise<void> {
  assertOn();
  const { supabase } = await requireSignedIn("/auth/welcome");
  const auth = await readVerifiedAuth(supabase);
  if (auth) await authCall(auth, "finish_onboarding").catch(() => undefined);
  redirect("/auth/continue");
}

// ---------------------------------------------------------------------------------------------------------------
// The two-device signup (PLAT-0023). See signup-handoff.ts for the whole story.
// ---------------------------------------------------------------------------------------------------------------
export type ApproveState = { status: "idle" } | { status: "error"; message: string; ended?: boolean } | { status: "approved" };

/** The other device (the phone) types the six-digit code the computer shows. Only the holder of this phone's approval cookie can ask, and five wrong codes end the attempt. */
export async function approveSignupHandoffAction(_previous: ApproveState, formData: FormData): Promise<ApproveState> {
  assertEnabled();
  const token = await readApproveToken();
  const code = String(formData.get("code") ?? "").replace(/\s+/g, "");
  if (!token) return { status: "error", message: "This approval is no longer available. Sign in on your computer with your email and password.", ended: true };
  if (!/^[0-9]{6}$/.test(code)) return { status: "error", message: "Enter the six digits shown on your computer." };
  const result = await handoffCall<string>("approve_signup_handoff", [token, code]);
  // The approval cookie is left to expire by itself (10 minutes): clearing it here would re-render the page into "nothing to approve" and replace this very answer. Once approved, the database
  // refuses any second use of it.
  if (result === "approved") return { status: "approved" };
  if (result === "wrong") return { status: "error", message: "That code does not match the one on your computer. Check it and try again." };
  return {
    status: "error",
    ended: true,
    message: result === "locked" ? "Too many wrong codes, so this approval was ended. Your email is confirmed: sign in on your computer with your email and password." : "This approval has expired. Your email is confirmed: sign in on your computer with your email and password.",
  };
}

/** The computer, after the approval: takes the sealed session once, opens it with its own private key, signs in and goes straight to the authenticator setup. Anything else ends at the ordinary sign-in. */
export async function completeSignupHandoffAction(): Promise<void> {
  assertEnabled();
  const ctx = await readSignupContext();
  if (!ctx?.secret || !ctx.key || !isGatewayConfigured() || !isSecondStepEnforced(process.env)) redirect(signInUrl("confirmed"));
  const sealed = await handoffCall<string>("take_signup_handoff", [ctx.secret]);
  const payload = typeof sealed === "string" ? openSession(ctx.key, sealed) : null;
  const secret = ctx.secret;
  await clearSignupContext();
  if (!payload) redirect(signInUrl("confirmed"));
  const supabase = await createSupabaseServerClient();
  if (!supabase) redirect(signInUrl("confirmed"));
  const { error } = await supabase.auth.setSession({ access_token: payload.a, refresh_token: payload.r });
  if (error || !(await continueNewSignup(supabase, secret))) {
    await supabase.auth.signOut({ scope: "local" }).catch(() => undefined);
    redirect(signInUrl("confirmed"));
  }
  if (await openSetupAfterSignup(supabase)) redirect("/auth/verify/setup");
  redirect("/auth/welcome");
}
