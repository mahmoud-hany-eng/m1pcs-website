import "server-only";
/**
 * Sends the security emails through the Resend HTTP API with a SEPARATE, restricted server-side key (RESEND_API_KEY, permission "sending access", ideally limited to the sending domain). It is
 * independent of the SMTP credentials the auth service uses for confirmation and recovery emails, which are not touched. With no key, or on any failure, it THROWS: a code that could not be
 * delivered never grants anything (the caller cancels the code). The message, the address and the key are never logged; a failure is logged as a category with the HTTP status (PLAT-0021-B).
 */
import type { RenderedEmail } from "./email-templates";

/** What went wrong, in terms that name no secret, address or message: the category is what an operator needs to find the cause. */
export type MailFailure = "missing_config" | "rejected" | "rate_limited" | "provider_unavailable" | "network" | "timeout";

export class EmailDeliveryError extends Error {
  readonly category: MailFailure;
  constructor(category: MailFailure = "network") {
    super("the email could not be delivered");
    this.name = "EmailDeliveryError";
    this.category = category;
  }
}

export interface MailConfig {
  apiKey: string;
  from: string;
  apiUrl: string;
}

/** The names of the settings that are missing (never their values). */
export function missingMailSettings(env: Readonly<Record<string, string | undefined>> = process.env): string[] {
  return [["RESEND_API_KEY", env.RESEND_API_KEY], ["AUTH_EMAIL_FROM", env.AUTH_EMAIL_FROM]].filter(([, v]) => !v?.trim()).map(([k]) => k as string);
}

export function readMailConfig(env: Readonly<Record<string, string | undefined>> = process.env): MailConfig | null {
  const apiKey = env.RESEND_API_KEY?.trim();
  const from = env.AUTH_EMAIL_FROM?.trim();
  if (!apiKey || !from) return null;
  // The address of the service is fixed; only a test may point it at a local capture server.
  const apiUrl = env.RESEND_API_URL?.trim() || "https://api.resend.com";
  return { apiKey, from, apiUrl };
}

const SAFE_TOKEN = /^[A-Za-z0-9_.:-]{1,64}$/;
const safe = (v: string | null | undefined): string | null => (v && SAFE_TOKEN.test(v) ? v : null);

/**
 * One line for the operator's log: the outcome, the HTTP status, the provider's own error NAME (for example "invalid_api_key", "validation_error") and a request or message identifier when
 * the provider returned one. Never the recipient, the message, a code, a key, a header or a response body.
 */
export function mailLogLine(outcome: "accepted" | MailFailure, status: number | null, providerError: string | null, requestId: string | null): string {
  return `[mailer] ${outcome === "accepted" ? "provider accepted" : `send failed (${outcome})`} status=${status ?? "none"} provider_error=${providerError ?? "none"} id=${requestId ?? "none"}`;
}

export function classifyMailStatus(status: number): MailFailure {
  if (status === 429) return "rate_limited";
  if (status >= 500) return "provider_unavailable";
  return "rejected";
}

export async function sendSecurityEmail(to: string, message: RenderedEmail, env: Readonly<Record<string, string | undefined>> = process.env): Promise<void> {
  const config = readMailConfig(env);
  if (!config || !to.includes("@")) {
    console.error(`[mailer] send failed (missing_config) missing=${missingMailSettings(env).join(",") || "none"}`);
    throw new EmailDeliveryError("missing_config");
  }
  let response: Response;
  try {
    response = await fetch(`${config.apiUrl}/emails`, {
      method: "POST",
      headers: { Authorization: `Bearer ${config.apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({ from: config.from, to: [to], subject: message.subject, html: message.html, text: message.text }),
      signal: AbortSignal.timeout(8000),
      cache: "no-store",
    });
  } catch (error) {
    const category: MailFailure = (error as Error)?.name === "TimeoutError" || (error as Error)?.name === "AbortError" ? "timeout" : "network";
    console.error(mailLogLine(category, null, safe((error as { code?: string; cause?: { code?: string } })?.cause?.code ?? (error as { code?: string })?.code), null));
    throw new EmailDeliveryError(category);
  }
  let providerError: string | null = null;
  let providerId: string | null = null;
  try {
    const body = (await response.json()) as { id?: unknown; name?: unknown };
    providerId = typeof body.id === "string" ? safe(body.id) : null;
    providerError = typeof body.name === "string" ? safe(body.name) : null;
  } catch {
    // no readable body: the status alone is logged
  }
  const requestId = providerId ?? safe(response.headers.get("x-request-id"));
  if (!response.ok) {
    const category = classifyMailStatus(response.status);
    console.error(mailLogLine(category, response.status, providerError, requestId));
    throw new EmailDeliveryError(category);
  }
  console.info(mailLogLine("accepted", response.status, null, requestId));
}
