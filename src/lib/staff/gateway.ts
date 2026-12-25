/**
 * The staff gateway: the ONLY place the website opens a database connection, and the only code that can run a staff
 * function. Server only: it is imported by server actions and server components of the admin area and by nothing
 * that reaches a browser (a static test enforces that).
 *
 * How it works (design and review in docs/project-memory/architecture/STAFF_GATEWAY.md):
 *   1. The caller has already authenticated the person on the server (`getUser()` asks the auth service) and read
 *      the assurance level and session id from the verified token. This module takes that identity as an argument.
 *   2. It connects with a dedicated login role (`m1_staff_gateway`) held in a server-only secret. That role is not
 *      `service_role`, not `postgres`, and not a member of any API role. It has NO table privilege and can execute
 *      only the functions of schema `admin`. It cannot become another role.
 *   3. In ONE transaction it sets the verified claims for that transaction and runs ONE call from the fixed list
 *      below, with every value as a bound parameter. No SQL text is ever built from request data.
 *   4. The database does not take the claims on trust: for a gateway connection it checks the sign-in session in the
 *      auth service's own table (it must exist, belong to that user, be unexpired and be second-factor), then applies
 *      the staff table, the permission and the MFA policy exactly as it does for any other caller.
 *
 * What a leak of the gateway secret would allow: running the listed staff functions as a person who is active staff
 * AND whose live second-factor session id is known. It would not allow reading a table, running other SQL, or acting
 * as a customer.
 */
import "server-only";
import { Pool, type PoolClient } from "pg";
import { gatewayConnection, GatewayConfigError } from "./gateway-tls";
import { classifyGatewayFailure, logStaffDiagnostic } from "./diagnostics";

/** Who is acting. Built by the session guard from verified claims; never from request input. */
export interface VerifiedStaff {
  userId: string;
  sessionId: string;
  email: string | null;
  /** The assurance level the auth service signed into the token. Absent means "aal2" (the only level staff were accepted at before PLAT-0022). A trusted-browser session is a genuine "aal1". */
  aal?: "aal1" | "aal2";
}

/** A person the staff table does not name, or without the permission. Shown as "you cannot do that". */
export class StaffPermissionError extends Error {
  constructor(message = "You do not have permission to do that.") {
    super(message);
    this.name = "StaffPermissionError";
  }
}
/** The person is staff and holds the permission, but this action needs a fresh authenticator check (private.require_strict_mfa). Distinct from a missing permission: the screen offers "Verify now". */
export const VERIFY_AGAIN_MESSAGE = "For your security this action needs a fresh authenticator check. Open the staff verification page, enter your code, then try again.";
export class StaffVerifyError extends StaffPermissionError {
  constructor() {
    super(VERIFY_AGAIN_MESSAGE);
    this.name = "StaffVerifyError";
  }
}
/**
 * A refusal that carries a message written for staff (a business rule, a validation). Safe to show.
 * `retireKey` is true when the request's idempotency key already belongs to a finished or different request, so the form
 * must take a new key before it is sent again.
 */
export class StaffOperationError extends Error {
  readonly retireKey: boolean;
  constructor(message: string, options: { retireKey?: boolean } = {}) {
    super(message);
    this.name = "StaffOperationError";
    this.retireKey = options.retireKey === true;
  }
}
/**
 * The ONE case in which this module cannot say whether a change was saved: the COMMIT was sent and the connection failed
 * before the answer came back. Every other failure is either reported by the database (the transaction was rolled back) or
 * happened before COMMIT was sent (the transaction can only be rolled back), so "nothing was changed" is true for them.
 */
export class StaffOutcomeUnknownError extends Error {
  readonly repeatIsSafe: boolean;
  constructor(repeatIsSafe: boolean) {
    super(repeatIsSafe ? OUTCOME_UNKNOWN_REPEAT_SAFE : OUTCOME_UNKNOWN);
    this.name = "StaffOutcomeUnknownError";
    this.repeatIsSafe = repeatIsSafe;
  }
}
export const OUTCOME_UNKNOWN =
  "The connection was lost before we could confirm the result, so this may or may not have been saved. Reload the page and check before trying again.";
export const OUTCOME_UNKNOWN_REPEAT_SAFE =
  "The connection was lost before we could confirm the result, so this may or may not have been saved. Reload the page and look in the list before doing anything else; record it again only if it is not there. If instead you send this same form again without reloading, within the hour, it will not be saved twice.";
export const UNAVAILABLE_NOTHING_CHANGED = "The staff service is not available right now. Nothing was changed. Try again in a moment.";
export const TOO_SLOW = "This took too long and was cancelled. Nothing was changed. Try again in a moment.";
export const UNEXPECTED = "Something went wrong. Nothing was changed.";
/** The gateway is not configured or the database could not be reached. */
export class StaffUnavailableError extends Error {
  constructor(message = "The staff service is not available.") {
    super(message);
    this.name = "StaffUnavailableError";
  }
}

/** Every call the website can make. Fixed text, bound parameters: this list IS the interface. */
const CALLS = {
  is_staff_member: "select admin.is_staff_member() as r",
  // The signed-in staff member's OWN display name for the public header (null for anyone who is not active staff). Read only; no role, permission or other person.
  my_staff_profile: "select admin.my_staff_profile() as r",
  my_permissions: "select coalesce(jsonb_agg(p), '[]'::jsonb) as r from admin.my_permissions() p",
  dashboard_summary: "select admin.dashboard_summary() as r",
  preview_deposit: "select admin.preview_deposit($1::bigint) as r",
  preview_deposit_after_discount: "select admin.preview_deposit_after_discount($1::bigint, $2::bigint) as r",
  search_customers: "select coalesce(jsonb_agg(row_to_json(t)::jsonb), '[]'::jsonb) as r from admin.search_customers($1::text, $2::integer) t",
  // The Customers page: search, sort (historical first by default), count and page, all in the database (admin.list_customers_page). Total spent only for a person who may read orders.
  list_customers_page: "select admin.list_customers_page($1::text, $2::text, $3::integer, $4::integer) as r",
  get_customer: "select admin.get_customer($1::uuid) as r",
  create_customer: "select admin.create_customer($1::text, $2::text, $3::text, $4::text, $5::text, $6::text) as r",
  issue_claim_code: "select admin.issue_claim_code($1::uuid, $2::integer) as r",
  revoke_claim_code: "select admin.revoke_claim_code($1::uuid, $2::text)::text as r",
  list_claim_codes: "select coalesce(jsonb_agg(row_to_json(t)::jsonb), '[]'::jsonb) as r from admin.list_claim_codes($1::uuid) t",
  list_orders: "select admin.list_orders($1::text, $2::text, $3::integer, $4::integer) as r",
  // The Orders page: filter by search, status and the Qatar date an order was placed, sort, count and page, all in the database (admin.list_orders_page).
  list_orders_page: "select admin.list_orders_page($1::text, $2::text, $3::integer, $4::integer, $5::date, $6::date, $7::text, $8::integer, $9::integer) as r",
  get_order: "select admin.get_order($1::uuid) as r",
  // The simplified Orders page: one page of orders with the order price, and (by permission, decided by the database) cost, profit and the receipts.
  list_orders_overview: "select admin.list_orders_overview($1::text, $2::text, $3::integer, $4::integer, $5::date, $6::date, $7::text, $8::integer, $9::integer) as r",
  // PDF receipts on an order. The file travels as a bound bytea parameter, never as text in the statement. Adding is keyed by the receipt id the form chose.
  add_order_receipt: "with c as materialized (select admin.add_order_receipt($1::uuid, $2::uuid, $3::text, $4::bytea) as r) select r, coalesce(current_setting('m1.replayed', true), '') = 'true' as replayed from c",
  remove_order_receipt: "with c as materialized (select admin.remove_order_receipt($1::uuid, $2::text) as r) select r, coalesce(current_setting('m1.replayed', true), '') = 'true' as replayed from c",
  get_order_receipt: "select admin.get_order_receipt($1::uuid) as r",
  // The three keyed calls also report whether the answer is a REPEAT of an earlier request (the database sets the
  // transaction-local flag m1.replayed), so the screen can say "already recorded" instead of "recorded".
  create_order: "with c as materialized (select admin.create_order($1::uuid, $2::jsonb, null::uuid, 'admin'::text, $3::text, $4::text, $5::text) as r) select r, coalesce(current_setting('m1.replayed', true), '') = 'true' as replayed from c",
  // The order form with a Pricing & Rewards section: the same order, plus its discount ($6, owner only), the points to redeem ($7, owner
  // only) and the net payable amount and deposit the screen showed ($8, $9), which the database checks against its own figures. The
  // idempotency key covers all of it: sending the form twice can neither create a second order nor spend the points twice. `create_order`
  // above is the earlier release's statement, kept until the contract step; the screens now use this one.
  create_order_priced: "with c as materialized (select admin.create_order($1::uuid, $2::jsonb, null::uuid, 'admin'::text, $3::text, $4::text, $5::text, $6::jsonb, $7::bigint, $8::bigint, $9::bigint) as r) select r, coalesce(current_setting('m1.replayed', true), '') = 'true' as replayed from c",
  order_pricing_context: "select admin.order_pricing_context($1::uuid) as r",
  // The order with its Pricing & Rewards AND optional private costs ($10, a JSON list; owner only). Same checks and the same idempotency as `create_order_priced`.
  create_order_costed: "with c as materialized (select admin.create_order($1::uuid, $2::jsonb, null::uuid, 'admin'::text, $3::text, $4::text, $5::text, $6::jsonb, $7::bigint, $8::bigint, $9::bigint, $10::jsonb) as r) select r, coalesce(current_setting('m1.replayed', true), '') = 'true' as replayed from c",
  // Private order costs (owner only: finance.read / finance.manage). The database checks the permission; none of these answers reaches a customer.
  order_costs: "select admin.order_costs($1::uuid) as r",
  add_order_cost: "with c as materialized (select admin.add_order_cost($1::uuid, $2::uuid, $3::text, $4::text, $5::bigint, $6::text, $7::text, $8::date, $9::text) as r) select r, coalesce(current_setting('m1.replayed', true), '') = 'true' as replayed from c",
  edit_order_cost: "with c as materialized (select admin.edit_order_cost($1::uuid, $2::integer, $3::text, $4::text, $5::bigint, $6::text, $7::text, $8::date, $9::text, $10::text) as r) select r, coalesce(current_setting('m1.replayed', true), '') = 'true' as replayed from c",
  void_order_cost: "with c as materialized (select admin.void_order_cost($1::uuid, $2::integer, $3::text) as r) select r, coalesce(current_setting('m1.replayed', true), '') = 'true' as replayed from c",
  set_order_costs_complete: "select admin.set_order_costs_complete($1::uuid, $2::boolean, $3::text) as r",
  // Completion dates and reporting. The reporting date is completed_at in Asia/Qatar months, worked out in the database.
  order_completion: "select admin.order_completion($1::uuid) as r",
  verify_historical_completion: "select admin.verify_historical_completion($1::uuid, $2::timestamptz, $3::text)::text as r",
  financial_report: "select admin.financial_report($1::integer, $2::integer) as r",
  list_completed_orders: "select admin.list_completed_orders($1::integer, $2::integer, $3::integer, $4::integer) as r",
  overview_summary: "select admin.overview_summary($1::integer) as r",
  customer_orders: "select admin.customer_orders($1::uuid, $2::integer, $3::integer) as r",
  similar_orders: "select coalesce(jsonb_agg(row_to_json(t)::jsonb), '[]'::jsonb) as r from admin.similar_orders($1::uuid, $2::jsonb, $3::text) t",
  transition_order: "select admin.transition_order($1::uuid, $2::text, $3::text)::text as r",
  publish_tracking_event: "select admin.publish_tracking_event($1::uuid, $2::text, $3::text, $4::text) as r",
  publish_tracking_update: "select admin.publish_tracking_update($1::uuid, $2::text, $3::text, $4::text, $5::timestamptz)::text as r",
  publish_tracking_correction: "select admin.publish_tracking_correction($1::uuid, $2::text, $3::text, $4::text, $5::timestamptz, $6::text, $7::uuid)::text as r",
  set_order_fulfillment_type: "select admin.set_order_fulfillment_type($1::uuid, $2::text, $3::text)::text as r",
  adopt_new_workflow: "select admin.adopt_new_workflow($1::uuid, $2::text, $3::text, $4::text) as r",
  retract_tracking_event: "select admin.retract_tracking_event($1::uuid, $2::text)::text as r",
  record_payment: "with c as materialized (select admin.record_payment($1::uuid, $2::text, $3::bigint, $4::text, null::timestamptz, null::text, $5::text, $6::text, $7::text, $8::bigint) as r) select r, coalesce(current_setting('m1.replayed', true), '') = 'true' as replayed from c",
  reverse_payment: "select admin.reverse_payment($1::uuid, $2::text) as r",
  list_payments: "select admin.list_payments($1::integer, $2::integer) as r",
  list_loyalty: "select admin.list_loyalty($1::uuid, $2::integer) as r",
  list_policies: "select coalesce(jsonb_agg(row_to_json(t)::jsonb), '[]'::jsonb) as r from admin.list_policies() t",
  list_policy_versions: "select admin.list_policy_versions($1::text) as r",
  set_policy: "select admin.set_policy($1::text, $2::jsonb, $3::text, $4::text) as r",
  list_audit: "select admin.list_audit($1::integer) as r",
  // Historical orders import (owner only: import.manage, decided by the database). The website parses the file; the database re-validates every row,
  // decides every duplicate and does the whole commit in one transaction. JSON travels as one bound text parameter cast to jsonb; a file as a bound bytea.
  hist_stage_batch: "select admin.hist_stage_batch($1::jsonb) as r",
  hist_get_batch: "select admin.hist_get_batch($1::uuid) as r",
  hist_list_batches: "select admin.hist_list_batches() as r",
  hist_update_row: "select admin.hist_update_row($1::uuid, $2::uuid, $3::jsonb) as r",
  hist_set_row_decision: "select admin.hist_set_row_decision($1::uuid, $2::uuid, $3::text, $4::text)::text as r",
  hist_merge_groups: "select admin.hist_merge_groups($1::uuid, $2::uuid, $3::uuid)::text as r",
  hist_unmerge_group: "select admin.hist_unmerge_group($1::uuid, $2::uuid)::text as r",
  hist_set_group_customer: "select admin.hist_set_group_customer($1::uuid, $2::uuid, $3::text, $4::uuid)::text as r",
  hist_resolve_flag: "select admin.hist_resolve_flag($1::uuid, $2::text, $3::text, $4::text)::text as r",
  hist_discard_batch: "select admin.hist_discard_batch($1::uuid, $2::text)::text as r",
  hist_commit_batch: "select admin.hist_commit_batch($1::uuid, $2::jsonb, $3::boolean) as r",
  hist_store_attachment: "select admin.hist_store_attachment($1::uuid, $2::bytea, $3::text) as r",
  hist_add_attachment: "select admin.hist_add_attachment($1::uuid, $2::text, $3::bytea, $4::text) as r",
  hist_set_attachment_class: "select admin.hist_set_attachment_class($1::uuid, $2::text, $3::boolean)::text as r",
  hist_mark_attachment_unavailable: "select admin.hist_mark_attachment_unavailable($1::uuid, $2::text)::text as r",
  hist_get_attachment: "select admin.hist_get_attachment($1::uuid) as r",
  hist_order_info: "select admin.hist_order_info($1::uuid) as r",
  hist_set_order_items: "select admin.hist_set_order_items($1::uuid, $2::jsonb, $3::text) as r",
  // The ACTUAL payments of a settled historical order (PLAT-0019, owner only). Records history only: the paid amount, balance, status and points never change.
  hist_payments: "select admin.hist_payments($1::uuid) as r",
  // Business expenses (PLAT-0020, owner only: expenses.manage; the total for the Overview is finance.read). Kept apart from every order.
  list_expenses: "select admin.list_expenses($1::integer, $2::integer) as r",
  add_expense: "select admin.add_expense($1::uuid, $2::text, $3::text, $4::bigint, $5::date) as r",
  update_expense: "select admin.update_expense($1::uuid, $2::text, $3::text, $4::bigint, $5::date) as r",
  delete_expense: "select admin.delete_expense($1::uuid) as r",
  expense_total: "select jsonb_build_object('total_minor', admin.expense_total($1::integer)) as r",
  // PLAT-0028: recurring expenses (owner only) and the one daily job (the server's own call, see runRecurringExpensesJob)
  add_recurring_expense: "select admin.add_recurring_expense($1::uuid, $2::text, $3::text, $4::bigint, $5::text, $6::date, $7::text) as r",
  stop_recurring_expense: "select admin.stop_recurring_expense($1::uuid) as r",
  list_recurring_expenses: "select admin.list_recurring_expenses() as r",
  expense_entry_info: "select admin.expense_entry_info($1::integer, $2::integer) as r",
  customer_code_notice: "select admin.customer_code_notice($1::text) as r",
  run_recurring_expenses_job: "select admin.run_recurring_expenses_job() as r",
  record_historical_payments: "select admin.record_historical_payments($1::uuid, $2::jsonb, $3::text) as r",
  // What an order is (platform, or a historical import) and the date it is listed by: for any staff member who may read orders.
  order_origin: "select admin.order_origin($1::uuid) as r",
  // Refunds (PLAT-0011; owner only: refunds.read / refunds.manage, decided by the database). A refund is a RECORD: nothing here moves money. The five keyed writes carry
  // an idempotency key: sending the same form twice cannot record, confirm, cancel or correct anything twice.
  refund_preview: "select admin.refund_preview($1::uuid, $2::text, $3::jsonb, $4::bigint) as r",
  get_order_refunds: "select admin.get_order_refunds($1::uuid) as r",
  refund_summaries: "select admin.refund_summaries($1::uuid[]) as r",
  get_refund: "select admin.get_refund($1::uuid) as r",
  list_refunds: "select admin.list_refunds($1::text, $2::text, $3::text, $4::date, $5::date, $6::text, $7::integer, $8::integer) as r",
  customer_refunds: "select admin.customer_refunds($1::uuid) as r",
  financial_report_net: "select admin.financial_report_net($1::integer, $2::integer) as r",
  refund_overview: "select admin.refund_overview($1::integer) as r",
  create_refund: "with c as materialized (select admin.create_refund($1::uuid, $2::text, $3::jsonb, $4::bigint, $5::text, $6::date, $7::text, $8::text, $9::text, $10::boolean, $11::text, $12::text, $13::bigint, $14::bigint) as r) select r, coalesce(current_setting('m1.replayed', true), '') = 'true' as replayed from c",
  confirm_refund: "with c as materialized (select admin.confirm_refund($1::uuid, $2::date, $3::text, $4::text, $5::text, $6::bigint, $7::boolean, $8::text) as r) select r, coalesce(current_setting('m1.replayed', true), '') = 'true' as replayed from c",
  cancel_refund: "with c as materialized (select admin.cancel_refund($1::uuid, $2::text, $3::boolean, $4::text) as r) select r, coalesce(current_setting('m1.replayed', true), '') = 'true' as replayed from c",
  correct_refund: "with c as materialized (select admin.correct_refund($1::uuid, $2::text, $3::text) as r) select r, coalesce(current_setting('m1.replayed', true), '') = 'true' as replayed from c",
  decide_refund_loyalty: "with c as materialized (select admin.decide_refund_loyalty($1::uuid, $2::text, $3::text, $4::text) as r) select r, coalesce(current_setting('m1.replayed', true), '') = 'true' as replayed from c",
  allocate_historical_refund: "select admin.allocate_historical_refund($1::uuid, $2::uuid, $3::text) as r",
  // The recoverable product cost of a refund (PLAT-0011, cost recovery): recorded or corrected later (keyed), and decided on the import review screen. 0 is an amount; NULL is "not stated".
  record_refund_recovery: "with c as materialized (select admin.record_refund_recovery($1::uuid, $2::bigint, $3::date, $4::text, $5::text) as r) select r, coalesce(current_setting('m1.replayed', true), '') = 'true' as replayed from c",
  hist_set_refund_recovery: "select admin.hist_set_refund_recovery($1::uuid, $2::uuid, $3::text, $4::bigint) as r",
  hist_set_refund_link: "select admin.hist_set_refund_link($1::uuid, $2::uuid, $3::text, $4::integer, $5::text) as r",
  // SYNTHETIC DEV ONLY. These functions exist only in a database where supabase/dev-only/synthetic-cleanup/install.sql was run by hand (never a migration), and they refuse
  // unless the owner holds synthetic.cleanup, has the second factor, and the database's own marker is enabled. The two previews are read only (STABLE in the database).
  // The two deletes take the preview's fingerprint and the typed confirmation, recompute the impact under a lock and delete in ONE transaction.
  synthetic_status: "select admin.synthetic_cleanup_status() as r",
  synthetic_customer_preview: "select admin.synthetic_customer_preview($1::uuid) as r",
  synthetic_batch_preview: "select admin.synthetic_batch_preview($1::uuid) as r",
  synthetic_customer_delete: "select admin.synthetic_customer_delete($1::uuid, $2::text, $3::text, $4::boolean) as r",
  synthetic_batch_delete: "select admin.synthetic_batch_delete($1::uuid, $2::text, $3::text, $4::boolean) as r",
  // The Customers and Orders pages (PLAT-0010): preview and delete a SELECTION (customers and orders ticked in a list, at most 500 of each) as ONE combined, atomic plan. The preview is read
  // only; the delete takes the preview's fingerprint and the typed confirmation, recomputes everything under a lock and deletes all of it or none of it. Ids travel as bound uuid[] parameters.
  synthetic_selection_preview: "select admin.synthetic_selection_preview($1::uuid[], $2::uuid[]) as r",
  synthetic_selection_delete: "select admin.synthetic_selection_delete($1::uuid[], $2::uuid[], $3::text, $4::text, $5::boolean) as r",
  // Targeted administrative deletion of customers and orders (records.delete, owner only); independent of the DEV-only cleanup above.
  records_delete_preview: "select admin.records_delete_preview($1::uuid[], $2::uuid[]) as r",
  records_delete: "select admin.records_delete($1::uuid[], $2::uuid[], $3::text, $4::text) as r",
  // PLAT-0023: the deletion with an explicit choice about the website login, the check of what still exists, and the website logins no customer record uses (owner + the authenticator)
  records_delete_preview_choice: "select admin.records_delete_preview_choice($1::uuid[], $2::uuid[], $3::text) as r",
  records_delete_choice: "select admin.records_delete_choice($1::uuid[], $2::uuid[], $3::text, $4::text, $5::text) as r",
  records_exist: "select admin.records_exist($1::uuid[], $2::uuid[]) as r",
  list_unlinked_accounts: "select admin.list_unlinked_accounts($1::text, $2::integer) as r",
  unlinked_account_preview: "select admin.unlinked_account_preview($1::uuid) as r",
  unlinked_account_delete: "select admin.unlinked_account_delete($1::uuid, $2::text, $3::text) as r",
  // Official references (PLAT-0012): the owner gives an order its existing official number; the proposed numbering is read only.
  assign_order_reference: "select admin.assign_order_reference($1::uuid, $2::text) as r",
  proposed_reference_mapping: "select admin.proposed_reference_mapping() as r",
  // The simplified order, packages, vendor cost and PayLater (PLAT-0013). Each checks its own permission in the database.
  create_simple_order: "with c as materialized (select admin.create_simple_order($1::uuid, $2::text, $3::text, $4::integer, $5::bigint, $6::text, $7::bigint) as r) select r, coalesce(current_setting('m1.replayed', true), '') = 'true' as replayed from c",
  add_order_package: "select admin.add_order_package($1::uuid) as r",
  update_order_package: "select admin.update_order_package($1::uuid, $2::text, $3::text, $4::text, $5::text) as r",
  order_packages: "select admin.order_packages($1::uuid) as r",
  add_order_cost_simple: "with c as materialized (select admin.add_order_cost_simple($1::uuid, $2::uuid, $3::text, $4::text, $5::bigint) as r) select r, coalesce(current_setting('m1.replayed', true), '') = 'true' as replayed from c",
  order_cost_vendors: "select admin.order_cost_vendors($1::uuid) as r",
  record_paylater: "select admin.record_paylater($1::uuid, $2::text, $3::bigint) as r",
  order_paylater: "select admin.order_paylater($1::uuid) as r",
  // Owner refinements (PLAT-0014): the simplified order with its pricing, and the cashback received on an order.
  create_simple_order_priced: "with c as materialized (select admin.create_simple_order($1::uuid, $2::text, $3::text, $4::integer, $5::bigint, $6::text, $7::jsonb, $8::bigint, $9::bigint, $10::bigint) as r) select r, coalesce(current_setting('m1.replayed', true), '') = 'true' as replayed from c",
  update_order_package_shared: "select admin.update_order_package($1::uuid, $2::text, $3::text, $4::text, $5::text, $6::text, $7::boolean) as r",
  // Customer unification: the owner's overview, explicit reconciliation of an existing duplicate, and reversal of a merge (owner + second factor; the database decides)
  customer_merge_overview: "select admin.customer_merge_overview($1::uuid) as r",
  merge_customer_profiles: "select admin.merge_customer_profiles($1::uuid, $2::uuid) as r",
  reverse_customer_merge: "select admin.reverse_customer_merge($1::uuid) as r",
  // Receipts with a kind and a customer-visibility choice, and the visibility change itself
  add_order_receipt_kind: "with c as materialized (select admin.add_order_receipt($1::uuid, $2::uuid, $3::text, $4::bytea, $5::text, $6::boolean) as r) select r, coalesce(current_setting('m1.replayed', true), '') = 'true' as replayed from c",
  set_receipt_visibility: "select admin.set_receipt_visibility($1::uuid, $2::boolean) as r",
  list_customer_accounts: "select admin.list_customer_accounts($1::uuid) as r",
  unlink_customer_account: "select admin.unlink_customer_account($1::uuid, $2::uuid) as r",
  update_order_package_located: "select admin.update_order_package($1::uuid, $2::text, $3::text, $4::text, $5::text, $6::text) as r",
  correct_package_update: "select admin.correct_package_update($1::uuid, $2::text, $3::text, $4::text, $5::text, $6::text, $7::text) as r",
  transition_order_override: "select admin.transition_order_override($1::uuid, $2::text, $3::text, $4::text)::text as r",
  // DEV test-record deletion: whether the owner can designate this order, and the designation itself (the database refuses both unless its DEV marker is on)
  order_test_mark: "select admin.order_test_mark($1::uuid) as r",
  set_test_order: "select admin.set_test_order($1::uuid, $2::boolean) as r",
  order_cashback: "select admin.order_cashback($1::uuid) as r",
  add_order_cashback: "with c as materialized (select admin.add_order_cashback($1::uuid, $2::uuid, $3::text, $4::text, $5::bigint) as r) select r, coalesce(current_setting('m1.replayed', true), '') = 'true' as replayed from c",
  void_order_cashback: "select admin.void_order_cashback($1::uuid, $2::integer, $3::text) as r",
  // PLAT-0025: a package's contents label (admin only), deleting a package, and the owner's private "Amount paid now" tracker.
  order_package_labels: "select admin.order_package_labels($1::uuid) as r",
  set_package_contents: "select admin.set_package_contents($1::uuid, $2::text) as r",
  delete_order_package: "select admin.delete_order_package($1::uuid) as r",
  order_paid_now: "select admin.order_paid_now($1::uuid) as r",
  add_order_paid_now: "select admin.add_order_paid_now($1::uuid, $2::uuid, $3::text, $4::bigint) as r",
  void_order_paid_now: "select admin.void_order_paid_now($1::uuid, $2::integer, $3::text) as r",
  // PLAT-0019: the next free official order number (read only, consumes nothing), a check of a number the staff member typed, and the priced simple order with a CHOSEN number.
  // The chosen number travels in a transaction setting that the order insert reads (private.issue_order_ref); `from s` makes sure the setting is made before the order is created.
  next_order_ref_preview: "select admin.next_order_ref_preview() as r",
  check_order_ref: "select admin.check_order_ref($1::text) as r",
  create_simple_order_priced_numbered: "with s as materialized (select set_config('m1.requested_order_ref', $11::text, true) as v), c as materialized (select admin.create_simple_order($1::uuid, $2::text, $3::text, $4::integer, $5::bigint, $6::text, $7::jsonb, $8::bigint, $9::bigint, $10::bigint) as r from s) select r, coalesce(current_setting('m1.replayed', true), '') = 'true' as replayed from c",
  // PLAT-0031: services and test accounts
  create_service_order: "with c as materialized (select admin.create_service_order($1::uuid, $2::text, $3::bigint, $4::text, $5::boolean, $6::text, $7::text) as r) select r, coalesce(current_setting('m1.replayed', true), '') = 'true' as replayed from c",
  complete_service_order: "with c as materialized (select admin.complete_service_order($1::uuid, $2::text, $3::bigint, $4::boolean, $5::text) as r) select r, coalesce(current_setting('m1.replayed', true), '') = 'true' as replayed from c",
  service_orders_among: "select admin.service_orders_among($1::uuid[]) as r",
  test_account_precheck: "select admin.test_account_precheck($1::text) as r",
  test_account_register: "select admin.test_account_register($1::uuid, $2::text, $3::boolean) as r",
  test_account_list: "select admin.test_account_list() as r",
  test_account_load_sample: "select admin.test_account_load_sample($1::uuid) as r",
  test_account_delete: "select admin.test_account_delete($1::uuid) as r",
  test_service_order_create: "select admin.test_service_order_create($1::uuid, $2::text, $3::bigint, $4::uuid, $5::boolean, $6::text) as r",
  // Sign-in security (PLAT-0021): reachable only through authCall below, with the claims of the token the server verified.
  auth_issue_login_code: "select admin.auth_issue_login_code($1::boolean, $2::text) as r",
  auth_cancel_login_code: "select admin.auth_cancel_login_code($1::uuid)::text as r",
  auth_check_totp_allowed: "select admin.auth_check_totp_allowed($1::text)::text as r",
  auth_record_totp_failure: "select admin.auth_record_totp_failure($1::text)::text as r",
  auth_mark_reauth: "select admin.auth_mark_reauth()::text as r",
  auth_reauth_fresh: "select admin.auth_reauth_fresh() as r",
  auth_staff_mfa_fresh: "select admin.my_mfa_fresh() as r",
  auth_begin_factor: "select admin.auth_begin_factor($1::uuid)::text as r",
  auth_authorize_factor: "select admin.auth_authorize_factor($1::uuid)::text as r",
  auth_revoke_factor: "select admin.auth_revoke_factor($1::uuid)::text as r",
  auth_register_challenge: "select admin.auth_register_challenge($1::uuid)::text as r",
  // PLAT-0022: first enrolment, signup continuation, staff trusted browser
  auth_signup_status: "select admin.auth_signup_status($1::text, $2::text) as r",
  auth_open_first_enrollment: "select admin.auth_open_first_enrollment() as r",
  auth_enroll_allowed: "select admin.auth_enroll_allowed() as r",
  auth_create_signup_continuation: "select admin.auth_create_signup_continuation($1::uuid, $2::text) as r",
  // PLAT-0023: the signup handoff between two browsers (gateway only; the secrets are the proof)
  auth_set_signup_handoff: "select admin.auth_set_signup_handoff($1::uuid, $2::text, $3::text, $4::text) as r",
  auth_signup_handoff_key: "select admin.auth_signup_handoff_key($1::uuid) as r",
  auth_stage_signup_handoff: "select admin.auth_stage_signup_handoff($1::uuid, $2::text, $3::text) as r",
  auth_approve_signup_handoff: "select admin.auth_approve_signup_handoff($1::text, $2::text) as r",
  auth_signup_handoff_status: "select admin.auth_signup_handoff_status($1::text) as r",
  auth_take_signup_handoff: "select admin.auth_take_signup_handoff($1::text) as r",
  auth_start_signup_session: "select admin.auth_start_signup_session($1::text) as r",
  auth_onboarding_pending: "select admin.auth_onboarding_pending() as r",
  auth_finish_onboarding: "select admin.auth_finish_onboarding()::text as r",
  auth_trust_browser: "select admin.auth_trust_browser($1::text, $2::uuid) as r",
  auth_bind_trusted_browser: "select admin.auth_bind_trusted_browser($1::uuid, $2::text) as r",
  auth_staff_trusted: "select admin.auth_staff_trusted() as r",
  auth_forget_browser: "select admin.auth_forget_browser($1::uuid) as r",
  auth_revoke_my_trusted_browsers: "select admin.auth_revoke_my_trusted_browsers($1::text)::text as r",
  auth_my_trusted_browsers: "select admin.auth_my_trusted_browsers() as r",
} as const;

export type StaffCallName = keyof typeof CALLS;

/** The calls that change data. For these, "nothing was changed" must be TRUE whenever the screen says it. */
const WRITE_CALLS: ReadonlySet<StaffCallName> = new Set<StaffCallName>([
  "create_customer", "issue_claim_code", "revoke_claim_code", "create_order", "create_order_priced", "create_order_costed", "add_order_cost", "edit_order_cost",
  "void_order_cost", "set_order_costs_complete", "verify_historical_completion", "transition_order", "publish_tracking_event",
  "publish_tracking_update", "publish_tracking_correction", "set_order_fulfillment_type", "adopt_new_workflow", "retract_tracking_event", "record_payment", "reverse_payment", "set_policy",
  "add_order_receipt", "remove_order_receipt",
  "create_refund", "confirm_refund", "cancel_refund", "correct_refund", "decide_refund_loyalty", "allocate_historical_refund", "hist_set_refund_link",
  "record_refund_recovery", "hist_set_refund_recovery",
  // Reading a STAGED batch brings it up to date first (a purchase another batch imported meanwhile is skipped), so it is a write call.
  "hist_stage_batch", "hist_get_batch", "hist_update_row", "hist_set_row_decision", "hist_merge_groups", "hist_unmerge_group", "hist_set_group_customer",
  "hist_resolve_flag", "hist_discard_batch", "hist_commit_batch", "hist_store_attachment", "hist_add_attachment", "hist_set_attachment_class",
  "hist_mark_attachment_unavailable", "hist_set_order_items", "record_historical_payments", "add_expense", "update_expense", "delete_expense",
  "add_recurring_expense", "stop_recurring_expense", "run_recurring_expenses_job",
  // sign-in security (PLAT-0021): issuing and cancelling a code, counting a failure and the fresh-password mark write
  "auth_issue_login_code", "auth_cancel_login_code", "auth_record_totp_failure", "auth_mark_reauth", "auth_begin_factor", "auth_authorize_factor", "auth_revoke_factor", "auth_register_challenge", "auth_signup_status", "auth_open_first_enrollment", "auth_create_signup_continuation", "auth_start_signup_session", "auth_finish_onboarding", "auth_trust_browser", "auth_bind_trusted_browser", "auth_forget_browser", "auth_revoke_my_trusted_browsers",
  "auth_open_first_enrollment", "auth_create_signup_continuation", "auth_start_signup_session", "auth_finish_onboarding", "auth_trust_browser", "auth_bind_trusted_browser", "auth_forget_browser", "auth_revoke_my_trusted_browsers",
  // Permanent deletion of synthetic test records (DEV only). Not keyed: a repeat finds nothing left and is refused, never done twice.
  "synthetic_customer_delete", "synthetic_batch_delete", "synthetic_selection_delete", "records_delete", "records_delete_choice", "unlinked_account_delete", "auth_set_signup_handoff", "auth_stage_signup_handoff", "auth_approve_signup_handoff", "auth_take_signup_handoff", "assign_order_reference",
  "create_simple_order", "add_order_package", "update_order_package", "add_order_cost_simple", "record_paylater",
  "create_simple_order_priced", "add_order_cashback", "void_order_cashback", "update_order_package_located",
  "set_package_contents", "delete_order_package", "add_order_paid_now", "void_order_paid_now",
  "correct_package_update", "transition_order_override", "set_test_order", "update_order_package_shared", "unlink_customer_account", "merge_customer_profiles", "reverse_customer_merge", "add_order_receipt_kind", "set_receipt_visibility", "create_simple_order_priced_numbered",
  "create_service_order", "complete_service_order", "test_account_register", "test_account_load_sample", "test_account_delete", "test_service_order_create",
]);
/** The writes that carry an idempotency key: sending the same form again within the replay window cannot save it twice. */
const KEYED_CALLS: ReadonlySet<StaffCallName> = new Set<StaffCallName>([
  "create_order", "create_order_priced", "create_order_costed", "record_payment", "add_order_cost", "edit_order_cost", "void_order_cost", "set_order_costs_complete",
  "add_order_receipt", "remove_order_receipt", "create_refund", "confirm_refund", "cancel_refund", "correct_refund", "decide_refund_loyalty", "record_refund_recovery",
  "create_simple_order", "add_order_cost_simple", "create_simple_order_priced", "add_order_cashback", "void_order_cashback", "create_simple_order_priced_numbered",
  "create_service_order", "complete_service_order", "test_service_order_create",
]);
export const isWriteCall = (name: StaffCallName): boolean => WRITE_CALLS.has(name);

/** Client-side limit for one query; the database's own statement_timeout (10 s) normally answers first. */
export const QUERY_TIMEOUT_MS = 12_000;

let pool: Pool | null = null;

/** True when the gateway secret is set. The value itself is never logged or returned. */
export function isGatewayConfigured(env: Readonly<Record<string, string | undefined>> = process.env): boolean {
  return Boolean(env.STAFF_GATEWAY_DATABASE_URL);
}

function getPool(): Pool {
  if (pool) return pool;
  const connectionString = process.env.STAFF_GATEWAY_DATABASE_URL;
  if (!connectionString) {
    logStaffDiagnostic({ stage: "config", reason: "env_missing" });
    throw new StaffUnavailableError("The staff gateway is not configured.");
  }
  // The database connection is always TLS-verified unless it is a loopback address (see gateway-tls.ts).
  let connection;
  try {
    connection = gatewayConnection(connectionString);
  } catch (error) {
    if (error instanceof GatewayConfigError) {
      logStaffDiagnostic({ stage: "config", reason: error.problem });
      throw new StaffUnavailableError("The staff gateway is not configured correctly.");
    }
    throw error;
  }
  pool = new Pool({
    ...connection,
    max: 4,
    idleTimeoutMillis: 10_000,
    connectionTimeoutMillis: 5_000,
    // The database cancels a statement after 10 s (see staffCallMeta). This client-side limit, a little longer, is for a connection that
    // goes silent without closing (a half-open socket): without it the call would wait for the platform's own timeout and the person
    // would never be told honestly that the result is unknown.
    query_timeout: QUERY_TIMEOUT_MS,
    application_name: "m1-staff-gateway",
  });
  // A broken idle connection must not crash the server, and neither must a late socket error on a connection that was already released or
  // destroyed: every pooled client keeps a no-op listener for its whole life.
  pool.on("error", () => {});
  pool.on("connect", (connected) => {
    connected.on("error", () => {});
  });
  return pool;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type Stage = "connect" | "call" | "commit";

/**
 * Turns a failure into a message that is TRUE. The database's own messages for the business rules are written for staff; an
 * unknown error shows nothing about its cause. Where the message says "nothing was changed" it is because the failure came
 * from the database (which rolled the transaction back) or happened before COMMIT was sent (so the transaction can only
 * roll back). The one exception, a COMMIT whose answer never arrived, gets its own error that says so.
 */
function mapError(error: unknown, name: StaffCallName, stage: Stage): Error {
  const e = error as { code?: string; message?: string; severity?: string };
  const message = typeof e?.message === "string" ? e.message : "";
  const write = WRITE_CALLS.has(name);
  // Only an ordinary, non-fatal error report comes from the database answering us. A FATAL one, a reset socket or a
  // timeout means the connection itself failed.
  const reportedByDatabase = e?.severity === "ERROR" && stage !== "connect";
  if (reportedByDatabase) {
    switch (e?.code) {
      case "42501":
        // A trusted browser is staff, but this action wants the authenticator again (see private.require_strict_mfa()).
        if (/verify your authenticator again/.test(message)) return new StaffVerifyError();
        return new StaffPermissionError();
      case "M1K01": // the key was used for a different request
      case "M1K02": // the key was used, and the original can no longer be confirmed (expired, reversed, cancelled)
        return new StaffOperationError(message.replace(/^.*?ERROR:\s*/, ""), { retireKey: true });
      case "M1K03": // the paid amount is not the one the person saw (the key was not used: the claim rolled back)
      case "P0002": // not found
      case "22023": // invalid parameter value (our validations)
      case "55000": // object not in the right state (our business rules)
      case "54000": // a limit
        // These are raised by our own functions with a message written for staff.
        return new StaffOperationError(message.replace(/^.*?ERROR:\s*/, ""));
      case "23505": // a unique index (a receipt reference already used, a second reversal)
        // The driver's text would name an index; the screen gets a fixed sentence instead.
        return new StaffOperationError("That value has already been used. Nothing was changed.");
      case "23514": // a check constraint
      case "23502": // a missing value
      case "23503": // a record that does not exist
        return new StaffOperationError("That change is not allowed. Nothing was changed.");
      case "57014": // statement_timeout: the database cancelled it and rolled back
        return new StaffUnavailableError(TOO_SLOW);
      default:
        // Never echo an unknown error to a screen: it could name a table or a column. The code goes to the server log.
        logStaffDiagnostic(classifyGatewayFailure(error));
        return new StaffUnavailableError(UNEXPECTED);
    }
  }
  logStaffDiagnostic(classifyGatewayFailure(error));
  // The connection failed. If COMMIT was already sent, the change may or may not have been saved.
  if (write && stage === "commit") return new StaffOutcomeUnknownError(KEYED_CALLS.has(name));
  // Before COMMIT was sent nothing can have been committed: the open transaction is rolled back when the connection ends.
  return new StaffUnavailableError(write ? UNAVAILABLE_NOTHING_CHANGED : "The staff service is not available right now. Try again in a moment.");
}

/**
 * Runs one listed staff function as the verified person, in one transaction. Returns the function's single result and
 * whether it was a repeat of an earlier request. Nothing is committed unless the function succeeds.
 */
export async function staffCallMeta<T>(staff: VerifiedStaff, name: StaffCallName, params: readonly unknown[] = []): Promise<{ value: T; replayed: boolean }> {
  if (!UUID.test(staff.userId) || !UUID.test(staff.sessionId)) throw new StaffPermissionError();
  const sql = CALLS[name];
  let client: PoolClient | null = null;
  let stage: Stage = "connect";
  let broken = false;
  // A connection that dies while a request is using it makes the driver emit an 'error' event on the checked-out client. With no
  // listener Node treats that as an uncaught exception and the whole server process goes down. The failure itself reaches us as the
  // rejected query below, so the event only needs to be absorbed.
  const absorb = () => {};
  try {
    client = await getPool().connect();
    client.on("error", absorb);
    await client.query("begin");
    await client.query("set local statement_timeout = '10s'");
    // The claims the staff functions read through auth.uid() and auth.jwt(): the person, the assurance level the
    // server verified, and the sign-in session the database will check against the auth service's own record.
    const claims = JSON.stringify({ sub: staff.userId, role: "authenticated", aal: staff.aal ?? "aal2", session_id: staff.sessionId, email: staff.email ?? undefined });
    await client.query("select set_config('request.jwt.claims', $1, true)", [claims]);
    stage = "call";
    const result = await client.query(sql, [...params]);
    stage = "commit";
    await client.query("commit");
    const row = result.rows[0] as { r?: unknown; replayed?: unknown } | undefined;
    return { value: row?.r as T, replayed: row?.replayed === true };
  } catch (error) {
    broken = (error as { severity?: string } | null)?.severity !== "ERROR";
    // After a database error the connection is healthy and must be rolled back. After a connection failure it is not: asking it to roll back
    // would wait for another answer that may never come, so it is destroyed instead (the database rolls back an open transaction when the
    // connection ends).
    if (client && !broken) {
      try {
        await client.query("rollback");
      } catch {
        broken = true; // the connection could not even roll back: it is destroyed, never returned to the pool
      }
    }
    throw error instanceof StaffUnavailableError ? error : mapError(error, name, stage);
  } finally {
    client?.removeListener("error", absorb);
    client?.release(broken ? true : undefined);
  }
}

/** As staffCallMeta, for the many calls where "was it a repeat" does not matter. */
export async function staffCall<T>(staff: VerifiedStaff, name: StaffCallName, params: readonly unknown[] = []): Promise<T> {
  return (await staffCallMeta<T>(staff, name, params)).value;
}

/** What the daily recurring-expense run did (counts only). */
export interface RecurringJobResult {
  schedules_due: number;
  schedules_run: number;
  entries_posted: number;
  today: string;
}

/**
 * The daily recurring-expense run (PLAT-0028). It has no signed-in person: it is called by the scheduler route after that route checked its secret. The database accepts it only from this
 * server connection and only with the marker set here for this one transaction; a staff member, a customer or the Data API cannot run it. One transaction: either every due entry is posted and
 * every schedule moves forward, or nothing changes. A failure is thrown without detail.
 */
export async function runRecurringExpensesJob(): Promise<RecurringJobResult> {
  let client: PoolClient | null = null;
  let broken = false;
  const absorb = () => {};
  try {
    client = await getPool().connect();
    client.on("error", absorb);
    await client.query("begin");
    await client.query("set local statement_timeout = '25s'");
    await client.query("select set_config('request.jwt.claims', $1, true)", [JSON.stringify({ role: "authenticated" })]);
    await client.query("select set_config('m1.system_job', 'recurring_expenses', true)");
    const statement = CALLS.run_recurring_expenses_job;
    const result = await client.query(statement);
    await client.query("commit");
    return (result.rows[0] as { r: RecurringJobResult }).r;
  } catch (error) {
    broken = (error as { severity?: string } | null)?.severity !== "ERROR";
    if (client && !broken) await client.query("rollback").catch(() => undefined);
    throw new StaffUnavailableError("The recurring-expense run did not complete; nothing was changed.");
  } finally {
    client?.removeListener("error", absorb);
    client?.release(broken ? true : undefined);
  }
}

/** Closes the pool (used by tests and on shutdown). */
export async function closeGateway(): Promise<void> {
  const current = pool;
  pool = null;
  await current?.end().catch(() => {});
}

// ---------------------------------------------------------------------------------------------------------------
// Customer sign-in security (PLAT-0021). The same server-only connection, a SEPARATE fixed list, and the claims of the token the server itself
// verified (the assurance level and the authentication methods as the auth service signed them), never a synthesized "aal2" and never a claim
// taken from the browser. Only the functions that must not be callable with a customer's own token are here: issuing the e-mail code (the code
// is returned to the server once), the attempt counting of the authenticator, the fresh-password mark and the staff authenticator freshness.
// ---------------------------------------------------------------------------------------------------------------
export type AuthCallName = "issue_login_code" | "cancel_login_code" | "check_totp_allowed" | "record_totp_failure" | "mark_reauth" | "reauth_fresh" | "staff_mfa_fresh" | "begin_factor" | "authorize_factor" | "revoke_factor" | "register_challenge" | "open_first_enrollment" | "enroll_allowed" | "start_signup_session" | "onboarding_pending" | "finish_onboarding" | "trust_browser" | "bind_trusted_browser" | "staff_trusted" | "forget_browser" | "revoke_my_trusted_browsers" | "my_trusted_browsers";

/** What the server verified about the token of this request. */
export interface VerifiedAuthSession {
  userId: string;
  sessionId: string;
  aal: string;
  amr: readonly { method: string; timestamp?: number }[];
}

/** The database does not have the sign-in security functions yet (the application was deployed before the migration). Callers that can work without the feature treat it as "not switched on". */
export class AuthFeatureMissingError extends Error {
  constructor() {
    super("the sign-in security functions are not installed");
    this.name = "AuthFeatureMissingError";
  }
}

/** A limit of the sign-in security rules (too many codes, too many wrong tries). The message is written for the customer. */
export class AuthLimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AuthLimitError";
  }
}

/**
 * The one call that has no signed-in person yet: right after a NEW signup the server stores the continuation of the browser that signed up (see admin.auth_create_signup_continuation).
 * The database only accepts a brand-new, unconfirmed account and a long random secret, and only on the server's connection. No claims of a person are made up for it.
 */
export async function signupCall(userId: string, secret: string): Promise<boolean> {
  if (!UUID.test(userId)) return false;
  let client: PoolClient | null = null;
  let broken = false;
  const absorb = () => {};
  try {
    client = await getPool().connect();
    client.on("error", absorb);
    await client.query("begin");
    await client.query("set local statement_timeout = '10s'");
    await client.query("select set_config('request.jwt.claims', $1, true)", [JSON.stringify({ role: "authenticated" })]);
    const statement = CALLS.auth_create_signup_continuation;
    const result = await client.query(statement, [userId, secret]);
    await client.query("commit");
    return (result.rows[0] as { r?: unknown } | undefined)?.r === true;
  } catch (error) {
    broken = (error as { severity?: string } | null)?.severity !== "ERROR";
    if (client && !broken) await client.query("rollback").catch(() => undefined);
    return false;
  } finally {
    client?.removeListener("error", absorb);
    client?.release(broken ? true : undefined);
  }
}

export type SignupStatus = { status: "new" | "unconfirmed" | "confirmed" } | { status: "limited" } | { status: "invalid" } | { status: "unavailable" };

/**
 * The sign-up form's one question (PLAT-0022-B): does this address already have an authentication account, and has it been confirmed? The attempt is counted and limited inside the database BEFORE the
 * answer is given. There is no person yet, so no claims of a person are made up; the database accepts the call only on the server's secret connection. Nothing but the one word comes back.
 */
export async function signupStatus(email: string, ipHash: string | null): Promise<SignupStatus> {
  let client: PoolClient | null = null;
  let broken = false;
  const absorb = () => {};
  try {
    client = await getPool().connect();
    client.on("error", absorb);
    await client.query("begin");
    await client.query("set local statement_timeout = '10s'");
    await client.query("select set_config('request.jwt.claims', $1, true)", [JSON.stringify({ role: "authenticated" })]);
    const statement = CALLS.auth_signup_status;
    const result = await client.query(statement, [email, ipHash]);
    await client.query("commit");
    const word = (result.rows[0] as { r?: unknown } | undefined)?.r;
    return word === "new" || word === "unconfirmed" || word === "confirmed" ? { status: word } : { status: "unavailable" };
  } catch (error) {
    const e = error as { code?: string; severity?: string } | null;
    broken = e?.severity !== "ERROR";
    if (client && !broken) await client.query("rollback").catch(() => undefined);
    if (!broken && e?.code === "54000") return { status: "limited" };
    if (!broken && e?.code === "22023") return { status: "invalid" };
    return { status: "unavailable" };
  } finally {
    client?.removeListener("error", absorb);
    client?.release(broken ? true : undefined);
  }
}

export type HandoffCallName = "set_signup_handoff" | "signup_handoff_key" | "stage_signup_handoff" | "approve_signup_handoff" | "signup_handoff_status" | "take_signup_handoff";

/**
 * The signup handoff calls (PLAT-0023): like signupCall there is no signed-in person (the phone has no session at all, the computer has none yet), so no claims of a person are made up. The database
 * accepts them only on the server's secret connection, and every one needs a secret (or a hash of one) that only the right browser holds. Returns null when the database refuses or is unavailable.
 */
export async function handoffCall<T>(name: HandoffCallName, params: readonly unknown[]): Promise<T | null> {
  let client: PoolClient | null = null;
  let broken = false;
  const absorb = () => {};
  try {
    client = await getPool().connect();
    client.on("error", absorb);
    await client.query("begin");
    await client.query("set local statement_timeout = '10s'");
    await client.query("select set_config('request.jwt.claims', $1, true)", [JSON.stringify({ role: "authenticated" })]);
    const statement = CALLS[`auth_${name}` as StaffCallName];
    const result = await client.query(statement, [...params]);
    await client.query("commit");
    return ((result.rows[0] as { r?: unknown } | undefined)?.r ?? null) as T | null;
  } catch (error) {
    broken = (error as { severity?: string } | null)?.severity !== "ERROR";
    if (client && !broken) await client.query("rollback").catch(() => undefined);
    return null;
  } finally {
    client?.removeListener("error", absorb);
    client?.release(broken ? true : undefined);
  }
}

export async function authCall<T>(who: VerifiedAuthSession, name: AuthCallName, params: readonly unknown[] = []): Promise<T> {
  if (!UUID.test(who.userId) || !UUID.test(who.sessionId)) throw new StaffPermissionError();
  let client: PoolClient | null = null;
  let broken = false;
  const absorb = () => {};
  try {
    client = await getPool().connect();
    client.on("error", absorb);
    await client.query("begin");
    await client.query("set local statement_timeout = '10s'");
    const claims = JSON.stringify({ sub: who.userId, role: "authenticated", aal: who.aal, session_id: who.sessionId, amr: who.amr });
    await client.query("select set_config('request.jwt.claims', $1, true)", [claims]);
    const statement = CALLS[`auth_${name}` as StaffCallName];
    const result = await client.query(statement, [...params]);
    await client.query("commit");
    const row = result.rows[0] as { r?: unknown } | undefined;
    return row?.r as T;
  } catch (error) {
    const e = error as { code?: string; message?: string; severity?: string } | null;
    broken = e?.severity !== "ERROR";
    if (client && !broken) {
      try {
        await client.query("rollback");
      } catch {
        broken = true;
      }
    }
    if (!broken && e?.code === "42883") throw new AuthFeatureMissingError();
    if (!broken && e?.code === "54000") throw new AuthLimitError((e.message ?? "").replace(/^.*?ERROR:\s*/, "") || "Too many attempts. Try again later.");
    if (!broken && e?.code === "42501") throw new StaffPermissionError();
    if (!broken && e?.code === "55000") throw new StaffOperationError((e.message ?? "").replace(/^.*?ERROR:\s*/, ""));
    logStaffDiagnostic(classifyGatewayFailure(error));
    throw new StaffUnavailableError("Sign-in security is not available right now. Try again in a moment.");
  } finally {
    client?.removeListener("error", absorb);
    client?.release(broken ? true : undefined);
  }
}
