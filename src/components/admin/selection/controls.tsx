"use client";

/**
 * The Select and Delete controls of the Customers and Orders pages. They only ever draw, and only ever ask: ticking a box changes nothing in the database, the delete icon and
 * "Delete selected" only open the confirmation dialog, and the dialog (delete-dialog.tsx) is where anything can actually happen, after a preview and typed words.
 * The pages draw these components only for the owner, on the synthetic DEV database, when the cleanup is installed and switched on (see deletion-controls.ts); anywhere else the pages are exactly what they were.
 */
import { useEffect, useRef, useState, useTransition, type ReactNode } from "react";
import { resolveMatchingAction } from "@/lib/staff/synthetic-actions";
import { counterText, MAX_SELECTION, type SelectionKind } from "@/lib/staff/selection";
import { DeleteDialog } from "./delete-dialog";
import { selectionStore, takeRememberedDeletion, useSelection, useSelectionState } from "./store";

const NOUN: Record<SelectionKind, { one: string; many: string }> = {
  customers: { one: "customer", many: "customers" },
  orders: { one: "order", many: "orders" },
};

/** Wraps the list: tells its table and cards (through `data-select`) whether the page is in selection mode, so the checkbox column and the delete icons swap without a re-render of the server page. */
export function SelectableRegion({ kind, children }: { kind: SelectionKind; children: ReactNode }) {
  const { mode } = useSelection(kind);
  return (
    <div className="group/sel" data-select={mode ? "on" : "off"} data-testid={`${kind}-selectable`}>
      {children}
      {/* room for the phone's action strip, so it never covers the last row */}
      {mode ? <div className="h-20 sm:hidden" aria-hidden="true" /> : null}
    </div>
  );
}

/** The Select button next to New customer / New order. Turns selection mode on; while it is on the same button turns it off. */
export function SelectModeButton({ kind }: { kind: SelectionKind }) {
  const { mode } = useSelection(kind);
  return (
    <button
      type="button"
      aria-pressed={mode}
      onClick={() => (mode ? selectionStore.exit(kind) : selectionStore.enter(kind))}
      className="btn-sheen btn-glass inline-flex items-center justify-center gap-2 rounded-full px-4 py-2 text-sm font-semibold"
      data-testid={`${kind}-select-button`}
    >
      <svg aria-hidden="true" viewBox="0 0 20 20" className="h-4 w-4" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
        <rect x="3" y="3" width="14" height="14" rx="3" />
        {mode ? <path d="m6.5 10 2.5 2.5L13.5 7.5" /> : null}
      </svg>
      {mode ? "Cancel selection" : "Select"}
    </button>
  );
}

/** Tells the store what the page is showing, so a changed search or filter clears the selection (and says so) while a changed page or sort keeps it. Draws nothing. */
export function ScopeGuard({ kind, scope }: { kind: SelectionKind; scope: string }) {
  useEffect(() => {
    selectionStore.setScope(kind, scope);
  }, [kind, scope]);
  return null;
}

/** The box in the table header: ticks or unticks every record on THIS page (not the other pages). */
export function SelectPageBox({ kind, pageIds }: { kind: SelectionKind; pageIds: readonly string[] }) {
  const { ids } = useSelection(kind);
  const box = useRef<HTMLInputElement>(null);
  const on = pageIds.filter((id) => ids.includes(id)).length;
  const all = pageIds.length > 0 && on === pageIds.length;
  useEffect(() => {
    if (box.current) box.current.indeterminate = on > 0 && !all;
  }, [on, all]);
  return (
    <label className="inline-flex h-9 w-9 cursor-pointer items-center justify-center">
      <input
        ref={box}
        type="checkbox"
        checked={all}
        onChange={() => selectionStore.setMany(kind, pageIds, !all)}
        aria-label={`Select all ${pageIds.length} ${NOUN[kind].many} on this page`}
        className="h-[1.15rem] w-[1.15rem] accent-[rgb(var(--color-primary))]"
        data-testid={`${kind}-select-page`}
      />
    </label>
  );
}

/** The checkbox of one row (table) or one card (phone). */
export function RowSelect({ kind, id, label }: { kind: SelectionKind; id: string; label: string }) {
  const { has, toggle } = useSelection(kind);
  return (
    <label className="inline-flex h-9 w-9 cursor-pointer items-center justify-center">
      <input
        type="checkbox"
        checked={has(id)}
        onChange={() => toggle(id)}
        aria-label={`Select ${label}`}
        className="h-[1.15rem] w-[1.15rem] accent-[rgb(var(--color-primary))]"
        data-testid={`${kind}-select-row`}
        data-id={id}
      />
    </label>
  );
}

/** The delete icon beside one record. Opens the confirmation dialog for just that record; nothing is deleted by pressing it. */
export function RowDelete({ kind, id, label }: { kind: SelectionKind; id: string; label: string }) {
  return (
    <button
      type="button"
      onClick={() =>
        selectionStore.open({ kind, customers: kind === "customers" ? [id] : [], orders: kind === "orders" ? [id] : [], label: `${NOUN[kind].one} ${label}` })
      }
      aria-label={`Delete ${NOUN[kind].one} ${label}`}
      title={`Delete ${label}`}
      className="btn-glass inline-flex h-9 w-9 items-center justify-center rounded-full text-text-secondary transition-colors hover:text-error focus-visible:text-error"
      data-testid={`${kind}-delete-row`}
      data-id={id}
    >
      <svg aria-hidden="true" viewBox="0 0 20 20" className="h-4 w-4" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
        <path d="M3.5 5.5h13M8 5.5V4a1 1 0 0 1 1-1h2a1 1 0 0 1 1 1v1.5M5.5 5.5l.8 10a1.5 1.5 0 0 0 1.5 1.4h4.4a1.5 1.5 0 0 0 1.5-1.4l.8-10M8.5 9v5M11.5 9v5" />
      </svg>
    </button>
  );
}

/**
 * The bar of selection mode: how many are ticked (and how many are on this page and how many match in all), select this page / select all matching / deselect all, the red
 * "Delete selected" and the way out. "This page" and "all matching" are two different buttons with the number of records on each, so the two can never be confused.
 */
export function SelectionBar({ kind, pageIds, total, filters }: { kind: SelectionKind; pageIds: readonly string[]; total: number; filters: Readonly<Record<string, string>> }) {
  const sel = useSelection(kind);
  const [pending, startTransition] = useTransition();
  const [problem, setProblem] = useState<string | null>(null);
  if (!sel.mode) return null;

  const onPage = pageIds.filter((id) => sel.ids.includes(id)).length;
  const moreThanPage = total > pageIds.length;
  const tooMany = total > MAX_SELECTION;
  const allMatchingTicked = sel.matching !== null && sel.matching === total && sel.count === total;

  const selectMatching = () => {
    setProblem(null);
    startTransition(async () => {
      const answer = await resolveMatchingAction(kind, { ...filters });
      if (answer.ok) selectionStore.replace(kind, answer.ids, answer.total);
      else setProblem(answer.message);
    });
  };
  const requestDelete = () =>
    selectionStore.open({
      kind,
      customers: kind === "customers" ? sel.ids : [],
      orders: kind === "orders" ? sel.ids : [],
      label: `${sel.count} ${sel.count === 1 ? NOUN[kind].one : NOUN[kind].many}`,
    });

  const button = "btn-sheen btn-glass inline-flex min-h-[2.5rem] items-center justify-center rounded-full px-4 text-sm font-semibold disabled:cursor-not-allowed disabled:opacity-50";
  return (
    <div className="glass glass-flat mb-4 flex flex-col gap-3 p-3 sm:sticky sm:top-20 sm:z-20 sm:p-4" role="region" aria-label={`Selection of ${NOUN[kind].many}`} data-testid={`${kind}-selection-bar`}>
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        <p className="text-sm font-semibold text-white" aria-live="polite" data-testid="selection-counter">
          {counterText(kind, sel.count, total)}
          {sel.count > 0 && onPage !== sel.count ? <span className="font-normal text-text-secondary"> · {onPage} on this page</span> : null}
          {allMatchingTicked ? <span className="font-normal text-text-secondary"> · everything that matches</span> : null}
        </p>
        <p className="text-xs text-text-muted">Nothing is deleted until you confirm.</p>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" className={button} onClick={() => selectionStore.setMany(kind, pageIds, true)} disabled={pageIds.length === 0 || pending} data-testid="select-this-page">
          Select all on this page ({pageIds.length})
        </button>
        {moreThanPage ? (
          <button
            type="button"
            className={button}
            onClick={selectMatching}
            disabled={pending || tooMany || allMatchingTicked}
            title={tooMany ? `At most ${MAX_SELECTION} can be selected at once. Narrow the search or the filters.` : undefined}
            data-testid="select-all-matching"
          >
            {pending ? "Selecting…" : `Select all ${total.toLocaleString("en-US")} matching`}
          </button>
        ) : null}
        <button type="button" className={button} onClick={() => selectionStore.clear(kind)} disabled={sel.count === 0 || pending} data-testid="deselect-all">
          Deselect all
        </button>
        <button
          type="button"
          onClick={requestDelete}
          disabled={sel.count === 0 || pending}
          className="btn-sheen btn-red inline-flex min-h-[2.5rem] items-center justify-center rounded-full px-5 text-sm font-semibold disabled:cursor-not-allowed disabled:opacity-50 sm:ml-auto"
          data-testid="delete-selected"
        >
          Delete selected{sel.count > 0 ? ` (${sel.count})` : ""}
        </button>
        <button type="button" className={button} onClick={() => selectionStore.exit(kind)} data-testid="exit-selection">
          Exit selection
        </button>
      </div>
      {moreThanPage && tooMany ? (
        <p className="text-xs text-text-muted">{total.toLocaleString("en-US")} records match. At most {MAX_SELECTION} can be selected at once: narrow the search or the filters to select them all.</p>
      ) : null}
      {sel.count > 0 ? (
        <div
          className="fixed inset-x-3 bottom-3 z-30 flex items-center justify-between gap-3 rounded-glass border border-border-strong bg-surface-elevated/95 p-3 shadow-[0_16px_40px_-12px_rgb(0_0_0/0.9)] backdrop-blur sm:hidden"
          data-testid="selection-strip"
        >
          <span className="min-w-0 text-sm font-semibold text-white">{sel.count} selected</span>
          <button type="button" onClick={requestDelete} disabled={pending} className="btn-sheen btn-red inline-flex min-h-[2.5rem] items-center justify-center rounded-full px-5 text-sm font-semibold" data-testid="delete-selected-strip">
            Delete selected ({sel.count})
          </button>
        </div>
      ) : null}
      {problem ? (
        <p role="alert" className="text-sm text-error" data-testid="selection-problem">
          {problem}
        </p>
      ) : null}
      {sel.notice ? (
        <p role="status" className="text-sm text-warning" data-testid="selection-notice">
          {sel.notice}
        </p>
      ) : null}
    </div>
  );
}

/** Renders the confirmation dialog while one is open for this list. One per page. */
export function DeletionHost({ kind }: { kind: SelectionKind }) {
  const { dialog } = useSelectionState();
  // Back from the authenticator check: open the dialog the person was in, with a fresh preview (opening it deletes nothing).
  useEffect(() => {
    const back = takeRememberedDeletion(kind);
    if (back) selectionStore.open(back);
  }, [kind]);
  if (!dialog || dialog.kind !== kind) return null;
  return <DeleteDialog request={dialog} />;
}
