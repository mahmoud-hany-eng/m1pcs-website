"use client";

/**
 * Linked Website Account section of a customer: each linked account (email, date, method) with an "Unlink account" button. The button opens a simple confirmation naming the exact
 * account and customer; the server action and the database check the owner permission and the second factor again. Nothing is deleted except the link itself.
 */
import { useRef } from "react";
import { unlinkAccountAction } from "@/lib/staff/actions";
import type { LinkedAccount } from "@/lib/staff/types";
import { Feedback, Submit, useStaffForm } from "./forms";

const METHOD: Record<LinkedAccount["linked_via"], string> = { claim_code: "Claim code", admin: "Linked by staff", self_signup: "Created with the account" };

function AccountRow({ account, customerId, customerName, customerCode, when, canUnlink }: { account: LinkedAccount; customerId: string; customerName: string; customerCode: string | null; when: string; canUnlink: boolean }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [state, action, pending] = useStaffForm(unlinkAccountAction);
  return (
    <li className="rounded-glass-sm border border-border bg-white/[0.025] px-3.5 py-3 text-sm" data-testid="linked-account" data-user={account.user_id}>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <p className="break-all font-medium text-white" data-testid="linked-account-email">{account.email ?? "(no email address)"}</p>
          <p className="mt-0.5 text-xs text-text-muted">Linked {when} · {METHOD[account.linked_via]}</p>
        </div>
        {canUnlink ? (
          <button type="button" onClick={() => dialog.current?.showModal()} className="btn-glass inline-flex min-h-[2.5rem] items-center rounded-full px-4 text-sm font-semibold text-error" data-testid="unlink-account">
            Unlink account
          </button>
        ) : null}
      </div>
      <Feedback state={state} />
      {canUnlink ? (
        <dialog ref={dialog} className="m-auto w-[min(92vw,28rem)] rounded-glass border border-border bg-surface-elevated p-5 text-white backdrop:bg-black/70" data-testid="unlink-dialog">
          <form action={action} className="flex flex-col gap-4" noValidate>
            <input type="hidden" name="customer_id" value={customerId} />
            <input type="hidden" name="account_ref" value={account.user_id} />
            <h3 className="font-display text-lg font-semibold">Unlink this account?</h3>
            <p className="text-sm text-text-secondary">
              <span className="break-all font-semibold text-white">{account.email ?? "This account"}</span> will no longer be able to see <span className="font-semibold text-white">{customerName}</span>
              {customerCode ? <> ({customerCode})</> : null}: orders, payments, receipts, refunds, tracking, profile or loyalty points. Nothing is deleted: the customer&apos;s records and the website account stay, and the account keeps any other customer it is linked to.
              Unused claim codes for this customer are cancelled.
            </p>
            <div className="flex flex-wrap justify-end gap-3">
              <button type="button" onClick={() => dialog.current?.close()} className="btn-glass inline-flex min-h-[2.5rem] items-center rounded-full px-5 text-sm font-semibold">Cancel</button>
              <Submit pending={pending} tone="danger" pendingLabel="Unlinking…">Unlink account</Submit>
            </div>
          </form>
        </dialog>
      ) : null}
    </li>
  );
}

export function LinkedAccounts({ accounts, customerId, customerName, customerCode, canUnlink, formatWhen }: { accounts: LinkedAccount[]; customerId: string; customerName: string; customerCode: string | null; canUnlink: boolean; formatWhen: Record<string, string> }) {
  return (
    <ul className="flex flex-col gap-2" data-testid="linked-accounts">
      {accounts.map((a) => (
        <AccountRow key={a.user_id} account={a} customerId={customerId} customerName={customerName} customerCode={customerCode} when={formatWhen[a.user_id] ?? a.linked_at} canUnlink={canUnlink} />
      ))}
    </ul>
  );
}
