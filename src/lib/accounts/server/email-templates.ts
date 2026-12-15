/**
 * The branded security emails (PLAT-0021): the sign-in verification code and the notices about the authenticator. Plain functions, no sending and no secrets, so they can be tested for what
 * they must contain and must not contain. The colours follow the account confirmation email (a dark card, white heading, readable light-grey text, gold accents, a red button), written
 * as inline styles with explicit background colours on every cell so that mail apps that force a dark or light mode keep the text readable.
 */
export interface RenderedEmail {
  subject: string;
  html: string;
  text: string;
}

const esc = (value: string): string => value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

function frame(origin: string, preheader: string, heading: string, body: string): string {
  const site = esc(origin);
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="color-scheme" content="dark light"><meta name="supported-color-schemes" content="dark light"><title>${esc(heading)}</title></head>
<body style="margin:0;padding:0;background:#0b0b0f" bgcolor="#0b0b0f">
<div style="display:none;max-height:0;overflow:hidden;color:#0b0b0f">${esc(preheader)}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" bgcolor="#0b0b0f" style="background:#0b0b0f"><tr><td align="center" bgcolor="#0b0b0f" style="padding:24px 12px;background:#0b0b0f">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" bgcolor="#14141a" style="max-width:560px;background:#14141a;border:1px solid #2a2a33;border-radius:16px;font-family:Segoe UI,Helvetica,Arial,sans-serif;color:#e5e7eb">
<tr><td bgcolor="#14141a" style="padding:28px 32px 8px;background:#14141a"><img src="${site}/logo.png" alt="M1 Gaming PCs" width="120" style="display:block;border:0;max-width:120px;height:auto"></td></tr>
<tr><td bgcolor="#14141a" style="padding:8px 32px 4px;background:#14141a"><h1 style="margin:0;font-size:24px;line-height:30px;color:#ffffff">${esc(heading)}</h1></td></tr>
${body}
<tr><td bgcolor="#14141a" style="padding:16px 32px 28px;background:#14141a;font-size:13px;line-height:20px;color:#9ca3af;border-top:1px solid #2a2a33">We will never ask you for your password or a code by phone, chat or email. Our website: <a href="${site}" style="color:#d4af37;text-decoration:underline">${site.replace(/^https?:\/\//, "")}</a></td></tr>
</table>
<p style="max-width:560px;margin:14px auto 0;font-family:Segoe UI,Helvetica,Arial,sans-serif;font-size:11px;line-height:16px;color:#6b7280;text-align:center">M1 Gaming PCs · monepcs.qa · This is an automatic message, please do not reply.</p>
</td></tr></table></body></html>`;
}

const para = (html: string): string => `<tr><td bgcolor="#14141a" style="padding:12px 32px 12px;background:#14141a;font-size:15px;line-height:24px;color:#d1d5db">${html}</td></tr>`;

/** The six-digit sign-in code. The code appears in the message body only, never in a link, a subject or a preview line. */
export function loginCodeEmail(code: string, origin: string): RenderedEmail {
  if (!/^[0-9]{6}$/.test(code)) throw new RangeError("the verification code must be six digits");
  const digits = `<tr><td align="center" bgcolor="#14141a" style="padding:8px 32px 20px;background:#14141a"><span style="display:inline-block;background:#1c1c24;border:1px solid #d4af37;border-radius:12px;padding:14px 26px;font-family:Consolas,Menlo,monospace;font-size:34px;line-height:40px;letter-spacing:10px;font-weight:700;color:#d4af37">${code}</span></td></tr>`;
  const html = frame(
    origin,
    "Your sign-in verification code.",
    "Verify your sign-in",
    `${para("Use this code to finish signing in to your M1 Gaming PCs account:")}${digits}
${para("<strong style=\"color:#ffffff\">The code expires in 10 minutes</strong> and works once.")}
${para("<span style=\"color:#fca5a5\"><strong>Never share this code</strong></span> with anyone. M1 Gaming PCs will never ask you for it.")}
${para("If you did not try to sign in, ignore this email: nobody can sign in without this code. If you did not expect it, consider changing your password.")}`,
  );
  const text = `Verify your sign-in\n\nYour M1 Gaming PCs verification code: ${code}\n\nIt expires in 10 minutes and works once. Never share this code with anyone.\nIf you did not try to sign in, ignore this email.\n\n${origin}`;
  return { subject: "Your M1 Gaming PCs verification code", html, text };
}

export type SecurityNotice = "authenticator_enabled" | "authenticator_removed" | "authenticator_replaced";
const NOTICES: Record<SecurityNotice, { subject: string; heading: string; line: string }> = {
  authenticator_enabled: { subject: "An authenticator app was added to your M1 Gaming PCs account", heading: "Authenticator app added", line: "An authenticator app was added to your account as a way to verify your sign-in." },
  authenticator_removed: { subject: "An authenticator app was removed from your M1 Gaming PCs account", heading: "Authenticator app removed", line: "The authenticator app was removed from your account. You can still verify your sign-in with a code sent to this email address." },
  authenticator_replaced: { subject: "Your M1 Gaming PCs authenticator app was replaced", heading: "Authenticator app replaced", line: "The authenticator app on your account was replaced with a new one." },
};

/** A notice about a change to the second step. It carries no code, no link and no secret. */
export function securityNoticeEmail(kind: SecurityNotice, origin: string): RenderedEmail {
  const n = NOTICES[kind];
  const html = frame(
    origin,
    n.heading,
    n.heading,
    `${para(esc(n.line))}
${para("If this was you, there is nothing more to do. If it was not, <strong style=\"color:#ffffff\">change your password now</strong> and contact us.")}`,
  );
  return { subject: n.subject, html, text: `${n.heading}\n\n${n.line}\nIf this was not you, change your password now and contact us.\n\n${origin}` };
}
