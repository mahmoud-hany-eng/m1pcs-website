/**
 * The branded security emails (PLAT-0021): the sign-in verification code and the notices about the authenticator. Plain functions, no sending and no secrets, so they can be tested for what
 * they must contain and must not contain. The look follows the account confirmation email (dark card, logo, white heading, light-grey text, gold accents), written
 * as inline styles with explicit backgrounds on every cell so that mail apps that force a dark or light mode keep the text readable.
 */
export interface RenderedEmail {
  subject: string;
  html: string;
  text: string;
}

const esc = (value: string): string => value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** The public website and its logo: always the live site, never the deployment that sends the message (a protected Preview's images cannot be loaded by a mail app). */
export const PUBLIC_SITE = "https://monepcs.qa";
export const EMAIL_LOGO_URL = `${PUBLIC_SITE}/logo.png`;

// The same treatment as the account confirmation email: "light only" plus a one-colour gradient on every dark surface, so that a mail app that recolours plain backgrounds (iPhone Gmail) keeps them dark.
const surface = (hex: string): string => `background-color:${hex};background-image:linear-gradient(${hex},${hex})`;
const PAGE = "#0b0b0f";
const CARD = "#16161d";
const FONT = "font-family:Arial,Helvetica,sans-serif";

const cell = (content: string, style: string, extra = ""): string => `<tr><td bgcolor="${CARD}"${extra} style="${surface(CARD)};${FONT};${style}">${content}</td></tr>`;

function frame(preheader: string, heading: string, body: string): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="color-scheme" content="light only"><meta name="supported-color-schemes" content="light"><title>${esc(heading)}</title>
<style>:root{color-scheme:light only;supported-color-schemes:light}html,body{margin:0!important;padding:0!important;${surface(PAGE)}!important}</style></head>
<body bgcolor="${PAGE}" style="margin:0;padding:0;${surface(PAGE)};color:#ffffff;${FONT}">
<div style="display:none;max-height:0;overflow:hidden;color:${PAGE}">${esc(preheader)}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="${PAGE}" style="${surface(PAGE)}"><tr><td align="center" bgcolor="${PAGE}" style="padding:24px 12px;${surface(PAGE)}">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="${CARD}" style="max-width:560px;${surface(CARD)};border:1px solid #30303a;border-radius:20px">
${cell(`<img src="${EMAIL_LOGO_URL}" alt="M1 Gaming PCs" width="120" height="150" style="display:block;margin:0 auto;width:120px;height:150px;border:0;color:#f3c542;${FONT};font-size:18px;font-weight:700">`, "padding:28px 26px 4px;text-align:center;border-radius:20px 20px 0 0", ' align="center"')}
${cell(`<h1 style="margin:0;font-size:24px;line-height:30px;color:#ffffff !important">${esc(heading)}</h1>`, "padding:16px 26px 4px")}
${body}
${cell(`We will never ask you for your password or a code by phone, chat or email.<br><a href="${PUBLIC_SITE}" style="color:#f3c542 !important;font-weight:700;text-decoration:none">monepcs.qa</a>`, "padding:18px 26px 26px;font-size:13px;line-height:20px;color:#b8bcc6;border-top:1px solid #30303a;border-radius:0 0 20px 20px")}
</table>
<p style="max-width:560px;margin:14px auto 0;${FONT};font-size:12px;line-height:18px;color:#a1a1aa;text-align:center">M1 Gaming PCs · Qatar · This is an automated message. Please do not reply.</p>
</td></tr></table></body></html>`;
}

const para = (html: string): string => cell(html, "padding:12px 26px;font-size:15px;line-height:24px;color:#e5e7eb");

/** The six-digit sign-in code. The code appears in the message body only, never in a link, a subject or a preview line. */
export function loginCodeEmail(code: string): RenderedEmail {
  if (!/^[0-9]{6}$/.test(code)) throw new RangeError("the verification code must be six digits");
  const digits = cell(`<span style="display:inline-block;${surface("#22222b")};border:2px solid #d4af37;border-radius:12px;padding:14px 16px 14px 24px;font-family:Consolas,Menlo,monospace;font-size:34px;line-height:40px;letter-spacing:8px;font-weight:700;color:#f3c542 !important">${code}</span>`, "padding:8px 26px 16px;text-align:center", ' align="center"');
  const html = frame(
    "Your sign-in verification code.",
    "Verify your sign-in",
    `${para("Use this code to finish signing in to your M1 Gaming PCs account:")}${digits}
${para("<strong style=\"color:#ffffff\">The code expires in 10 minutes</strong> and works once.")}
${para("<span style=\"color:#fca5a5\"><strong>Never share this code</strong></span> with anyone. M1 Gaming PCs will never ask you for it.")}
${para("If you did not try to sign in, ignore this email: nobody can sign in without this code. If you did not expect it, consider changing your password.")}`,
  );
  const text = `Verify your sign-in\n\nYour M1 Gaming PCs verification code: ${code}\n\nIt expires in 10 minutes and works once. Never share this code with anyone.\nIf you did not try to sign in, ignore this email.\n\n${PUBLIC_SITE}`;
  return { subject: "Your M1 Gaming PCs verification code", html, text };
}

export type SecurityNotice = "authenticator_enabled" | "authenticator_removed" | "authenticator_replaced";
const NOTICES: Record<SecurityNotice, { subject: string; heading: string; line: string }> = {
  authenticator_enabled: { subject: "An authenticator app was added to your M1 Gaming PCs account", heading: "Authenticator app added", line: "An authenticator app was added to your account as a way to verify your sign-in." },
  authenticator_removed: { subject: "An authenticator app was removed from your M1 Gaming PCs account", heading: "Authenticator app removed", line: "The authenticator app was removed from your account. You can still verify your sign-in with a code sent to this email address." },
  authenticator_replaced: { subject: "Your M1 Gaming PCs authenticator app was replaced", heading: "Authenticator app replaced", line: "The authenticator app on your account was replaced with a new one." },
};

/** A notice about a change to the second step. It carries no code, no link and no secret. */
export function securityNoticeEmail(kind: SecurityNotice): RenderedEmail {
  const n = NOTICES[kind];
  const html = frame(
    n.heading,
    n.heading,
    `${para(esc(n.line))}
${para("If this was you, there is nothing more to do. If it was not, <strong style=\"color:#ffffff\">change your password now</strong> and contact us.")}`,
  );
  return { subject: n.subject, html, text: `${n.heading}\n\n${n.line}\nIf this was not you, change your password now and contact us.\n\n${PUBLIC_SITE}` };
}
