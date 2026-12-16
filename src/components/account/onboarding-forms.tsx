"use client";

/** The two choices of "Secure your account" (first sign-in after a new signup). Both are plain forms: the server decides everything. */
import { skipOnboardingAction, startOnboardingSetupAction } from "@/lib/accounts/server/actions";
import { useFormStatus } from "react-dom";
import { ShieldIcon } from "./second-step-forms";

const base = "btn-sheen inline-flex min-h-[3.25rem] w-full items-center justify-center gap-3 rounded-full px-6 py-3 text-center text-sm font-semibold disabled:opacity-60";

function Submit({ children, tone, testId }: { children: React.ReactNode; tone: "red" | "glass"; testId: string }) {
  const { pending } = useFormStatus();
  return (
    <button type="submit" disabled={pending} aria-busy={pending} className={`${base} ${tone === "red" ? "btn-red" : "btn-glass"}`} data-testid={testId}>
      {tone === "red" ? <ShieldIcon /> : null}
      {pending ? "One moment…" : children}
    </button>
  );
}

export function OnboardingChoices() {
  return (
    <div className="flex flex-col gap-4" data-testid="onboarding-choices">
      <form action={startOnboardingSetupAction}>
        <Submit tone="red" testId="onboarding-yes">
          Yes, set it up
        </Submit>
      </form>
      <form action={skipOnboardingAction}>
        <Submit tone="glass" testId="onboarding-no">
          No, I&apos;ll do it later
        </Submit>
      </form>
    </div>
  );
}
