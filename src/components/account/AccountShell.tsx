import Link from "next/link";
import type { ReactNode } from "react";
import { Container } from "@/components/ui/Container";
import { Eyebrow } from "@/components/ui/SectionHeading";
import { signOutAction } from "@/lib/accounts/server/actions";
import { isSecondStepEnforced } from "@/lib/accounts/shared/second-step";

export type AccountSection = "overview" | "orders" | "payments" | "loyalty" | "profile" | "security" | "claim";

type NavItem = { key: AccountSection; href: string; label: string };
const NAV: NavItem[] = [
  { key: "overview", href: "/account", label: "Overview" },
  { key: "orders", href: "/account/orders", label: "My orders" },
  { key: "payments", href: "/account/payments", label: "Payments" },
  { key: "loyalty", href: "/account/loyalty", label: "Loyalty" },
  { key: "profile", href: "/account/profile", label: "Profile" },
];
// The Security section exists once the second sign-in step is switched on (PLAT-0021).
const SECURITY: NavItem = { key: "security", href: "/account/security", label: "Security" };
const CLAIM: NavItem = { key: "claim", href: "/account/claim", label: "Link my orders" };

function KeyIcon() {
  return (
    <svg aria-hidden="true" viewBox="0 0 24 24" className="h-4 w-4 shrink-0" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" data-testid="claim-key-icon">
      <circle cx="8" cy="15" r="4" />
      <path d="M10.85 12.15 19 4m-3 3 3 3m-5-1 2 2" />
    </svg>
  );
}

function NavLinks({ active }: { active: AccountSection }) {
  const link = (item: NavItem, gold = false) => {
    const isActive = item.key === active;
    const tone = gold
      ? isActive
        ? "border-accent bg-accent/20 text-accent"
        : "border-accent/50 bg-accent/10 text-accent hover:bg-accent/20"
      : isActive
        ? "border-primary/60 bg-primary/15 text-white"
        : "border-transparent text-text-secondary hover:bg-white/[0.04] hover:text-white";
    return (
      <li key={item.key}>
        <Link
          href={item.href}
          aria-current={isActive ? "page" : undefined}
          data-active={isActive ? "true" : "false"}
          data-testid={gold ? "nav-claim" : undefined}
          className={`flex min-h-[2.75rem] items-center gap-2.5 rounded-glass-sm border px-3.5 py-2 text-sm font-medium transition-colors ${tone} ${gold ? "font-semibold" : ""}`}
        >
          {gold ? <KeyIcon /> : null}
          {item.label}
        </Link>
      </li>
    );
  };
  return (
    <ul className="flex flex-col gap-1.5">
      {(isSecondStepEnforced(process.env) ? [...NAV, SECURITY] : NAV).map((item) => link(item))}
      {link(CLAIM, true)}
      <li className="mt-2 border-t border-border pt-2">
        <form action={signOutAction}>
          <button type="submit" className="flex min-h-[2.75rem] w-full items-center gap-2.5 rounded-glass-sm border border-transparent px-3.5 py-2 text-left text-sm font-medium text-text-secondary transition-colors hover:bg-white/[0.04] hover:text-white" data-testid="nav-sign-out">
            Sign out
          </button>
        </form>
      </li>
    </ul>
  );
}

/**
 * The frame around every signed-in page: a heading, then (once the account has a customer profile) a persistent left-hand navigation on desktop, collapsible on a phone,
 * with the page's content beside it. "Link my orders" (the claim code page) is always one click away, linked or not.
 */
export function AccountShell({
  active,
  email,
  title,
  description,
  minimal = false,
  children,
}: {
  active: AccountSection;
  email: string | null;
  title: string;
  description?: string;
  /** Hides the section navigation, for a signed-in account that has no customer profile yet. */
  minimal?: boolean;
  children: ReactNode;
}) {
  return (
    <section className="relative">
      <Container className="pb-16 pt-10 sm:pt-14">
        <div className="flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
          <div className="flex flex-col gap-3">
            <Eyebrow>My M1 account</Eyebrow>
            <h1 className="font-display text-3xl font-bold tracking-tight text-white sm:text-4xl">{title}</h1>
            {description ? <p className="max-w-2xl text-sm text-text-secondary sm:text-base">{description}</p> : null}
          </div>
          <div className="flex items-center gap-3 text-sm text-text-secondary">
            {email ? (
              <span className="hidden max-w-[16rem] truncate sm:inline" title={email}>
                {email}
              </span>
            ) : null}
            {minimal ? (
              <form action={signOutAction}>
                <button type="submit" className="btn-sheen btn-glass inline-flex items-center justify-center rounded-full px-4 py-2 text-sm font-semibold">
                  Sign out
                </button>
              </form>
            ) : null}
          </div>
        </div>

        {minimal ? (
          <div className="mt-8 flex flex-col gap-6">{children}</div>
        ) : (
          <div className="mt-8 grid grid-cols-1 gap-6 lg:grid-cols-[15rem_minmax(0,1fr)] lg:items-start" data-testid="account-layout">
            {/* Phone and tablet: one compact, collapsible menu showing the current page. */}
            <details className="glass glass-flat group lg:hidden" data-testid="account-nav-mobile">
              <summary className="flex min-h-[3rem] cursor-pointer list-none items-center justify-between gap-3 px-4 py-2 text-sm font-semibold text-white marker:hidden [&::-webkit-details-marker]:hidden">
                <span className="truncate">Account menu: {[...NAV, SECURITY, CLAIM].find((i) => i.key === active)?.label}</span>
                <span aria-hidden="true" className="text-text-muted transition-transform group-open:rotate-180">⌄</span>
              </summary>
              <nav aria-label="Account menu" className="border-t border-border p-2">
                <NavLinks active={active} />
              </nav>
            </details>
            {/* Desktop: a persistent left-hand sidebar. */}
            <aside className="hidden lg:sticky lg:top-24 lg:block" data-testid="account-nav-desktop">
              <nav aria-label="Account sections" className="glass glass-flat p-2.5">
                <NavLinks active={active} />
              </nav>
            </aside>
            <div className="flex min-w-0 flex-col gap-6" data-testid="account-content">{children}</div>
          </div>
        )}
      </Container>
    </section>
  );
}

/** The frame for the sign-in, sign-up and email pages. */
export function AuthCard({ title, description, children, footer }: { title: string; description?: string; children: ReactNode; footer?: ReactNode }) {
  return (
    <section className="relative">
      <Container className="flex justify-center pb-20 pt-12 sm:pt-20">
        <div className="glass glass-strong w-full max-w-md p-6 sm:p-8">
          <div className="mb-6 flex flex-col gap-3">
            <Eyebrow tone="red">M1 account</Eyebrow>
            <h1 className="font-display text-2xl font-bold tracking-tight text-white sm:text-3xl">{title}</h1>
            {description ? <p className="text-sm text-text-secondary">{description}</p> : null}
          </div>
          <div className="flex flex-col gap-5">{children}</div>
          {footer ? <div className="mt-6 border-t border-border pt-5 text-sm text-text-secondary">{footer}</div> : null}
        </div>
      </Container>
    </section>
  );
}

/** A sign-out button for pages that are not the dashboard (for example the sign-in router when its check could not be completed). */
export function SignOutForm() {
  return (
    <form action={signOutAction}>
      <button type="submit" className="btn-sheen btn-glass inline-flex items-center justify-center rounded-full px-5 py-2.5 text-sm font-semibold">
        Sign out
      </button>
    </form>
  );
}
