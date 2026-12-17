"use client";

/**
 * The computer's side of the two-device signup (PLAT-0023): shows the approval code, asks the server (not the address bar, not an email) now and then whether the other device approved, and when it did
 * asks the server to finish the sign-in. It stops on any final answer, when the tab is hidden for good (pagehide), and after twenty minutes. It never sees a token or an address.
 */
import Link from "next/link";
import { useEffect, useRef, useState, useTransition } from "react";
import { completeSignupHandoffAction } from "@/lib/accounts/server/actions";

type Word = "waiting" | "confirmed" | "approved" | "expired" | "used" | "none";
const EVERY_MS = 3000;
const GIVE_UP_MS = 20 * 60_000;

export function HandoffWatch({ code }: { code: string }) {
  const [state, setState] = useState<Word>("waiting");
  const [, start] = useTransition();
  const finishing = useRef(false);

  useEffect(() => {
    let stopped = false;
    const began = Date.now();
    const stop = () => {
      stopped = true;
      clearInterval(timer);
    };
    const ask = async () => {
      if (stopped || document.visibilityState === "hidden") return;
      if (Date.now() - began > GIVE_UP_MS) return stop();
      try {
        const response = await fetch("/auth/handoff/status", { cache: "no-store", credentials: "same-origin" });
        const answer = (await response.json()) as { state?: Word };
        const word = answer.state ?? "none";
        if (stopped) return;
        setState(word);
        if (word === "approved" && !finishing.current) {
          finishing.current = true;
          stop();
          start(async () => {
            await completeSignupHandoffAction();
          });
        } else if (word === "expired" || word === "used" || word === "none") stop();
      } catch {
        /* a lost request: the next tick asks again */
      }
    };
    const timer = setInterval(ask, EVERY_MS);
    window.addEventListener("pagehide", stop);
    return () => {
      window.removeEventListener("pagehide", stop);
      stop();
    };
  }, []);

  return (
    <div className="flex flex-col gap-2 rounded-glass-sm border border-border p-4 text-center" data-testid="handoff-box" data-state={state}>
      {state === "waiting" || state === "confirmed" ? (
        <>
          <p className="text-sm text-text-secondary">Opening the link on another device, such as your phone? It will ask for this code, so it can only continue this browser.</p>
          <p className="font-mono text-2xl font-semibold tracking-[0.3em] text-white" data-testid="approval-code" aria-label={`Approval code ${code.split("").join(" ")}`}>
            {code.slice(0, 3)} {code.slice(3)}
          </p>
          {state === "confirmed" ? (
            <p role="status" className="text-sm text-text-secondary" data-testid="handoff-confirmed">
              Your email is confirmed on the other device. Enter the code there to continue here.
            </p>
          ) : null}
        </>
      ) : null}
      {state === "approved" ? (
        <p role="status" className="text-sm text-text-secondary" data-testid="handoff-approved">
          Approved. Signing you in and opening the authenticator setup…
        </p>
      ) : null}
      {state === "expired" || state === "used" || state === "none" ? (
        <p role="status" className="text-sm text-text-secondary" data-testid="handoff-ended">
          We could not continue here automatically. If you confirmed your email, you can{" "}
          <Link href="/auth/sign-in?reason=confirmed" className="font-semibold text-accent underline-offset-2 hover:underline">
            sign in with your email and password
          </Link>
          .
        </p>
      ) : null}
    </div>
  );
}
