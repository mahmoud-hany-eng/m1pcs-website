import { AccountShell } from "@/components/account/AccountShell";
import { Notice, Panel } from "@/components/account/ui";
import { formatQar } from "@/lib/platform/money";
import type { TestAccountView } from "@/lib/platform/database.types";

/** What a test account (PLAT-0031) sees after signing in: its test service orders, with a payment and completion status and nothing about shipping. */
export function TestAccountHome({ email, account }: { email: string | null; account: TestAccountView }) {
  return (
    <AccountShell active="overview" email={email} title="Test account" description="A disposable account for trying the website. These are not real orders." minimal>
      <Notice tone="info">
        TEST ACCOUNT <span className="font-mono font-semibold" data-testid="test-account-code">{account.code}</span>. It has no customer number and cannot be linked to a customer record.
      </Notice>
      <Panel title="Test service orders">
        {account.orders.length === 0 ? (
          <p className="text-sm text-text-secondary">No test orders yet.</p>
        ) : (
          <ul className="flex flex-col divide-y divide-border/60">
            {account.orders.map((o) => (
              <li key={o.ref} className="flex flex-wrap items-center justify-between gap-2 py-3 text-sm" data-testid="test-order">
                <span className="min-w-0">
                  <span className="block font-semibold text-white">{o.description}</span>
                  <span className="text-xs text-text-muted">{o.ref} · Service</span>
                </span>
                <span className="text-right">
                  <span className="block font-semibold text-white">{formatQar(o.price_minor)}</span>
                  <span className="text-xs text-text-muted">{o.completed_at ? "Paid · Completed" : "Not paid yet · Booked"}</span>
                </span>
              </li>
            ))}
          </ul>
        )}
      </Panel>
    </AccountShell>
  );
}
