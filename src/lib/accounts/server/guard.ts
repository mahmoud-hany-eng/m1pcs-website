/**
 * Route guards. Every protected page calls one of these at the top, so a page never depends on a layout having
 * checked first (layouts are not re-rendered on every client navigation). Each guard re-verifies the session on the
 * server for that request.
 */
import { notFound, redirect } from "next/navigation";
import type { CustomerRow } from "@/lib/platform/database.types";
import { signInUrl } from "../shared/redirect";
import { customerAccountsGate } from "../shared/flag";
import type { AppSupabaseClient } from "./client";
import { loadCustomers } from "./data";
import { clientForAccount } from "./test-view";
import { getSession, type SessionUser } from "./session";
import { isSecondStepEnforced } from "../shared/second-step";
import { getAuthStatus } from "./second-step";

/** With the feature flag off (or blocked in production) the account area does not exist: 404. */
export function assertAccountsEnabled(): void {
  if (!customerAccountsGate(process.env).enabled) notFound();
}

/** Thrown for a state the page cannot recover from; the error boundary shows a calm message. */
export class AccountsUnavailableError extends Error {
  constructor(reason: "unavailable" | "not_configured") {
    super(`customer accounts are unavailable (${reason})`);
    this.name = "AccountsUnavailableError";
  }
}

export interface SignedIn {
  user: SessionUser;
  supabase: AppSupabaseClient;
}

export async function requireSignedIn(nextPath: string): Promise<SignedIn> {
  assertAccountsEnabled();
  const session = await getSession();
  switch (session.state) {
    case "signed_in": {
      // PLAT-0021: a password alone does not open the account. (The database refuses the data too; this sends the person to the right screen.)
      if (isSecondStepEnforced(process.env)) {
        const status = await getAuthStatus(session.supabase);
        if (!status) return redirect(signInUrl("expired", nextPath));
        // A session that is already verified is accepted whatever opened it (a first signup session has no password method in its token, by design: the database made it). Only a session that is
        // NOT yet verified must have begun with the password.
        if (!status.verified) {
          if (!status.password_authenticated) return redirect(signInUrl("password_required", nextPath));
          return redirect("/auth/verify");
        }
      }
      // PLAT-0032: a test login reads the same screens from its own made-up data; every real account gets its own client back unchanged.
      return { user: session.user, supabase: await clientForAccount(session.supabase, session.user.id, session.user.email) };
    }
    case "signed_out":
      return redirect(signInUrl("required", nextPath));
    case "expired":
      return redirect(signInUrl("expired", nextPath));
    default:
      throw new AccountsUnavailableError(session.state);
  }
}

export interface SignedInCustomer extends SignedIn {
  /** The account's main customer record (its oldest link). Null while the account has none (it must create one or claim one). */
  customer: CustomerRow | null;
  /** Every record linked to the account, oldest first. More than one after claim codes for older records were used. */
  customers: CustomerRow[];
}

export async function requireCustomerContext(nextPath: string, options: { fresh?: boolean } = {}): Promise<SignedInCustomer> {
  const base = await requireSignedIn(nextPath);
  const customers = await loadCustomers(base.supabase, base.user.id, options);
  return { ...base, customer: customers[0] ?? null, customers };
}

/** For pages that only make sense once the account has a customer profile: it goes to the overview to set one up. */
export async function requireLinkedCustomer(nextPath: string): Promise<SignedInCustomer & { customer: CustomerRow }> {
  const context = await requireCustomerContext(nextPath);
  if (!context.customer) return redirect("/account");
  return { ...context, customer: context.customer };
}
