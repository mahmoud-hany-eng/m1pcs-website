import Link from "next/link";
import { redirect } from "next/navigation";
import { AccountShell } from "@/components/account/AccountShell";
import { OrderCard } from "@/components/account/dashboard";
import { EmptyState, Notice, Panel, StatCard } from "@/components/account/ui";
import { loadLoyalty, loadOrders, loadStatuses, loadWorkflowStages } from "@/lib/accounts/server/data";
import { requireCustomerContext } from "@/lib/accounts/server/guard";
import { resolveAfterSignIn } from "@/lib/accounts/server/post-auth";
import { ensureProfileFromSignup } from "@/lib/accounts/server/signup-profile";
import { buildOverview } from "@/lib/accounts/shared/view-models";

type SearchParams = Promise<Record<string, string | string[] | undefined>>;
const first = (value: string | string[] | undefined) => (Array.isArray(value) ? value[0] : value);

export default async function AccountOverviewPage({ searchParams }: { searchParams: SearchParams }) {
  const params = await searchParams;
  let context = await requireCustomerContext("/account");
  // PLAT-0024: there is no separate set-up screen. A new customer's profile, typed into Create account, is made on this first visit (once: the database refuses a second one) and the dashboard is drawn with it.
  // Not a redirect: this page streams, and a redirect from inside a streamed page is only a timed refresh.
  if (!context.customer && (await ensureProfileFromSignup(context.supabase))) {
    context = await requireCustomerContext("/account", { fresh: true });
    if (!context.customer) console.error("[accounts] profile made but not readable yet");
  }
  const { user, supabase, customer, customers } = context;

  // A new account has no customer profile yet. It must choose: link an earlier (WhatsApp) customer record with a code,
  // or start a new profile. Either way, earlier records can still be linked later with a claim code.
  if (!customer) {
    // A staff member with no customer profile is not a new customer: they belong in the staff dashboard (through the second step), not on this set-up
    // screen. This is the same check the sign-in router makes, and it is asked only here (an account that already has a profile never pays for it). If
    // the check cannot be completed, the set-up screen is NOT shown: a failed lookup is never read as "customer".
    const route = await resolveAfterSignIn("");
    if (route.kind === "go" && route.to.startsWith("/admin")) redirect(route.to);
    if (route.kind === "unavailable") {
      return (
        <AccountShell active="overview" email={user.email} title="We could not open your account" description="Nothing was changed." minimal>
          <Notice tone="error">We could not check your account just now. Please try again in a moment.</Notice>
        </AccountShell>
      );
    }
    return (
      <AccountShell active="overview" email={user.email} title="We could not finish setting up your account" description="Nothing was lost." minimal>
        <Notice tone="error">We could not create your profile just now. Reload this page in a moment.</Notice>
      </AccountShell>
    );
  }

  const [statuses, orders, loyalty, stageRows] = await Promise.all([loadStatuses(supabase), loadOrders(supabase), loadLoyalty(supabase), loadWorkflowStages(supabase)]);
  const overview = buildOverview(customer, orders, statuses, loyalty.balances, stageRows);

  return (
    <AccountShell active="overview" email={user.email} title={overview.greeting} description="Your orders, payments and rewards at M1 Gaming PCs.">
      {first(params.linked) === "1" ? <Notice tone="success">Your earlier orders are now linked to this account.</Notice> : null}
      {customers.length > 1 ? (
        <Notice tone="info">
          This account shows orders from {customers.length} linked customer records ({customers.map((c) => c.customer_code).join(", ")}). They stay separate records at M1; this page simply shows them together.
        </Notice>
      ) : null}
      {customers.length === 1 ? (
        <p className="text-sm text-text-secondary">
          Customer number <span className="font-mono font-semibold text-white" data-testid="my-customer-number">{customer.customer_code}</span>
        </p>
      ) : null}
      {first(params.welcome) === "1" ? <Notice tone="success">Your profile is ready. Your orders will appear here as soon as M1 creates one for you.</Notice> : null}

      <div className="flex flex-wrap items-center justify-between gap-3 rounded-glass-sm border border-border px-4 py-3" data-testid="claim-callout">
        <p className="text-sm text-text-secondary">
          Ordered through WhatsApp before? Link those orders, payments and rewards with the one-time code M1 gives you. A phone number or email alone never links anything.
        </p>
        <Link href="/account/claim" className="btn-sheen btn-glass inline-flex items-center justify-center rounded-full px-5 py-2 text-sm font-semibold" data-testid="claim-code-link">
          I have a claim code
        </Link>
      </div>

      <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
        <StatCard label="Open orders" value={String(overview.openOrderCount)} hint={`${overview.orderCount} order${overview.orderCount === 1 ? "" : "s"} in total`} />
        <StatCard
          label="Balance to pay"
          value={overview.hasBalanceDue ? overview.totalBalanceDue : "Nothing due"}
          hint={overview.hasBalanceDue ? "Across your current orders" : "You are up to date"}
          tone={overview.hasBalanceDue ? "gold" : "default"}
        />
        <StatCard label="Loyalty points" value={String(overview.loyaltyBalance)} hint="Added after a completed order" tone="red" />
      </div>

      {overview.latestOrder ? (
        <Panel
          title="Your latest order"
          aside={
            <Link href="/account/orders" className="text-sm font-semibold text-accent underline-offset-2 hover:underline">
              All orders
            </Link>
          }
        >
          <OrderCard order={overview.latestOrder} />
        </Panel>
      ) : (
        <EmptyState title="No orders yet" claim action={{ href: "/build-my-pc", label: "Request a quote" }}>
          <p>
            When M1 confirms an order for you, it appears here with live updates, payments and your balance. Ordered through WhatsApp before? Ask us for a claim code and link your earlier orders.
          </p>
        </EmptyState>
      )}
    </AccountShell>
  );
}
