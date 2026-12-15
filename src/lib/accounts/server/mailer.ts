import "server-only";
/**
 * Sends the security emails through the Resend HTTP API with a SEPARATE, restricted server-side key (RESEND_API_KEY, permission "sending access", ideally limited to the sending domain). It is
 * independent of the SMTP credentials the auth service uses for confirmation and recovery emails, which are not touched. With no key, or on any failure, it THROWS: a code that could not be
 * delivered never grants anything (the caller cancels the code). The message, the address and the key are never logged.
 */
import type { RenderedEmail } from "./email-templates";

export class EmailDeliveryError extends Error {
  constructor() {
    super("the email could not be delivered");
    this.name = "EmailDeliveryError";
  }
}

export interface MailConfig {
  apiKey: string;
  from: string;
  apiUrl: string;
}

export function readMailConfig(env: Readonly<Record<string, string | undefined>> = process.env): MailConfig | null {
  const apiKey = env.RESEND_API_KEY?.trim();
  const from = env.AUTH_EMAIL_FROM?.trim();
  if (!apiKey || !from) return null;
  // The address of the service is fixed; only a test may point it at a local capture server.
  const apiUrl = env.RESEND_API_URL?.trim() || "https://api.resend.com";
  return { apiKey, from, apiUrl };
}

export async function sendSecurityEmail(to: string, message: RenderedEmail, env: Readonly<Record<string, string | undefined>> = process.env): Promise<void> {
  const config = readMailConfig(env);
  if (!config || !to.includes("@")) throw new EmailDeliveryError();
  try {
    const response = await fetch(`${config.apiUrl}/emails`, {
      method: "POST",
      headers: { Authorization: `Bearer ${config.apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({ from: config.from, to: [to], subject: message.subject, html: message.html, text: message.text }),
      signal: AbortSignal.timeout(8000),
      cache: "no-store",
    });
    if (!response.ok) throw new EmailDeliveryError();
  } catch {
    throw new EmailDeliveryError();
  }
}
