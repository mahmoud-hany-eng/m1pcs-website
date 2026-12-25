import { randomUUID } from "node:crypto";
import { AdminShell } from "@/components/admin/AdminShell";
import { AdminMissing } from "@/components/admin/Missing";
import { Badge, Section } from "@/components/admin/ui";
import { CreateTestAccountForm, DeleteTestAccountForm, LoadSampleForm, TestServiceOrderForm } from "@/components/admin/test-account-forms";
import { Notice } from "@/components/account/ui";
import { sampleCustomerNumber } from "@/lib/accounts/server/test-sample";
import { formatQar } from "@/lib/platform/money";
import { formatDay } from "@/lib/staff/format";
import { requireStaff } from "@/lib/staff/session";
import { settle } from "@/lib/staff/settle";

export const dynamic = "force-dynamic";

/**
 * Test Customers (PLAT-0031), owner only. Disposable website logins with their own TEST numbers. They are not customer records: no customer number, order, payment, points or
 * report figure is touched by anything on this page.
 */
export default async function TestCustomersPage() {
  const { staff, api, can } = await requireStaff("/admin/test-customers");
  if (!can("testing.manage")) return <AdminMissing active="test-customers" email={staff.email} can={can} />;
  const list = await settle(() => api.testAccountList());
  return (
    <AdminShell active="test-customers" email={staff.email} can={can} title="Test Customers" description="Disposable website accounts for trying the customer side. Nothing here is a real customer or counts in any total." previewLabel={process.env.CUSTOMER_ACCOUNTS_PREVIEW_LABEL?.slice(0, 160) ?? null}>
      <Section title="New test account">
        <CreateTestAccountForm />
      </Section>
      <Section title="Test accounts">
        {!list.ok ? <Notice tone="error">{list.error}</Notice> : list.value.length === 0 ? <p className="text-sm text-text-muted">There are no test accounts.</p> : null}
        <ul className="flex flex-col gap-4">
          {(list.ok ? list.value : []).map((account) => (
            <li key={account.user_id} className="rounded-glass-sm border border-warning/40 bg-white/[0.025] p-4" data-testid="test-account">
              <div className="flex flex-wrap items-center gap-2">
                <Badge tone="paused">TEST</Badge>
                <span className="font-mono text-sm font-semibold text-white">{account.code}</span>
                <span className="min-w-0 break-all text-sm text-text-secondary">{account.email}</span>
                <Badge tone={account.verified ? "done" : "paused"}>{account.verified ? "Email verified" : "Not verified"}</Badge>
              </div>
              <p className="mt-1 text-xs text-text-muted">
                Created {formatDay(account.created_at)} · {account.last_sign_in_at ? `last sign-in ${formatDay(account.last_sign_in_at)}` : "never signed in"}
              </p>
              {account.orders.length > 0 ? (
                <ul className="mt-3 flex flex-col gap-1 text-sm text-text-secondary">
                  {account.orders.map((o) => (
                    <li key={o.ref}>
                      <span className="font-mono text-xs text-white">{o.ref}</span> · {o.description} · {formatQar(o.price_minor)} · {o.completed_at ? "Paid and completed" : "Unpaid"}
                    </li>
                  ))}
                </ul>
              ) : null}
              <div className="mt-3">
                {account.sample_loaded_at ? (
                  <p className="text-sm text-text-secondary" data-testid="sample-loaded">
                    Sample data loaded. This login’s own screens show the number <span className="font-mono text-white">{sampleCustomerNumber(account.code, account.created_at)}</span>, which is not a real customer number.
                  </p>
                ) : (
                  <LoadSampleForm userId={account.user_id} />
                )}
              </div>
              <details className="mt-3">
                <summary className="cursor-pointer text-sm font-semibold text-accent">Add an extra service order</summary>
                <div className="mt-3">
                  <TestServiceOrderForm userId={account.user_id} requestKey={randomUUID()} />
                </div>
              </details>
              <div className="mt-4 border-t border-border pt-3">
                <DeleteTestAccountForm userId={account.user_id} code={account.code} />
              </div>
            </li>
          ))}
        </ul>
      </Section>
    </AdminShell>
  );
}
