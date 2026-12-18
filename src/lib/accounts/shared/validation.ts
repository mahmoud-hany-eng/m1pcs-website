/**
 * Input validation for the account forms. It runs on the server, in the server actions, and never trusts the browser:
 * the form's own checks are a convenience. Messages are fixed text; they never echo what was typed.
 */

export interface FieldErrors {
  [field: string]: string | undefined;
}

export type Parsed<T> = { ok: true; value: T } | { ok: false; errors: FieldErrors };

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
// The database check on customers.phone.
const PHONE_RE = /^\+?[0-9 ()-]{6,24}$/;

/** The shortest password a CUSTOMER may choose. Longer and unique is better, and the forms say so. */
export const PASSWORD_MIN_LENGTH = 8;
/** The shortest password for staff and the owner. The auth service has ONE project-wide minimum, so this stricter rule is enforced by the application on every password-changing route it controls (see AUTH_SESSION_SECURITY.md for the limit). */
export const STAFF_PASSWORD_MIN_LENGTH = 12;
// The password hashing used by the auth service ignores everything past 72 bytes, so a longer password is refused.
export const PASSWORD_MAX_BYTES = 72;

// A local screen for the most common passwords (SEC-0001). The password never leaves the server for this check. It is not a substitute for the auth
// service's own compromised-password protection (a paid-plan setting); it only refuses the passwords that every guessing attack tries first.
const COMMON_PASSWORDS = new Set([
  "password", "password1", "password12", "password123", "12345678", "123456789", "1234567890", "qwertyui", "qwerty123", "qwertyuiop", "iloveyou", "iloveyou1", "letmein1", "letmein12", "welcome1", "welcome12",
  "abcd1234", "abc12345", "11111111", "00000000", "admin123", "monepcs1", "monepcs12", "m1gaming", "gaming123", "passw0rd", "p@ssw0rd", "p@ssword", "football", "baseball",
  "password1234", "password12345", "123456789012", "1234567890123", "qwertyuiop12", "qwerty123456", "iloveyou1234", "administrator", "letmein123456",
  "welcome12345", "monepcs12345", "m1gamingpcs1", "m1gamingpcs12", "gamingpcs1234", "passw0rd1234", "p@ssw0rd1234", "abcdefghijkl", "abc123456789",
]);
export function isWeakPassword(password: string): boolean {
  const lower = password.toLowerCase();
  if (COMMON_PASSWORDS.has(lower)) return true;
  if (new Set(lower).size < 5) return true;
  return false;
}

function text(formData: FormData, name: string): string {
  const value = formData.get(name);
  return typeof value === "string" ? value : "";
}

export function parseEmail(raw: string): string | null {
  const email = raw.trim().toLowerCase();
  if (email.length === 0 || email.length > 254 || !EMAIL_RE.test(email)) return null;
  return email;
}

/**
 * A Qatar mobile number typed after the fixed +974 prefix, or pasted with it ("+974 5555 0177", "00974 55550177", "974-5555-0177"). Returns the normalized "+974" and eight digits, or null.
 * Qatar numbers have eight digits and a mobile starts with 3, 5, 6 or 7.
 */
export function normalizeQatarPhone(raw: string): string | null {
  let digits = raw.replace(/[\s().-]/g, "");
  if (/[^0-9+]/.test(digits) || digits.indexOf("+") > 0 || (digits.match(/\+/g)?.length ?? 0) > 1) return null;
  digits = digits.replace(/^\+/, "");
  if (digits.startsWith("00974")) digits = digits.slice(5);
  else if (digits.startsWith("974") && digits.length === 11) digits = digits.slice(3);
  return /^[3567][0-9]{7}$/.test(digits) ? `+974${digits}` : null;
}
export const PHONE_ERROR = "Enter your Qatar mobile number: 8 digits, starting with 3, 5, 6 or 7.";

export interface SignUpInput {
  full_name: string;
  phone: string;
  email: string;
  password: string;
}

export function parseSignUp(formData: FormData): Parsed<SignUpInput> {
  const errors: FieldErrors = {};
  const fullName = text(formData, "full_name").trim().replace(/\s+/g, " ");
  if (fullName.length < 1 || fullName.length > 120) errors.full_name = "Enter your full name (up to 120 characters).";
  const phone = normalizeQatarPhone(text(formData, "phone"));
  if (!phone) errors.phone = PHONE_ERROR;
  const email = parseEmail(text(formData, "email"));
  if (!email) errors.email = "Enter a valid email address.";
  const password = text(formData, "password");
  if (password.length < PASSWORD_MIN_LENGTH) errors.password = `Use at least ${PASSWORD_MIN_LENGTH} characters.`;
  else if (new TextEncoder().encode(password).length > PASSWORD_MAX_BYTES) errors.password = "That password is too long.";
  else if (email && password.toLowerCase() === email) errors.password = "Choose a password that is not your email address.";
  else if (isWeakPassword(password)) errors.password = "That password is too easy to guess. Choose a longer, less common one.";
  if (Object.keys(errors).length > 0 || !email || !phone) return { ok: false, errors };
  return { ok: true, value: { full_name: fullName, phone, email, password } };
}

export function parseSignIn(formData: FormData): Parsed<{ email: string; password: string }> {
  const errors: FieldErrors = {};
  const email = parseEmail(text(formData, "email"));
  if (!email) errors.email = "Enter a valid email address.";
  const password = text(formData, "password");
  if (password.length === 0) errors.password = "Enter your password.";
  else if (password.length > 1024) errors.password = "Enter your password.";
  if (Object.keys(errors).length > 0 || !email) return { ok: false, errors };
  return { ok: true, value: { email, password } };
}

export function parseEmailOnly(formData: FormData): Parsed<{ email: string }> {
  const email = parseEmail(text(formData, "email"));
  if (!email) return { ok: false, errors: { email: "Enter a valid email address." } };
  return { ok: true, value: { email } };
}

/** The new password on the reset page: the same rules as sign-up, typed twice. */
export function parseNewPassword(formData: FormData, minLength: number = PASSWORD_MIN_LENGTH): Parsed<{ password: string }> {
  const errors: FieldErrors = {};
  const password = text(formData, "password");
  const confirm = text(formData, "confirm");
  if (password.length < minLength) errors.password = `Use at least ${minLength} characters.`;
  else if (new TextEncoder().encode(password).length > PASSWORD_MAX_BYTES) errors.password = "That password is too long.";
  else if (isWeakPassword(password)) errors.password = "That password is too easy to guess. Choose a longer, less common one.";
  if (!errors.password && password !== confirm) errors.confirm = "The two passwords are not the same.";
  if (Object.keys(errors).length > 0) return { ok: false, errors };
  return { ok: true, value: { password } };
}

export interface ProfileInput {
  full_name: string;
  phone: string | null;
  preferred_language: "en" | "ar";
  delivery_address: string | null;
  marketing_consent: boolean;
}

export function parseProfile(formData: FormData): Parsed<ProfileInput> {
  const errors: FieldErrors = {};
  const fullName = text(formData, "full_name").trim();
  if (fullName.length < 1 || fullName.length > 120) errors.full_name = "Enter your name (up to 120 characters).";
  const phoneRaw = text(formData, "phone").trim();
  let phone: string | null = null;
  if (phoneRaw.length > 0) {
    if (!PHONE_RE.test(phoneRaw)) errors.phone = "Enter a phone number using digits, spaces, + ( ) or -.";
    else phone = phoneRaw;
  }
  const language = text(formData, "preferred_language");
  if (language !== "en" && language !== "ar") errors.preferred_language = "Choose English or Arabic.";
  const addressRaw = text(formData, "delivery_address").trim();
  if (addressRaw.length > 500) errors.delivery_address = "Keep the address under 500 characters.";
  if (Object.keys(errors).length > 0) return { ok: false, errors };
  return {
    ok: true,
    value: {
      full_name: fullName,
      phone,
      preferred_language: language as "en" | "ar",
      delivery_address: addressRaw.length > 0 ? addressRaw : null,
      marketing_consent: text(formData, "marketing_consent") === "on",
    },
  };
}
