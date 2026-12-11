"use client";

/**
 * Customer profiles that belong together: (1) duplicates linked to the same website account, which the owner merges only by choosing to; (2) merges already made (a claim code, or the owner),
 * each with a clear impact preview and a reversal. Both actions are owner + second factor and are checked again by the database; a reversal that would need a guess is refused with the reason.
 */
import { useRef } from "react";
import { mergeProfilesAction, reverseMergeAction } from "@/lib/staff/actions";
import type { CustomerMergeOverview, CustomerMergeRow, MergeDuplicate } from "@/lib/staff/types";
import { Feedback, Submit, useStaffForm } from "./forms";

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

function Dialog({ id, title, children, onClose }: { id: string; title: string; children: React.ReactNode; onClose?: () => void }) {
  return (
    <div data-testid={id}>
      <h3 className="font-display text-lg font-semibold">{title}</h3>
      {children}
      {onClose ? null : null}
    </div>
  );
}

function DuplicateRow({ dup, customerId, customerName, canMerge }: { dup: MergeDuplicate; customerId: string; customerName: string; canMerge: boolean }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [state, action, pending] = useStaffForm(mergeProfilesAction);
  const blocked = dup.blockers.length > 0;
  // The destination is always the profile the customer created: no button on the staff-created profile's own page.
  const direction = dup.merge_here === true;
  return (
    <li className="rounded-glass-sm border border-border bg-white/[0.025] px-3.5 py-3 text-sm" data-testid="merge-duplicate">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <p className="font-medium text-white">{dup.full_name} <span className="font-mono text-xs text-text-muted">{dup.customer_code ?? ""}</span></p>
          <p className="mt-0.5 text-xs text-text-muted">
            Linked to the same website account · {plural(dup.orders, "order", "orders")} · {plural(dup.refunds, "refund", "refunds")} · {dup.points} points
          </p>
        </div>
        {canMerge && direction ? (
          <button type="button" onClick={() => dialog.current?.showModal()} className="btn-glass inline-flex min-h-[2.5rem] items-center rounded-full px-4 text-sm font-semibold" data-testid="merge-open">
            Merge into this profile
          </button>
        ) : (
          <p className="text-xs text-text-muted" data-testid="merge-direction-note">To merge, open the profile the customer created: profiles always merge into it.</p>
        )}
      </div>
      <Feedback state={state} />
      {canMerge && direction ? (
        <dialog ref={dialog} className="m-auto w-[min(92vw,30rem)] rounded-glass border border-border bg-surface-elevated p-5 text-white backdrop:bg-black/70" data-testid="merge-dialog">
          <form action={action} className="flex flex-col gap-4" noValidate>
            <input type="hidden" name="customer_id" value={customerId} />
            <input type="hidden" name="source_id" value={dup.customer_id} />
            <Dialog id="merge-impact" title="Merge these profiles?">
              <p className="mt-2 text-sm text-text-secondary">
                <span className="font-semibold text-white">{dup.full_name}</span> ({dup.customer_code ?? "no reference"}) will be merged into <span className="font-semibold text-white">{customerName}</span>:{" "}
                {plural(dup.orders, "order", "orders")}, {plural(dup.refunds, "refund", "refunds")} and {dup.points} points move to this profile with their numbers, dates and amounts unchanged.
                The other profile is archived and disappears from lists; you can reverse this later.
              </p>
              {blocked ? <p className="mt-2 text-sm text-error" data-testid="merge-blockers">Not possible yet: {dup.blockers.join("; ")}.</p> : null}
            </Dialog>
            <div className="flex flex-wrap justify-end gap-3">
              <button type="button" onClick={() => dialog.current?.close()} className="btn-glass inline-flex min-h-[2.5rem] items-center rounded-full px-5 text-sm font-semibold">Cancel</button>
              <Submit pending={pending} disabled={blocked} pendingLabel="Merging…">Merge profiles</Submit>
            </div>
          </form>
        </dialog>
      ) : null}
    </li>
  );
}

function MergeRow({ merge, customerId, customerName, canReverse, when }: { merge: CustomerMergeRow; customerId: string; customerName: string; canReverse: boolean; when: string }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [state, action, pending] = useStaffForm(reverseMergeAction);
  const active = merge.status === "active";
  const blocked = merge.blockers.length > 0;
  return (
    <li className="rounded-glass-sm border border-border bg-white/[0.025] px-3.5 py-3 text-sm" data-testid="merge-row" data-status={merge.status}>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <p className="font-medium text-white">
            {merge.source.full_name} <span className="font-mono text-xs text-text-muted">{merge.source.customer_code ?? ""}</span>
            <span className="ml-2 text-xs text-text-muted">{active ? "merged" : "merge reversed"}</span>
          </p>
          <p className="mt-0.5 text-xs text-text-muted">
            {when} · {merge.via === "claim_code" ? "by claim code" : "by the owner"} · {plural(merge.orders, "order", "orders")} · {merge.points} points
          </p>
        </div>
        {active && canReverse ? (
          <button type="button" onClick={() => dialog.current?.showModal()} className="btn-glass inline-flex min-h-[2.5rem] items-center rounded-full px-4 text-sm font-semibold text-error" data-testid="reverse-open">
            Reverse merge
          </button>
        ) : null}
      </div>
      <Feedback state={state} />
      {active && canReverse ? (
        <dialog ref={dialog} className="m-auto w-[min(92vw,30rem)] rounded-glass border border-border bg-surface-elevated p-5 text-white backdrop:bg-black/70" data-testid="reverse-dialog">
          <form action={action} className="flex flex-col gap-4" noValidate>
            <input type="hidden" name="customer_id" value={customerId} />
            <input type="hidden" name="merge_id" value={merge.merge_id} />
            <Dialog id="reverse-impact" title="Reverse this merge?">
              <p className="mt-2 text-sm text-text-secondary">
                <span className="font-semibold text-white">{merge.source.full_name}</span> ({merge.source.customer_code ?? "no reference"}, {merge.source.phone ?? "no phone"}) becomes a separate profile again.
                Its {plural(merge.orders, "order", "orders")}, {plural(merge.refunds, "refund", "refunds")} and {merge.points} points go back to it, and the website account immediately loses access to them (orders, payments, receipts and downloads): a claim link to this profile is removed, never restored.
                <span className="font-semibold text-white">{customerName}</span>&apos;s own profile, details and website sign-in are not changed. Nothing is deleted and no claim code is reused.
              </p>
              {blocked ? <p className="mt-2 text-sm text-error" data-testid="reverse-blockers">It cannot be reversed safely: {merge.blockers.join("; ")}.</p> : null}
            </Dialog>
            <div className="flex flex-wrap justify-end gap-3">
              <button type="button" onClick={() => dialog.current?.close()} className="btn-glass inline-flex min-h-[2.5rem] items-center rounded-full px-5 text-sm font-semibold">Cancel</button>
              <Submit pending={pending} tone="danger" disabled={blocked} pendingLabel="Reversing…">Reverse merge</Submit>
            </div>
          </form>
        </dialog>
      ) : null}
    </li>
  );
}

export function CustomerMerges({ overview, customerId, customerName, canAct, whens }: { overview: CustomerMergeOverview; customerId: string; customerName: string; canAct: boolean; whens: Record<string, string> }) {
  return (
    <div className="flex flex-col gap-4" data-testid="customer-merges">
      {overview.duplicates.length > 0 ? (
        <div>
          <h3 className="mb-2 text-xs font-semibold uppercase tracking-[0.14em] text-text-muted">Other profiles linked to this account</h3>
          <ul className="flex flex-col gap-2">
            {overview.duplicates.map((d) => (
              <DuplicateRow key={d.customer_id} dup={d} customerId={customerId} customerName={customerName} canMerge={canAct} />
            ))}
          </ul>
        </div>
      ) : null}
      {overview.merges.length > 0 ? (
        <div>
          <h3 className="mb-2 text-xs font-semibold uppercase tracking-[0.14em] text-text-muted">Merged profiles</h3>
          <ul className="flex flex-col gap-2">
            {overview.merges.map((m) => (
              <MergeRow key={m.merge_id} merge={m} customerId={customerId} customerName={customerName} canReverse={canAct} when={whens[m.merge_id] ?? m.merged_at} />
            ))}
          </ul>
        </div>
      ) : null}
    </div>
  );
}
