import { notFound } from "next/navigation";
import { forgetThisBrowserAction, revokeAllMyTrustedBrowsersAction } from "@/lib/staff/mfa-actions";
import { Container } from "@/components/ui/Container";
import { authCall } from "@/lib/staff/gateway";
import { readTrustCookie } from "@/lib/staff/trusted-browser";
import { requireStaff } from "@/lib/staff/session";

export const dynamic = "force-dynamic";

interface TrustedRow {
  id: string;
  created_at: string;
  expires_at: string;
  current: boolean;
}

/** Your trusted browsers (PLAT-0022): which browsers skip the authenticator until their 24 hours end, and the two ways to end that early. Like every admin page it needs an accepted staff session; anyone else gets the ordinary 404. */
export default async function AdminSecurityPage() {
  const { staff } = await requireStaff("/admin/security");
  let rows: TrustedRow[] = [];
  try {
    rows = (await authCall<TrustedRow[]>({ userId: staff.userId, sessionId: staff.sessionId, aal: staff.aal ?? "aal2", amr: [] }, "my_trusted_browsers")) ?? [];
  } catch {
    return notFound();
  }
  const cookie = await readTrustCookie();
  const here = rows.find((r) => cookie && r.id === cookie.id);
  const fmt = (iso: string) => new Date(iso).toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short", timeZone: "Asia/Qatar" });
  return (
    <Container className="flex justify-center pb-20 pt-12 sm:pt-20">
      <div className="glass glass-strong w-full max-w-md p-6 sm:p-8" data-testid="trusted-browsers">
        <h1 className="font-display text-2xl font-bold tracking-tight text-white">Trusted browsers</h1>
        <p className="mt-2 text-sm text-text-secondary">
          A trusted browser lets you sign in with your email and password for 24 hours after you last entered your authenticator code (the 24 hours never restart). Sensitive actions still ask for your code.
        </p>
        <p className="mt-4 text-sm text-white" data-testid="this-browser">
          {here ? `This browser is trusted until ${fmt(here.expires_at)}.` : "This browser is not trusted."}
        </p>
        {rows.length > 0 ? (
          <ul className="mt-3 flex flex-col gap-1 text-xs text-text-muted">
            {rows.map((r) => (
              <li key={r.id}>
                Trusted {fmt(r.created_at)}, until {fmt(r.expires_at)}
                {cookie && r.id === cookie.id ? " (this browser)" : ""}
              </li>
            ))}
          </ul>
        ) : null}
        <div className="mt-6 flex flex-col gap-3">
          <form action={forgetThisBrowserAction}>
            <button type="submit" className="btn-sheen btn-glass inline-flex min-h-[2.75rem] w-full items-center justify-center rounded-full px-6 py-3 text-sm font-semibold" data-testid="forget-device">
              Forget this device
            </button>
          </form>
          <form action={revokeAllMyTrustedBrowsersAction}>
            <button type="submit" className="btn-sheen btn-glass inline-flex min-h-[2.75rem] w-full items-center justify-center rounded-full px-6 py-3 text-sm font-semibold" data-testid="revoke-all">
              End trust on all my browsers
            </button>
          </form>
        </div>
      </div>
    </Container>
  );
}
