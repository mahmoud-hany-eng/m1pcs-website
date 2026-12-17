"use client";

/**
 * The selection of the Customers and Orders pages, held in the browser. One small external store (no library): what is ticked, whether the page is in selection mode,
 * and which deletion dialog is open.
 *
 * Rules the pages rely on (each one is covered by a test):
 *   - What is selected is an explicit list of record ids. Nothing is selected "by rule": "Select all matching" fetches the ids once and keeps them.
 *   - Changing the page or the sort keeps the selection (the same records, another view). Changing what the person is LOOKING AT (the search, the status, the period) clears it,
 *     and says so. A hard reload clears it too: ids live in memory only, so a selection can never come back unseen. Only the mode (on/off) survives a reload.
 *   - Customers and orders keep separate selections, because they are different lists.
 */
import { useCallback, useSyncExternalStore } from "react";
import { MAX_SELECTION, type SelectionKind } from "@/lib/staff/selection";

export interface KindState {
  mode: boolean;
  /** The search/filter the current ids belong to (see customersScopeKey / ordersScopeKey); null before the page said. */
  scope: string | null;
  ids: readonly string[];
  /** How many records matched when "Select all matching" was pressed (so the counter can say "of N matching"); null otherwise. */
  matching: number | null;
  /** A plain sentence about something the store did without being asked (the selection was cleared because the search changed). */
  notice: string | null;
}
export interface DeletionRequest {
  kind: SelectionKind;
  customers: readonly string[];
  orders: readonly string[];
  /** What the dialog calls it while it loads: "order O-2611-00001", "3 customers". */
  label: string;
}
export interface SelectionState {
  customers: KindState;
  orders: KindState;
  dialog: DeletionRequest | null;
}

const MODE_KEY = "m1.selection.mode.v1";
const emptyKind = (mode = false): KindState => ({ mode, scope: null, ids: [], matching: null, notice: null });
const SERVER_STATE: SelectionState = { customers: emptyKind(), orders: emptyKind(), dialog: null };

let state: SelectionState = SERVER_STATE;
let loaded = false;
const listeners = new Set<() => void>();

function readModes(): { customers: boolean; orders: boolean } {
  try {
    const parsed = JSON.parse(window.sessionStorage.getItem(MODE_KEY) ?? "{}") as { customers?: unknown; orders?: unknown };
    return { customers: parsed.customers === true, orders: parsed.orders === true };
  } catch {
    return { customers: false, orders: false };
  }
}
function writeModes(): void {
  try {
    window.sessionStorage.setItem(MODE_KEY, JSON.stringify({ customers: state.customers.mode, orders: state.orders.mode }));
  } catch {
    /* private window or blocked storage: the mode simply does not survive a reload */
  }
}
function ensureLoaded(): void {
  if (loaded || typeof window === "undefined") return;
  loaded = true;
  const modes = readModes();
  state = { ...state, customers: emptyKind(modes.customers), orders: emptyKind(modes.orders) };
}
function set(next: SelectionState): void {
  state = next;
  writeModes();
  for (const listener of listeners) listener();
}
const update = (kind: SelectionKind, change: (current: KindState) => KindState): void => {
  ensureLoaded();
  set({ ...state, [kind]: change(state[kind]) });
};

export const selectionStore = {
  subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
  getSnapshot(): SelectionState {
    ensureLoaded();
    return state;
  },
  getServerSnapshot(): SelectionState {
    return SERVER_STATE;
  },
  enter: (kind: SelectionKind) => update(kind, (k) => ({ ...k, mode: true, notice: null })),
  /** Leaves selection mode and forgets everything that was ticked. */
  exit: (kind: SelectionKind) => update(kind, () => emptyKind(false)),
  clear: (kind: SelectionKind) => update(kind, (k) => ({ ...k, ids: [], matching: null, notice: null })),
  toggle: (kind: SelectionKind, id: string) =>
    update(kind, (k) => {
      const has = k.ids.includes(id);
      if (!has && k.ids.length >= MAX_SELECTION) return { ...k, notice: `At most ${MAX_SELECTION} can be selected at once.` };
      return { ...k, ids: has ? k.ids.filter((x) => x !== id) : [...k.ids, id], matching: null, notice: null };
    }),
  /** Ticks (on = true) or unticks (on = false) these ids; the others stay as they were. Stops, and says so, at the limit. */
  setMany: (kind: SelectionKind, ids: readonly string[], on: boolean) =>
    update(kind, (k) => {
      if (!on) {
        const drop = new Set(ids);
        return { ...k, ids: k.ids.filter((x) => !drop.has(x)), matching: null, notice: null };
      }
      const merged = [...new Set([...k.ids, ...ids])];
      if (merged.length > MAX_SELECTION) return { ...k, notice: `At most ${MAX_SELECTION} can be selected at once. Nothing was added.` };
      return { ...k, ids: merged, matching: null, notice: null };
    }),
  /** "Select all N matching": replaces the selection with exactly these ids. */
  replace: (kind: SelectionKind, ids: readonly string[], matching: number) => update(kind, (k) => ({ ...k, mode: true, ids: [...new Set(ids)], matching, notice: null })),
  notice: (kind: SelectionKind, message: string | null) => update(kind, (k) => ({ ...k, notice: message })),
  /**
   * The page says what it is showing. The first call only remembers it; a later, different scope means the person changed the search or a filter, so the ticked records no
   * longer belong to what is on screen: they are cleared, and the bar says so.
   */
  setScope: (kind: SelectionKind, scope: string) =>
    update(kind, (k) => {
      if (k.scope === scope) return k;
      if (k.scope === null || k.ids.length === 0) return { ...k, scope };
      return { ...k, scope, ids: [], matching: null, notice: "The search or filters changed, so the selection was cleared." };
    }),
  open: (request: DeletionRequest) => {
    ensureLoaded();
    set({ ...state, dialog: request });
  },
  closeDialog: () => {
    ensureLoaded();
    set({ ...state, dialog: null });
  },
  /** After a deletion: the ticked records are gone, so leave selection mode and close the dialog. */
  finish: (kind: SelectionKind) => {
    ensureLoaded();
    set({ ...state, [kind]: emptyKind(false), dialog: null });
  },
};

export function useSelectionState(): SelectionState {
  return useSyncExternalStore(selectionStore.subscribe, selectionStore.getSnapshot, selectionStore.getServerSnapshot);
}
/** One list's selection, with the actions bound to it. */
export function useSelection(kind: SelectionKind) {
  const all = useSelectionState();
  const own = all[kind];
  const toggle = useCallback((id: string) => selectionStore.toggle(kind, id), [kind]);
  return { ...own, count: own.ids.length, has: (id: string) => own.ids.includes(id), toggle };
}

/**
 * "Verify your authenticator before deleting": the person leaves for the staff verification page and comes back. What they were about to delete is remembered in THIS tab (session storage, never an
 * address and never sent anywhere), for a few minutes, so the dialog can open again with a FRESH impact preview. Nothing is deleted by coming back: the person confirms again.
 */
const REOPEN_KEY = "m1.reopen.delete.v1";
const REOPEN_MAX_AGE_MS = 15 * 60_000;
export function rememberDeletionRequest(request: DeletionRequest): void {
  try {
    window.sessionStorage.setItem(REOPEN_KEY, JSON.stringify({ ...request, at: Date.now() }));
  } catch {
    /* storage blocked: the person simply opens the dialog again by hand */
  }
}
export function takeRememberedDeletion(kind: SelectionKind): DeletionRequest | null {
  try {
    const raw = window.sessionStorage.getItem(REOPEN_KEY);
    if (!raw) return null;
    window.sessionStorage.removeItem(REOPEN_KEY);
    const v = JSON.parse(raw) as Partial<DeletionRequest> & { at?: unknown };
    const ids = (x: unknown): x is string[] => Array.isArray(x) && x.length <= MAX_SELECTION && x.every((e) => typeof e === "string" && /^[0-9a-f-]{36}$/i.test(e));
    if (v.kind !== kind || typeof v.at !== "number" || Date.now() - v.at > REOPEN_MAX_AGE_MS || !ids(v.customers) || !ids(v.orders) || typeof v.label !== "string") return null;
    return { kind, customers: v.customers, orders: v.orders, label: v.label.slice(0, 120) };
  } catch {
    return null;
  }
}
