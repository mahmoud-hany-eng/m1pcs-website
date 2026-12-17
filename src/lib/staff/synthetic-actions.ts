"use server";
import "server-only";

/**
 * Server Actions of the synthetic test-data cleanup (DEV only; docs/project-memory/architecture/SYNTHETIC_CLEANUP.md). Every action, without exception:
 *   1. goes through `run()`, which asks `requireStaff` first (404 when the admin area is off or the person is not staff, a sign-in or second-factor page otherwise);
 *   2. then asks the environment gate (SYNTHETIC_CLEANUP_ENABLED, never on Production, the project it names must be the one this website is connected to) and the permission
 *      `synthetic.cleanup`, which only the owner holds, BEFORE any database call is made;
 *   3. reads its form on the server and takes nothing from it but a record id, the fingerprint of the preview the person saw, the words they typed and one acknowledgement;
 *      the impact, the confirmation phrase and every decision are the DATABASE's, recomputed under a lock;
 *   4. calls ONE function through the staff gateway, which authorizes again in PostgreSQL (permission, second factor, enabled marker);
 *   5. answers with a fixed sentence or a business-rule message written for staff, never a raw database error.
 * There is no "delete all" and no way to name a table or a column. The Customers and Orders pages (PLAT-0010) add three more actions, with the same five rules: a PREVIEW of a
 * selection (read only), a RESOLVER that turns "select all matching" into an explicit list of ids (read only: it only reads the same list the page shows), and the
 * DELETION of a selection, which names its ids explicitly (at most 500 customers and 500 orders), carries the preview's fingerprint and the typed words, and is
 * recomputed, checked and done in ONE transaction by the database: all of it or none of it.
 */
import { revalidatePath } from "next/cache";
import { requireStaff, type StaffContext } from "./session";
import { echoValues, type StaffFormState } from "./form-state";
import { DENIED, failureState } from "./outcomes";
import { GATE_MESSAGE, RECORDS_DELETE_PERMISSION, SYNTHETIC_CLEANUP_PERMISSION, describeAccountOutcome, describeResult, isAccountMode, readDeletionForm, readSelectionDeletionForm, syntheticCleanupGate, type CleanupPreview } from "./synthetic-cleanup";
import { cleanSelection, MAX_SELECTION, RESOLVE_PAGE_SIZE } from "./selection";
import { parseCustomersListQuery } from "./customers-list";
import { ORDER_STATUS_OPTIONS, parseOrdersListQuery } from "./orders-list";

const BAD_FORM: StaffFormState = { status: "error", message: "The form was incomplete. Nothing was deleted." };

/** Runs one action as the verified owner, with the gate and the permission checked first, and turns every failure into a safe message. */
async function run(nextPath: string, formData: FormData, work: (ctx: StaffContext) => Promise<StaffFormState>, allowAdmin = false): Promise<StaffFormState> {
  const ctx = await requireStaff(nextPath);
  // Whatever goes wrong, what was typed goes back to the form (never the confirmation words: echoValues leaves those out).
  const failed = (state: StaffFormState): StaffFormState => (state.status === "error" && !state.values ? { ...state, values: echoValues(formData) } : state);
  // Administrative deletion (records.delete) needs neither the DEV-only gate nor its permission; the selection actions are the only ones that may take this path.
  if (!(allowAdmin && ctx.can(RECORDS_DELETE_PERMISSION))) {
    const gate = syntheticCleanupGate(process.env);
    if (!gate.available) return failed({ status: "error", message: GATE_MESSAGE[gate.reason] });
    // The database checks the permission again; this only avoids a round trip and gives a clear message.
    if (!ctx.can(SYNTHETIC_CLEANUP_PERMISSION)) return failed({ status: "error", message: DENIED });
  }
  try {
    return failed(await work(ctx));
  } catch (error) {
    return failed(failureState(error));
  }
}

const refreshEverything = () => {
  // A deletion changes what every list and total shows.
  for (const path of ["/admin", "/admin/customers", "/admin/orders", "/admin/payments", "/admin/loyalty", "/admin/import", "/admin/audit", "/admin/test-data"]) revalidatePath(path);
};

export async function deleteTestCustomerAction(_previous: StaffFormState, formData: FormData): Promise<StaffFormState> {
  const form = readDeletionForm(formData, "customer_id");
  return run(`/admin/test-data/customers/${form?.id ?? ""}`, formData, async ({ api }) => {
    if (!form) return BAD_FORM;
    const result = await api.syntheticCustomerDelete(form.id, form.fingerprint, form.typed, form.acknowledge);
    refreshEverything();
    return { status: "success", ...describeResult(result) };
  });
}

export async function deleteImportBatchAction(_previous: StaffFormState, formData: FormData): Promise<StaffFormState> {
  const form = readDeletionForm(formData, "batch_id");
  return run(`/admin/test-data/batches/${form?.id ?? ""}`, formData, async ({ api }) => {
    if (!form) return BAD_FORM;
    const result = await api.syntheticBatchDelete(form.id, form.fingerprint, form.typed, form.acknowledge);
    refreshEverything();
    return { status: "success", ...describeResult(result) };
  });
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------
// The Customers and Orders pages: select, preview, delete
// ---------------------------------------------------------------------------------------------------------------------------------------------------
/** `verify` is true when the only thing missing is a fresh authenticator check (not a permission): the screen then offers "Verify now". */
export type SelectionPreviewState = { ok: true; preview: CleanupPreview } | { ok: false; message: string; verify?: boolean };
export type ResolveMatchingState = { ok: true; ids: string[]; total: number } | { ok: false; message: string };

const BAD_SELECTION = `The selection was empty or too large. At most ${MAX_SELECTION} customers and ${MAX_SELECTION} orders can be deleted at once.`;

/** The same four checks as `run()`, for the two read-only actions that answer with data instead of a form state. */
async function guarded<T extends { ok: boolean }>(nextPath: string, work: (ctx: StaffContext) => Promise<T>): Promise<T | { ok: false; message: string; verify?: boolean }> {
  const ctx = await requireStaff(nextPath);
  if (!ctx.can(RECORDS_DELETE_PERMISSION)) {
    const gate = syntheticCleanupGate(process.env);
    if (!gate.available) return { ok: false, message: GATE_MESSAGE[gate.reason] };
    if (!ctx.can(SYNTHETIC_CLEANUP_PERMISSION)) return { ok: false, message: DENIED };
  }
  try {
    return await work(ctx);
  } catch (error) {
    const failed = failureState(error);
    return { ok: false, message: failed.status === "error" && failed.message ? failed.message : "Something went wrong. Nothing was changed.", ...(failed.status === "error" && failed.verify ? { verify: true } : {}) };
  }
}

/** What deleting these customers and orders would do, exactly. Read only: nothing is changed by asking. */
export async function previewSelectionAction(customerIds: unknown, orderIds: unknown, accountMode?: unknown): Promise<SelectionPreviewState> {
  return guarded("/admin/customers", async ({ api, can }) => {
    const ids = cleanSelection(customerIds, orderIds);
    if (!ids) return { ok: false as const, message: BAD_SELECTION };
    if (!can(RECORDS_DELETE_PERMISSION)) return { ok: true as const, preview: await api.syntheticSelectionPreview(ids.customers, ids.orders) };
    // With a choice about the website login (PLAT-0023) the database recomputes the whole plan for that choice; without one it is the plan as before.
    return { ok: true as const, preview: isAccountMode(accountMode) ? await api.recordsPreviewChoice(ids.customers, ids.orders, accountMode) : await api.recordsPreview(ids.customers, ids.orders) };
  });
}

const CUSTOMER_FILTER_KEYS = ["q"] as const;
const ORDER_FILTER_KEYS = ["q", "status", "year", "month", "from", "to"] as const;
const TOO_MANY = (total: number) => `${total.toLocaleString("en-US")} records match. At most ${MAX_SELECTION} can be selected at once: narrow the search or the filters first.`;

/**
 * "Select all N matching": the ids of EVERY record the list shows for this search and these filters, read page by page through the same database function the page uses (so the
 * two can never disagree), and handed back as an explicit list. Nothing is selected by a rule: the browser holds these ids, shows how many there are, and the deletion names them.
 */
export async function resolveMatchingAction(kind: unknown, filters: unknown): Promise<ResolveMatchingState> {
  return guarded(kind === "orders" ? "/admin/orders" : "/admin/customers", async ({ api, can }) => {
    if ((kind !== "customers" && kind !== "orders") || typeof filters !== "object" || filters === null) return { ok: false as const, message: "That request was not understood. Nothing was selected." };
    const keys: readonly string[] = kind === "customers" ? CUSTOMER_FILTER_KEYS : ORDER_FILTER_KEYS;
    const raw: Record<string, string> = {};
    for (const [key, value] of Object.entries(filters as Record<string, unknown>)) if (keys.includes(key) && typeof value === "string" && value.length <= 120) raw[key] = value;

    type PageOf = { total: number; pages: number; rows: { id: string }[] };
    let fetchPage: (page: number) => Promise<PageOf>;
    if (kind === "customers") {
      const query = parseCustomersListQuery(raw, { canSeeSpend: can("orders.read") });
      fetchPage = (page) => api.listCustomersPage({ search: query.q || null, sort: "oldest", page, pageSize: RESOLVE_PAGE_SIZE });
    } else {
      const { query, error } = parseOrdersListQuery(raw, ORDER_STATUS_OPTIONS.map(([code]) => code), { canSeeFinance: can("finance.read") });
      if (error) return { ok: false as const, message: error };
      fetchPage = (page) =>
        api.listOrdersOverview({ search: query.q || null, status: query.status || null, year: query.year, month: query.month, from: query.from, to: query.to, sort: "oldest", page, pageSize: RESOLVE_PAGE_SIZE });
    }
    const first = await fetchPage(1);
    if (first.total === 0) return { ok: false as const, message: "Nothing matches, so nothing was selected." };
    if (first.total > MAX_SELECTION) return { ok: false as const, message: TOO_MANY(first.total) };
    const ids = new Set(first.rows.map((row) => row.id));
    for (let page = 2; page <= first.pages; page += 1) for (const row of (await fetchPage(page)).rows) ids.add(row.id);
    // The list can change between two page reads (a record added or removed): then the number would not be true, so nothing is selected.
    if (ids.size !== first.total) return { ok: false as const, message: "The list changed while it was being read. Nothing was selected; try again." };
    return { ok: true as const, ids: [...ids], total: first.total };
  });
}

/**
 * Permanently deletes the selection the person previewed and confirmed. All of it or none of it.
 * This action deliberately does NOT revalidate any page. Measured on the disposable stack (PLAT-0023): the delete itself answers in about 150 ms, but revalidating the page that holds the dialog made the
 * response carry the whole re-rendered list (about 296 KB), and the browser's pending state never settled, so the dialog stayed on "Deleting…" although the records were already gone. Every admin page is
 * rendered per request (nothing is cached), so the dialog refreshes the list itself, in the background, after it has shown the outcome.
 */
export async function deleteSelectionAction(_previous: StaffFormState, formData: FormData): Promise<StaffFormState> {
  const form = readSelectionDeletionForm(formData);
  const mode = formData.get("account_mode");
  return run("/admin/customers", formData, async ({ api, can }) => {
    if (!form) return BAD_FORM;
    if (!can(RECORDS_DELETE_PERMISSION)) {
      const result = await api.syntheticSelectionDelete(form.customers, form.orders, form.fingerprint, form.typed, form.acknowledge);
      return { status: "success", ...describeResult(result) };
    }
    // A choice that is not one of the two is refused before any database call; no choice at all is the plan as before (a linked website login blocks it).
    if (mode !== null && mode !== "" && !isAccountMode(mode)) return BAD_FORM;
    const result = isAccountMode(mode)
      ? await api.recordsDeleteChoice(form.customers, form.orders, form.fingerprint, form.typed, mode)
      : await api.recordsDelete(form.customers, form.orders, form.fingerprint, form.typed);
    const described = describeResult(result);
    return { status: "success", message: described.message, details: [...described.details, ...(result.account_outcome ? describeAccountOutcome(result.account_outcome) : [])] };
  }, true);
}
