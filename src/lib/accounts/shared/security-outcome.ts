/**
 * What the Security page says after a change to the second step (PLAT-0021). The change itself is already made when this runs; what is checked here is the aftermath: were the other devices
 * really signed out and their authorization really revoked, and was the notice email really accepted for sending. The message says exactly what happened, never more, and never carries an error
 * text, an address or a code.
 */
export interface AftermathSteps {
  /** The auth service ends the other sign-ins of the account; resolves with its error, if any. */
  signOutOthers: () => Promise<{ error: unknown }>;
  /** The database ends the application's authorization of the other sign-ins. */
  revokeAuthorization: () => Promise<{ error: unknown }>;
  /** Hands the notice to the mail service; rejects if it was not accepted. */
  sendNotice: () => Promise<void>;
}
export interface Aftermath {
  othersSignedOut: boolean;
  notified: boolean;
}

/** Runs every step even if an earlier one failed (a failed notice must not skip the revocation, and the other way round). A step counts as done only when it reported no error. */
export async function runAftermath(steps: AftermathSteps): Promise<Aftermath> {
  const attempt = async (f: () => Promise<{ error: unknown }>): Promise<boolean> => {
    try {
      return !(await f()).error;
    } catch {
      return false;
    }
  };
  const authService = await attempt(steps.signOutOthers);
  const database = await attempt(steps.revokeAuthorization);
  let notified = false;
  try {
    await steps.sendNotice();
    notified = true;
  } catch {
    notified = false;
  }
  return { othersSignedOut: authService && database, notified };
}

/** `change` is what was done, in a sentence that ends with a full stop. */
export function aftermathMessage(change: string, a: Aftermath): { message: string; complete: boolean } {
  if (a.othersSignedOut && a.notified) return { message: `${change} Your other devices were signed out, and we sent a notice to your email address.`, complete: true };
  const parts: string[] = [change];
  parts.push(a.othersSignedOut ? "Your other devices were signed out." : "We could not confirm that your other devices were signed out. If you do not recognise a device, change your password: that signs every device out.");
  parts.push(a.notified ? "We sent a notice to your email address." : "We could not send the notice email.");
  return { message: parts.join(" "), complete: false };
}
