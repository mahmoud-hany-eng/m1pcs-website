/**
 * The pure rules of the customer second step that both the server and the tests use: the switch, the cookie lifetime limit, the masked address, the code format and the messages.
 * Nothing here talks to a database, reads a request or holds a secret.
 */

/** The application's half of the switch (the database has its own, `customer.second_step_enforced`; both are turned on together, see the release plan). */
export const isSecondStepEnforced = (env: Readonly<Record<string, string | undefined>>): boolean => env.CUSTOMER_SECOND_STEP === "on";

export const SESSION_DEADLINE_COOKIE = "m1_session_until";
export const PENDING_REMEMBER_COOKIE = "m1_remember_pending";
/** The browser that is signing up: the address (for "send the link again") and the secret of its continuation. HttpOnly; never in an address. */
export const SIGNUP_CONTEXT_COOKIE = "m1_signup";
/** The staff trusted-browser cookie: "<record id>.<secret>". HttpOnly, fixed 24-hour life; only a hash of the secret is stored. */
export const STAFF_TRUST_COOKIE = "m1_staff_trust";
/** A password-authenticated session that has not finished the second step keeps its cookies for at most an hour. */
export const PENDING_COOKIE_SECONDS = 60 * 60;
export const MAX_COOKIE_SECONDS = 30 * 24 * 60 * 60;

/**
 * The longest the browser may keep the session cookies, from the server-held deadline (a number of seconds since 1970 written by the server after the second step). The browser's copy
 * of this number decides NOTHING about access (the database does, from its own record): it only stops the cookies from outliving the authorization. A forged number can make the cookies
 * die sooner or linger uselessly; it can never extend a session.
 */
export function sessionCookieCapSeconds(deadlineCookie: string | undefined, enforced: boolean, nowMs: number): number {
  if (deadlineCookie !== undefined && /^[0-9]{9,11}$/.test(deadlineCookie)) {
    const remaining = Math.floor(Number(deadlineCookie) - nowMs / 1000);
    return Math.max(1, Math.min(MAX_COOKIE_SECONDS, remaining));
  }
  return enforced ? PENDING_COOKIE_SECONDS : MAX_COOKIE_SECONDS;
}

/** "ab***@example.com": enough to recognise the address, not enough to learn it. */
export function maskEmail(email: string | null | undefined): string {
  if (!email || !email.includes("@")) return "your email address";
  const [local, domain] = email.split("@");
  const shown = local.slice(0, Math.min(2, Math.max(1, local.length - 1)));
  return `${shown}${"*".repeat(Math.max(3, Math.min(8, local.length - shown.length)))}@${domain}`;
}

/** The six digits as typed or pasted: spaces and dashes are ignored, anything else makes it invalid. Null when it is not exactly six digits. */
export function normalizeCode(raw: unknown): string | null {
  if (typeof raw !== "string" || raw.length > 40) return null;
  const digits = raw.replace(/[\s-]/g, "");
  return /^[0-9]{6}$/.test(digits) ? digits : null;
}

export const CODE_MESSAGES = {
  invalid: "That code is not right. Check the six digits and try again.",
  expired: "That code has expired. Ask for a new one.",
  locked: "Too many wrong tries. Ask for a new code, or try again later.",
  format: "Enter the six-digit code.",
  sent: "We sent a six-digit code to your email address. It works once and expires in 10 minutes.",
  delivery_failed: "We could not send the email just now, so nothing was changed. Please try again in a moment.",
  delivery_unavailable: "Email verification is not available right now, so nothing was sent. Please verify with your authenticator app, or try again later.",
  delivery_rate_limited: "Too many emails are being sent right now, so nothing was sent. Please wait a minute and try again.",
  cooldown: "Please wait a minute before asking for another code.",
  limit: "Too many codes were requested. Please try again later.",
  totp_invalid: "That code is not right. Open your authenticator app and use the current code.",
  totp_limit: "Too many attempts. Please wait a few minutes and try again.",
} as const;

/** The next page after the second step: always the router, which decides staff or customer. */
export const AFTER_SECOND_STEP = "/auth/continue";
