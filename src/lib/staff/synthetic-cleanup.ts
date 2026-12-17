/**
 * Synthetic test-data cleanup: the website's side of the DEV-only tool (supabase/dev-only/synthetic-cleanup, docs/project-memory/architecture/SYNTHETIC_CLEANUP.md).
 *
 * Nothing in this file can delete anything. It decides whether the tool may be SHOWN, and describes what the database answers.
 *
 * The gate has four independent parts and ALL of them must be true. Any one of them being false hides the pages (the site's ordinary 404) and stops
 * every action before a database call is made:
 *   1. SYNTHETIC_CLEANUP_ENABLED is exactly "true" (off by default, like every other switch of the admin area);
 *   2. the deployment is NOT Production (VERCEL_ENV=production always wins: the variable is ignored there, so setting it cannot switch the tool on);
 *   3. SYNTHETIC_CLEANUP_PROJECT_REF names a project (a short id, never a secret) ...
 *   4. ... and it is the project this website is connected to (the first part of the NEXT_PUBLIC_SUPABASE_URL host). A copy of a Preview's settings
 *      pointed at another database stops working.
 * The database has its own, separate gate (the functions exist only where supabase/dev-only/synthetic-cleanup/install.sql was run by hand, the marker must be
 * enabled, and the permission synthetic.cleanup is owner-only with a second factor). A static test proves no migration can carry the tool anywhere.
 */
import { deploymentMode } from "@/lib/platform/deployment-mode";
import { formatQar } from "@/lib/platform/money";
import { cleanSelection } from "./selection";
import { isUuid } from "./validation";

export type EnvSource = Readonly<Record<string, string | undefined>>;

export const SYNTHETIC_CLEANUP_PERMISSION = "synthetic.cleanup";

export type CleanupGateReason = "enabled" | "flag_off" | "blocked_in_production" | "project_not_named" | "project_mismatch";
export type CleanupGate = { available: true; reason: "enabled" } | { available: false; reason: Exclude<CleanupGateReason, "enabled"> };

/** The Supabase project reference in an API URL (https://<ref>.supabase.co), or null for anything else (a local stack, a custom domain). */
export function projectRefOf(url: string | undefined): string | null {
  if (!url) return null;
  try {
    const host = new URL(url.trim()).hostname.toLowerCase();
    const match = /^([a-z0-9]{8,40})\.supabase\.co$/.exec(host);
    return match ? match[1] : null;
  } catch {
    return null;
  }
}

export function syntheticCleanupGate(env: EnvSource): CleanupGate {
  if (env.VERCEL_ENV === "production") return { available: false, reason: "blocked_in_production" };
  // only a plain development deployment may show the DEV-only tool: never an operational one, never one that reaches the operational database
  if (deploymentMode(env).mode !== "development") return { available: false, reason: "blocked_in_production" };
  if (env.SYNTHETIC_CLEANUP_ENABLED !== "true") return { available: false, reason: "flag_off" };
  const named = (env.SYNTHETIC_CLEANUP_PROJECT_REF ?? "").trim().toLowerCase();
  if (!/^[a-z0-9]{8,40}$/.test(named)) return { available: false, reason: "project_not_named" };
  if (projectRefOf(env.NEXT_PUBLIC_SUPABASE_URL) !== named) return { available: false, reason: "project_mismatch" };
  return { available: true, reason: "enabled" };
}

/** Targeted administrative deletion of customers and orders (owner only). It does not depend on the DEV-only cleanup or its marker. */
export const RECORDS_DELETE_PERMISSION = "records.delete";

export const isSyntheticCleanupAvailable = (env: EnvSource): boolean => syntheticCleanupGate(env).available;

/** What the page says when the tool is not available. Fixed text: it never names a variable's value. */
export const GATE_MESSAGE: Record<Exclude<CleanupGateReason, "enabled">, string> = {
  flag_off: "Test-data cleanup is not switched on for this website.",
  blocked_in_production: "Test-data cleanup is never available on Production.",
  project_not_named: "Test-data cleanup is not configured for this website.",
  project_mismatch: "Test-data cleanup is configured for a different database than the one this website is connected to.",
};

// ---------------------------------------------------------------------------------------------------------------------------------------------------
// What the database answers (the shapes of admin.synthetic_*; see supabase/dev-only/synthetic-cleanup/install.sql)
// ---------------------------------------------------------------------------------------------------------------------------------------------------
export interface CleanupBlocker {
  code: string;
  message: string;
  rows: number;
}
export interface CleanupTableRow {
  step: number;
  table: string;
  label: string;
  rows: number;
  digest: string;
}
export interface CleanupGuard {
  table: string;
  trigger: string;
  function: string;
}
export interface CleanupCustomerLine {
  id: string;
  code: string;
  name: string;
  action: "delete" | "keep";
  looks_synthetic: boolean;
  reasons: string[];
  balance_points?: number;
  /** For a profile that stays: the net points of the loyalty entries that leave with the orders removed from it (can be negative when points had been spent on them). */
  award_points?: number;
  /** How many orders of this customer are involved (deleted with it, or removed from a profile that stays). */
  orders?: number;
}
export interface CleanupAccountLine {
  user_id: string;
  email_masked: string | null;
  action: "delete" | "keep" | "blocked";
  why: string;
  linked_via?: string;
  customer_code?: string;
}
export interface CleanupOrderLine {
  order_ref: string;
  status?: string;
  origin?: string;
  customer_code?: string;
  completed_at?: string | null;
  total_minor?: number;
  net_payable_minor: number;
  paid_minor?: number;
  items?: number;
  payments?: number;
  customer_name?: string;
  /** True when the order is deleted because its customer was selected (it was not ticked on its own). */
  with_customer?: boolean;
}
export interface CleanupFinancials {
  orders: number;
  historical_orders: number;
  platform_orders: number;
  cancelled_orders: number;
  gross_minor: number;
  net_payable_minor: number;
  paid_minor: number;
  recognised_revenue_minor: number;
  direct_cost_minor: number;
  profit_minor: number;
  payment_rows: number;
  payments_minor: number;
  loyalty_entries: number;
  loyalty_points_net: number;
  loyalty_points_awarded: number;
  loyalty_points_deducted: number;
}
/** What a deletion does to ONE historical import: how much of it leaves and how much stays. A removal never needs the whole import to go. */
export interface CleanupImportEffect {
  batch_id: string;
  label?: string | null;
  status: string;
  orders_removed: number;
  orders_remaining: number;
  customers_removed: number;
  customers_remaining: number;
  rows_removed: number;
  rows_remaining: number;
  groups_removed: number;
}
/** Something to know before confirming that does not block (for example: a profile that stays is linked to a sign-in account). */
export interface CleanupWarning {
  code: string;
  message: string;
  rows: number;
}
export interface CleanupPreview {
  kind: "customer" | "batch" | "selection";
  target: {
    id?: string;
    code?: string;
    name?: string;
    phone_masked?: string | null;
    email_masked?: string | null;
    source?: string;
    created_at?: string;
    label?: string;
    status?: string;
    committed_at?: string | null;
    /** A selection: how many customers and orders were ticked, and how many orders and customers the plan deletes in all. */
    customers_selected?: number;
    orders_selected?: number;
    orders_total?: number;
    customers_total?: number;
  };
  warnings?: CleanupWarning[];
  /** True in a verified DEV test database, where an order with financial history may be deleted with it. */
  test_mode?: boolean;
  imports?: CleanupImportEffect[];
  customers: CleanupCustomerLine[];
  customers_deleted?: number;
  customers_kept?: number;
  accounts: CleanupAccountLine[];
  orders_total: number;
  orders: CleanupOrderLine[];
  financials: CleanupFinancials;
  loyalty: { balance_points?: number; entries?: number; awards?: number; points_awarded?: number; points_net?: number; points_deducted?: number };
  scope: { tables: CleanupTableRow[]; blockers: CleanupBlocker[]; guards: CleanupGuard[] };
  audit: { entries_kept: number; entries_with_typed_text: number };
  blockers: CleanupBlocker[];
  needs_ack: boolean;
  confirm_phrase: string;
  fingerprint: string;
  can_execute: boolean;
  /** Set by the deletion preview that was asked with a choice about the website login (PLAT-0023). */
  account_mode?: string;
}
/** What the database did to the website login in a deletion with a choice (PLAT-0023): read back from the authentication tables in the same transaction. */
export interface AccountOutcome {
  mode: "record_only" | "with_account";
  accounts_deleted: number;
  links_removed: number;
  accounts_kept: number;
  auth_removal_confirmed: boolean;
}
export const ACCOUNT_MODES = ["record_only", "with_account"] as const;
export type AccountMode = (typeof ACCOUNT_MODES)[number];
export const isAccountMode = (value: unknown): value is AccountMode => typeof value === "string" && (ACCOUNT_MODES as readonly string[]).includes(value);

/** One true sentence per outcome. "Can register again" is said only when the authentication tables were read back and the login is gone. */
export function describeAccountOutcome(o: AccountOutcome): string[] {
  const lines: string[] = [];
  if (o.mode === "record_only") {
    lines.push(`The website login was kept: it still exists and can still sign in. ${plural(o.links_removed, "link", "links")} between it and the deleted customer record ${o.links_removed === 1 ? "was" : "were"} removed.`);
    return lines;
  }
  if (o.accounts_deleted > 0 && o.auth_removal_confirmed) lines.push(`${plural(o.accounts_deleted, "website login was", "website logins were")} deleted, and the authentication service was read back to confirm ${o.accounts_deleted === 1 ? "it is" : "they are"} gone. That email address can register again.`);
  else lines.push("No website login was deleted.");
  if (o.accounts_kept > 0) lines.push(`${plural(o.accounts_kept, "website login was", "website logins were")} kept because ${o.accounts_kept === 1 ? "it is" : "they are"} protected (a staff account, the account you are signed in with, or linked to another customer record). Only the link to the deleted customer was removed.`);
  return lines;
}

export interface CleanupResult {
  ok: true;
  account_outcome?: AccountOutcome;
  kind: "customer" | "batch" | "selection";
  summary: {
    kind: string;
    fingerprint: string;
    rows_deleted: number;
    tables: number;
    orders: number;
    customers_deleted: number;
    customers_kept: number;
    accounts_deleted: number;
    revenue_minor: string;
    cost_minor: string;
    profit_minor: string;
    points_removed: string;
    orders_selected?: number;
    customers_selected?: number;
    imports?: Omit<CleanupImportEffect, "label">[];
  };
  deleted: { table: string; label: string; rows: number }[];
  verification: {
    rows_match_preview: boolean;
    selected_rows_remaining: number;
    new_orphans: number;
    guards_restored: boolean;
    unrelated_unchanged: boolean;
    unrelated_tables_checked: string[];
    kept_profiles: { code: string; balance_before: number; awards_removed: number; balance_after: number }[];
    remainder_tables_checked?: number;
    kept_profile_rows_unchanged?: boolean;
    reporting: { before: CleanupFinancials; removed: CleanupFinancials; after: CleanupFinancials };
  };
}
export interface CleanupStatus {
  installed: boolean;
  enabled: boolean;
  /** The installed version has the selection functions (the Customers and Orders pages' Select and Delete). Absent on an earlier install. */
  selection?: boolean;
}

const qar = (minor: number): string => formatQar(minor);
const plural = (n: number, one: string, many: string): string => `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;

/**
 * What the screen says after a permanent cleanup: one headline and one TRUE sentence per verified fact. Every sentence below is only written when the database's own
 * verification (it raises, and rolls everything back, when any of these is false) reported it, so a sentence can never claim more than was checked.
 */
export function describeResult(result: CleanupResult): { message: string; details: string[] } {
  const s = result.summary;
  const v = result.verification;
  const details: string[] = [];
  details.push(`${plural(s.rows_deleted, "row was", "rows were")} permanently deleted from ${plural(s.tables, "table", "tables")}, in one step: all of it or none of it.`);
  details.push(`${plural(s.orders, "order", "orders")}, ${plural(s.customers_deleted, "customer profile", "customer profiles")} and ${plural(s.accounts_deleted, "sign-in account", "sign-in accounts")} were removed.`);
  if (result.kind === "selection") {
    if (s.customers_kept > 0) details.push(`${plural(s.customers_kept, "customer profile stays", "customer profiles stay")}: only the selected ${s.customers_kept === 1 ? "order was" : "orders were"} removed from ${s.customers_kept === 1 ? "it" : "them"}. Every other order, payment and detail of ${s.customers_kept === 1 ? "that profile" : "those profiles"} is unchanged.`);
    for (const effect of s.imports ?? []) {
      details.push(`A historical import lost ${plural(effect.orders_removed, "order", "orders")} and ${plural(effect.customers_removed, "customer", "customers")}. The rest of it stays: ${plural(effect.orders_remaining, "order", "orders")} and ${plural(effect.customers_remaining, "customer", "customers")}.`);
    }
  } else if (s.customers_kept > 0) {
    details.push(`${plural(s.customers_kept, "customer profile stays", "customer profiles stay")} because other records use them; only the imported orders and points were removed from them.`);
  }
  details.push(
    `Reported revenue removed: ${qar(minorOf(s.revenue_minor))}. Direct costs removed: ${qar(minorOf(s.cost_minor))}. Profit removed: ${qar(minorOf(s.profit_minor))}. Loyalty points removed: ${minorOf(s.points_removed).toLocaleString("en-US")}.`,
  );
  if (v.rows_match_preview) details.push("Every table lost exactly the number of rows the preview promised, and none of the selected rows is left.");
  if (v.new_orphans === 0) details.push("No orphaned record was created: every link between records still points at a record that exists.");
  if (v.unrelated_unchanged) details.push(`Every unrelated record and loyalty balance is identical to what it was before (${plural(v.unrelated_tables_checked.length, "table", "tables")} compared).`);
  if (v.remainder_tables_checked) details.push(`Every record of the ${plural(v.remainder_tables_checked, "table", "tables")} this tool can touch that was not selected is identical to what it was before.`);
  if (v.guards_restored) details.push("The protections that normally forbid deleting these records were switched back on, and their state was checked to be exactly as before.");
  if (v.reporting) details.push("The reporting totals add up: after = before - removed, for every figure.");
  for (const k of v.kept_profiles) details.push(`${k.code} stays: balance ${k.balance_before.toLocaleString("en-US")} before, ${k.awards_removed.toLocaleString("en-US")} imported points removed, ${k.balance_after.toLocaleString("en-US")} after.`);
  details.push("One audit entry was added. It holds identifiers and counts only: no name, phone number or address. Earlier audit entries are kept unchanged.");
  if (s.accounts_deleted > 0) details.push("Sign-in sessions that were already issued stay valid until they expire, but they no longer belong to any account and reach nothing.");
  return { message: "The records were permanently deleted and the result was verified.", details };
}

const HEX32 = /^[0-9a-f]{32}$/;
/** The fingerprint the preview page put into the form. Anything else is refused before a database call. */
export const isFingerprint = (value: unknown): value is string => typeof value === "string" && HEX32.test(value);

/**
 * Whether the delete button may be pressed. The DATABASE decides again, under a lock: it compares `btrim(typed)` (spaces only) with the phrase it computed, so this
 * trims spaces only as well; a tab or a line break therefore keeps the button off here instead of passing and being refused there.
 */
export function isDeletionReady(input: { blocked: boolean; typed: string; phrase: string; needsAck: boolean; acknowledged: boolean }): boolean {
  if (input.blocked) return false;
  if (input.phrase === "" || input.typed.replace(/^ +| +$/g, "") !== input.phrase) return false;
  return !input.needsAck || input.acknowledged;
}

/** Money in a cleanup answer is in minor units (QAR x 100). Strings from the database (bigint sums) are accepted. */
export const minorOf = (value: unknown): number => {
  const n = typeof value === "string" ? Number(value) : typeof value === "number" ? value : NaN;
  return Number.isFinite(n) ? n : 0;
};

/** What a deletion form may carry. Everything else in the form is ignored, and nothing here is trusted: the database recomputes the impact and checks every word again. */
export interface DeletionForm {
  id: string;
  fingerprint: string;
  typed: string;
  acknowledge: boolean;
}
const field = (formData: FormData, name: string, max: number): string | null => {
  const value = formData.get(name);
  return typeof value === "string" && value.length <= max ? value : null;
};
/** Reads the id of the record the page showed, the preview's fingerprint, the words typed and the acknowledgement. Anything malformed is refused before a database call. */
export function readDeletionForm(formData: FormData, idName: string): DeletionForm | null {
  const id = field(formData, idName, 64);
  const fingerprint = field(formData, "fingerprint", 64);
  const typed = field(formData, "typed_confirmation", 200);
  if (!id || !isUuid(id) || !fingerprint || !isFingerprint(fingerprint) || typed === null) return null;
  return { id, fingerprint, typed, acknowledge: formData.get("acknowledge") === "yes" };
}

/**
 * What a SELECTION deletion form may carry: the ids ticked (repeated `customer_id` and `order_id` fields), the preview's fingerprint, the words typed and one
 * acknowledgement. Anything malformed, empty or longer than the limit is refused before a database call; nothing here is trusted (the database recomputes everything).
 */
export interface SelectionDeletionForm {
  customers: string[];
  orders: string[];
  fingerprint: string;
  typed: string;
  acknowledge: boolean;
}
export function readSelectionDeletionForm(formData: FormData): SelectionDeletionForm | null {
  const ids = cleanSelection(formData.getAll("customer_id"), formData.getAll("order_id"));
  const fingerprint = field(formData, "fingerprint", 64);
  const typed = field(formData, "typed_confirmation", 200);
  if (!ids || !fingerprint || !isFingerprint(fingerprint) || typed === null) return null;
  return { customers: ids.customers, orders: ids.orders, fingerprint, typed, acknowledge: formData.get("acknowledge") === "yes" };
}
