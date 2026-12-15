import { notFound } from "next/navigation";
import { AccountShell } from "@/components/account/AccountShell";
import { ConfirmPasswordForm, RemoveAuthenticator, SetupAuthenticator } from "@/components/account/security-forms";
import { Panel } from "@/components/account/ui";
import { requireSignedIn } from "@/lib/accounts/server/guard";
import { authCall } from "@/lib/staff/gateway";
import { getAuthStatus, readVerifiedAuth } from "@/lib/accounts/server/second-step";
import { isSecondStepEnforced } from "@/lib/accounts/shared/second-step";

export const dynamic = "force-dynamic";

export default async function SecurityPage() {
  if (!isSecondStepEnforced(process.env)) notFound();
  const { user, supabase } = await requireSignedIn("/account/security");
  const status = await getAuthStatus(supabase);
  const auth = await readVerifiedAuth(supabase);
  let fresh = false;
  try {
    fresh = auth ? await authCall<boolean>(auth, "reauth_fresh") : false;
  } catch {
    fresh = false;
  }
  const enabled = status?.authenticator_enabled === true;
  // The auth service lets a verified authenticator be removed only from a session that has used it (assurance level 2).
  const usedAuthenticator = auth?.aal === "aal2";
  return (
    <AccountShell active="security" email={user.email} title="Security" description="How your sign-in is protected.">
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-3">
        <div className="flex flex-col gap-6 lg:col-span-2">
          <Panel title="Authenticator app" aside={<span className={enabled ? "text-sm font-semibold text-success" : "text-sm text-text-muted"} data-testid="authenticator-status">{enabled ? "Enabled" : "Not enabled"}</span>}>
            <div className="flex flex-col gap-5">
              <ConfirmPasswordForm fresh={fresh} />
              {fresh ? (enabled ? <RemoveAuthenticator canRemove={usedAuthenticator} /> : <SetupAuthenticator />) : null}
            </div>
          </Panel>
        </div>
        <Panel title="How you verify your sign-in">
          <ul className="flex flex-col gap-3 text-sm text-text-secondary">
            <li>
              <strong className="text-white">Authenticator app (recommended).</strong> A six-digit code from an app on your phone. It works without email.
            </li>
            <li>
              <strong className="text-white">Email code.</strong> A six-digit code sent to {user.email ?? "your email address"}. It works once and expires in 10 minutes.
            </li>
          </ul>
          <p className="mt-4 text-xs text-text-muted">Every sign-in needs your password and one of these. Changing how you verify signs your other devices out.</p>
        </Panel>
      </div>
    </AccountShell>
  );
}
