/** Shared, secret-free pieces of the sign-up confirmation page (PLAT-0022): the resend answer and the countdown. */

/** The pause the auth service asks for between two confirmation emails to one address. */
export const RESEND_COOLDOWN_SECONDS = 60;

export type ResendState =
  | { status: "idle" }
  /** The link was handed to the mail service; the next one may be asked for after `retryAfter` seconds. */
  | { status: "sent"; message: string; retryAfter: number }
  /** Too soon: the same account must wait `retryAfter` more seconds (this is a pause, not a failure). */
  | { status: "cooldown"; retryAfter: number }
  | { status: "error"; message: string; restart?: boolean };

export const idleResend: ResendState = { status: "idle" };

/**
 * The auth service words its pause as "...you can only request this after 45 seconds." Returns those seconds, or null when the message is about something else. It sometimes says "0 seconds" (the
 * remaining time is not known to it): that is still a pause, and the caller then waits the full pause.
 */
export function parseCooldownSeconds(message: string | null | undefined): number | null {
  const m = /after\s+(\d{1,4})\s+seconds?/i.exec(message ?? "");
  if (!m) return null;
  const n = Number(m[1]);
  return n >= 0 && n <= 3600 ? n : null;
}

/** The seconds to show for a pause the auth service reported (an unknown remainder, "0", means the full pause). */
export const pauseSeconds = (reported: number): number => (reported > 0 ? reported : RESEND_COOLDOWN_SECONDS);

/** 45 -> "00:45", 125 -> "02:05". */
export function formatCountdown(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  return `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
}

/** Seconds still to wait, from the moment the last email was sent. */
export function secondsLeft(sentAtMs: number, nowMs: number = Date.now()): number {
  return Math.max(0, Math.ceil((sentAtMs + RESEND_COOLDOWN_SECONDS * 1000 - nowMs) / 1000));
}

/** The inline message under the email field when the address already has a confirmed account (the owner chose this over a neutral screen). "sign in" is drawn as a link by the form. */
export const DUPLICATE_EMAIL_MESSAGE = "This email is already registered. Please sign in or use a different email address.";
export const normalizeEmailForCompare = (v: string): string => v.trim().toLowerCase();
