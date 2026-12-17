import { AdminShell } from "@/components/admin/AdminShell";
import { AdminMissing } from "@/components/admin/Missing";
import { UnlinkedAccountRow } from "@/components/admin/unlinked-accounts";
import { Section } from "@/components/admin/ui";
import { formatDay } from "@/lib/staff/format";
import { requireStaff } from "@/lib/staff/session";
import { RECORDS_DELETE_PERMISSION } from "@/lib/staff/synthetic-cleanup";

export const dynamic = "force-dynamic";

type SearchParams = Promise<Record<string, string | string[] | undefined>>;

/**
 * Website logins that no customer record uses (PLAT-0023), owner only. A login survives when its customer is unlinked or deleted with "keep the website login"; this is the one place to find such a
 * login again and, deliberately, delete it. The page says in plain words that it acts on the LOGIN. Nothing here is a customer record, and nothing is deleted by looking.
 */
export default async function UnlinkedAccountsPage({ searchParams }: { searchParams: SearchParams }) {
  const { staff, api, can } = await requireStaff("/admin/accounts");
  if (!can(RECORDS_DELETE_PERMISSION)) return <AdminMissing active="customers" email={staff.email} can={can} />;
  const raw = (await searchParams).q;
  const q = (Array.isArray(raw) ? raw[0] : raw)?.trim().slice(0, 254) ?? "";
  let list: Awaited<ReturnType<typeof api.listUnlinkedAccounts>> | null = null;
  let problem: string | null = null;
  try {
    list = await api.listUnlinkedAccounts(q || null);
  } catch {
    problem = "The list could not be read just now. Reload in a moment.";
  }
  return (
    <AdminShell active="customers" email={staff.email} can={can} title="Website logins without a customer" description="Logins that no customer record uses. This page acts on the website LOGIN, never on a customer record." previewLabel={process.env.CUSTOMER_ACCOUNTS_PREVIEW_LABEL?.slice(0, 160) ?? null}>
      <Section title={q ? "Login with that email address" : "Newest logins that no customer record uses"}>
        <p className="mb-4 text-sm text-text-secondary">
          A website login is the account a person signs in with. It stays when its customer record is unlinked or is deleted with &ldquo;keep the website login&rdquo;. Staff accounts and the login you are using are never listed. Deleting a login here removes the account,
          its sessions and its authenticator; it cannot be undone, and the email address can register again afterwards.
        </p>
        <form method="get" className="mb-4 flex flex-wrap items-end gap-3" role="search">
          <label className="flex flex-col gap-1 text-xs text-text-muted" htmlFor="login-q">
            Find one login by its exact email address
            <input id="login-q" name="q" type="email" defaultValue={q} autoComplete="off" maxLength={254} className="min-h-[2.5rem] w-72 max-w-full rounded-glass-sm border border-border bg-black/30 px-3 text-sm text-white" data-testid="login-search" />
          </label>
          <button type="submit" className="btn-sheen btn-glass inline-flex min-h-[2.5rem] items-center justify-center rounded-full px-5 text-sm font-semibold">
            Search
          </button>
          {q ? (
            <a href="/admin/accounts" className="text-sm text-text-secondary underline-offset-2 hover:text-white hover:underline">
              Show the newest
            </a>
          ) : null}
        </form>
        {problem ? <p role="alert" className="text-sm text-error">{problem}</p> : null}
        {list && list.accounts.length === 0 ? (
          <p className="text-sm text-text-secondary" data-testid="no-unlinked">{q ? "No login with that email address is unlinked from every customer record (it may be linked to a customer, be a staff account, or not exist)." : "Every website login is linked to a customer record or belongs to staff."}</p>
        ) : null}
        <ul className="flex flex-col gap-2" data-testid="unlinked-list">
          {list?.accounts.map((a) => (
            <li key={a.user_id}>
              <UnlinkedAccountRow id={a.user_id} email={a.email_masked ?? "(no email)"} created={formatDay(a.created_at)} lastSignIn={a.last_sign_in_at ? formatDay(a.last_sign_in_at) : "never"} confirmed={a.confirmed} />
            </li>
          ))}
        </ul>
      </Section>
    </AdminShell>
  );
}
