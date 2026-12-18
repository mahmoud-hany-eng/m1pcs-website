import type { AdoptionOption, FulfillmentType, NextStatus, TrackingPhase, WorkflowStageEntry } from "@/lib/workflow/types";
import type { DepositPolicy } from "@/lib/platform/pricing";
import type { RefundFigures } from "./refund-types";
export type { AdoptionOption, FulfillmentType, NextStatus, TrackingPhase, WorkflowStageEntry };

/** The shapes the staff functions return (all money in integer QAR minor units). Hand-maintained, like the other row types. */
export interface DashboardSummary {
  total_orders: number;
  awaiting_confirmation: number;
  awaiting_deposit: number;
  /** The next three exist once the order workflow migration is applied (absent from an earlier database). */
  order_confirmed?: number;
  live_tracking?: number;
  awaiting_scheduling?: number;
  under_assembly: number;
  ready_for_delivery: number;
  delivered: number;
  on_hold: number;
  cancelled: number;
  customers: number;
  /** Present only for someone who may read payments. */
  outstanding_balance_minor?: number;
  orders_with_balance?: number;
  deposit_shortfalls?: DepositShortfall[];
  recent_orders: RecentOrder[];
}
export interface DepositShortfall {
  id: string;
  order_ref: string;
  status: string;
  deposit_required_minor: number;
  amount_paid_minor: number;
  customer_name: string;
}
export interface RecentOrder {
  id: string;
  order_ref: string;
  status: string;
  status_label: string;
  total_minor: number;
  created_at: string;
  customer_name: string;
}
export interface CustomerListRow {
  id: string;
  customer_code: string;
  full_name: string;
  phone: string | null;
  email: string | null;
  source: string;
  created_at: string;
  order_count: number;
  linked_accounts: number;
}
/** The Customers page's sorts (admin.list_customers_page). The two total-spent sorts reveal the size of order prices, so they need orders.read. */
export type CustomersSort = "historical_first" | "oldest" | "newest" | "name_asc" | "name_desc" | "spent_desc" | "spent_asc";
/** A customer in the sorted Customers list: everything CustomerListRow has, plus how the list was ordered. `created_at` is the profile's own creation time and is never changed. */
export interface CustomerListEntry extends CustomerListRow {
  /** The effective "customer since": the completion date of the earliest historical order for a historical customer, the profile's creation time for everyone else. */
  customer_since: string;
  /** At least one imported historical order. Permanent: a later website account or order never changes it. */
  is_historical: boolean;
  /** The sum of the customer's final net order prices (cancelled orders excluded; payments are never added). Present only for a person who may read orders. */
  total_spent_minor?: number;
}
/** One page of the Customers list, searched, sorted and counted by the database. */
export interface CustomersPage {
  /** Customers that match the search, across ALL pages. */
  total: number;
  /** The page actually returned (the database moves a page past the end back to the last one). */
  page: number;
  pages: number;
  page_size: number;
  /** 1-based position of the first and last row shown ("Showing 1–50 of 120"); both 0 when nothing matches. */
  first: number;
  last: number;
  sort: CustomersSort;
  search: string;
  /** True for a person who may read orders: the total-spent figures and sorts are available. */
  can_see_spend: boolean;
  rows: CustomerListEntry[];
}
export interface CustomerOrderRow {
  id: string;
  order_ref: string;
  status: string;
  status_label: string;
  total_minor: number;
  amount_paid_minor: number;
  balance_due_minor: number;
  created_at: string;
  /** The date the order is listed by: its creation date, or the completion date of a historical WhatsApp order (whose placement date is not known). */
  order_date?: string;
  origin?: "platform" | "historical_import";
}
export interface CustomerDetail {
  id: string;
  customer_code: string;
  full_name: string;
  phone: string | null;
  email: string | null;
  source: string;
  preferred_language: string;
  delivery_address: string | null;
  marketing_consent: boolean;
  created_at: string;
  linked_accounts: number;
  orders?: CustomerOrderRow[];
  loyalty_points?: number;
}
/** A website account linked to a customer record (what the customer page shows the owner). */
export interface LinkedAccount {
  user_id: string;
  email: string | null;
  linked_at: string;
  linked_via: "self_signup" | "claim_code" | "admin";
}
export interface ClaimCodeRow {
  id: string;
  created_at: string;
  expires_at: string;
  used_at: string | null;
  revoked_at: string | null;
  status: "active" | "used" | "revoked" | "expired";
}
export interface OrderListRow {
  id: string;
  order_ref: string;
  status: string;
  status_label: string;
  total_minor: number;
  deposit_required_minor: number;
  /** The amount was fixed when the order was confirmed. It does NOT mean any money has arrived. */
  deposit_fixed: boolean;
  /** Staff have recorded payments that cover the fixed deposit. The only way a deposit counts as paid. */
  deposit_received: boolean;
  amount_paid_minor: number;
  balance_due_minor: number;
  created_at: string;
  customer_id: string;
  customer_name: string;
  customer_code: string;
  /** Present once the order workflow migration is applied; an earlier database leaves them out. */
  workflow_version?: number;
  fulfillment_type?: FulfillmentType | null;
  /** Present once the pricing migration is applied. `total_minor` is always the GROSS order value; what has to be paid is `net_payable_minor`. */
  discount_minor?: number;
  loyalty_points_redeemed?: number;
  loyalty_credit_minor?: number;
  net_payable_minor?: number;
}
/** The Orders list for one page, worked out entirely by the database (admin.list_orders_page): filtered, sorted, counted and cut to the page. */
export type OrdersSort = "newest" | "oldest" | "price_asc" | "price_desc" | "profit_asc" | "profit_desc";
export interface OrdersPage {
  /** Orders that match every filter, across ALL pages. */
  total: number;
  /** The page actually returned (the database moves a page past the end back to the last one). */
  page: number;
  pages: number;
  page_size: number;
  /** 1-based position of the first and last row shown ("Showing 1-5 of 23"); both 0 when nothing matches. */
  first: number;
  last: number;
  sort: OrdersSort;
  filters: {
    search: string;
    status: string | null;
    /** The period the orders were PLACED in. Year and month are null when a custom range is in use (or no period is). */
    year: number | null;
    month: number | null;
    from: string | null;
    to: string | null;
    /** A custom range was given AND a year or month was too: the range won and the year and month were ignored. */
    range_overrides_period: boolean;
  };
  /** Years in which orders were placed (Qatar calendar), plus the current one, newest first. */
  years: number[];
  rows: OrderListRow[];
}
/** One PDF receipt attached to an order, as listed (never the file itself). */
export interface ReceiptMeta {
  id: string;
  file_name: string;
  size_bytes: number;
  uploaded_at: string;
  /** What kind of document it is (deposit_receipt, final_receipt, customer_invoice, warranty, supplier_invoice, internal, other). */
  category?: string;
  /** Whether the customer can see and download it. Private unless staff chose otherwise. */
  visible_to_customer?: boolean;
}
/** Another profile linked to the same website account (an existing duplicate), with what merging it would move. */
export interface MergeDuplicate {
  customer_id: string;
  full_name: string;
  customer_code: string | null;
  phone: string | null;
  linked_via: string;
  /** True only on the profile the customer created: a merge always goes INTO that profile, never the other way. */
  merge_here?: boolean;
  orders: number;
  refunds: number;
  points: number;
  blockers: string[];
}
export interface CustomerMergeRow {
  merge_id: string;
  merged_at: string;
  status: "active" | "reversed";
  via: "claim_code" | "owner_reconciliation";
  reversed_at: string | null;
  source: { customer_id: string; full_name: string; customer_code: string | null; phone: string | null };
  orders: number;
  refunds: number;
  points: number;
  blockers: string[];
}
export interface CustomerMergeOverview {
  duplicates: MergeDuplicate[];
  merges: CustomerMergeRow[];
}
/** What admin.my_staff_profile() answers for an active staff member: their own display name (null while none is set). The caller who is not staff gets null instead. */
export interface StaffHeaderProfile {
  display_name: string | null;
}
/** One receipt's file, as the download route reads it (admin.get_order_receipt). */
export interface ReceiptFile {
  id: string;
  order_id: string;
  file_name: string;
  size_bytes: number;
  content_base64: string;
}
/**
 * One row of the simplified Orders page (admin.list_orders_overview). The cost and profit keys exist ONLY for a person with finance.read and the
 * receipt keys ONLY for a person with payments.read: for anyone else the database leaves the keys out, so there is nothing to hide or to leak.
 */
export interface OverviewOrderRow {
  id: string;
  order_ref: string;
  customer_name: string;
  /** What the customer has to PAY: the order total less the discount and the redeemed loyalty credit (never the original total). */
  net_payable_minor: number;
  created_at: string;
  /** The date the order is listed and sorted by (completion date for a historical order). Absent from a database from before the import. */
  order_date?: string;
  origin?: "platform" | "historical_import";
  /** Recorded cost (actual + estimated); null when no cost has been entered (unknown, never zero). */
  cost_minor?: number | null;
  cost_state?: "missing" | "incomplete" | "complete";
  /** Order price less cost; null when the cost is unknown. */
  profit_minor?: number | null;
  /** True unless every cost is actual and was declared complete. */
  profit_is_provisional?: boolean;
  receipt_count?: number;
  receipts?: ReceiptMeta[];
}
/** The Orders page: one page of overview rows, worked out entirely by the database. */
export interface OrdersOverview extends Omit<OrdersPage, "rows"> {
  can_see_finance: boolean;
  can_see_receipts: boolean;
  can_manage_receipts: boolean;
  rows: OverviewOrderRow[];
}
export interface OrderItemDetail {
  position: number;
  kind: string;
  description: string;
  quantity: number;
  unit_price_minor: number;
  line_total_minor: number;
}
export interface OrderHistoryEntry {
  from_status: string | null;
  to_status: string;
  at: string;
  reason: string | null;
  by: string | null;
}
export interface TrackingEntry {
  id: string;
  status_code: string | null;
  title: string;
  message: string | null;
  published_at: string;
  retracted: boolean;
  retraction_reason: string | null;
  /** The fields below come with the order workflow migration; an earlier database leaves them out. */
  location?: string | null;
  occurred_at?: string | null;
  event_kind?: "update" | "correction";
  corrects_event_id?: string | null;
  correction_reason?: string | null;
  /** Who published it (staff display name). */
  by?: string | null;
}

export interface PaymentEntry {
  id: string;
  entry_type: "payment" | "reversal" | "refund";
  purpose: string;
  amount_minor: number;
  method: string;
  receipt_number: string | null;
  received_at: string;
  reverses_payment_id: string | null;
  reversed: boolean;
  recorded_by: string | null;
  internal_reference: string | null;
}
export interface OrderDetail {
  id: string;
  order_ref: string;
  status: string;
  status_label: string;
  customer: { id: string; customer_code: string; full_name: string; phone: string | null; email: string | null };
  total_minor: number;
  deposit_required_minor: number;
  /** The amount was fixed when the order was confirmed. It does NOT mean any money has arrived. */
  deposit_fixed: boolean;
  /** Staff have recorded payments that cover the fixed deposit. The only way a deposit counts as paid. */
  deposit_received: boolean;
  deposit_fixed_at: string | null;
  deposit_rate_bps: number | null;
  deposit_policy_version: number | null;
  deposit_rule: string | null;
  deposit_gate_status: string | null;
  amount_paid_minor: number;
  balance_due_minor: number;
  deposit_outstanding_minor: number;
  delivery_method: string | null;
  delivery_address: string | null;
  placed_via: string;
  created_at: string;
  items: OrderItemDetail[];
  history: OrderHistoryEntry[];
  tracking: TrackingEntry[];
  next_statuses: NextStatus[];
  workflow_version?: number;
  fulfillment_type?: FulfillmentType | null;
  tracking_phase?: TrackingPhase | null;
  /** The status the order was put on hold from, while it is on hold. */
  held_from?: string | null;
  status_is_terminal?: boolean;
  /** The order is inside its fulfilment branch, so its type can no longer be changed. */
  fulfillment_locked?: boolean;
  stages?: WorkflowStageEntry[];
  /** Owner only, earlier-workflow orders only: where this order could be placed on the current workflow. */
  adoption_options?: AdoptionOption[] | null;
  /** Present only for someone who may read payments. */
  payments?: PaymentEntry[];
  /**
   * The money, kept apart (present once the pricing migration is applied). `total_minor` is the GROSS value and never changes; the deposit is
   * taken from it. What the customer has to pay is `net_payable_minor`; `balance_due_minor` is that less the cash received.
   */
  discount_minor?: number;
  loyalty_points_redeemed?: number;
  loyalty_credit_minor?: number;
  net_payable_minor?: number;
  cash_balance_after_deposit_minor?: number;
  /** Who authorized the discount and why (staff only). Null when the order has no discount. */
  discount_record?: {
    mode: "fixed" | "percent";
    percent_bps: number | null;
    amount_minor: number;
    base_minor: number;
    reason: string;
    authorized_by: string | null;
    authorized_at: string;
  } | null;
  /** The points spent on the order. `returned` is true once a cancellation gave them back. */
  redemption_record?: { points: number; credit_minor: number; at: string; returned: boolean } | null;
}
/** What the order form needs for one customer's Pricing & Rewards section (admin.order_pricing_context). */
export interface OrderPricingContext {
  point_value_minor: number | null;
  earn_qar_per_point_minor: number | null;
  earning_base: string | null;
  /** False while the loyalty earning rule is not one that counts only payable money: discounts and redemption are switched off. */
  pricing_enabled: boolean;
  can_discount: boolean;
  can_redeem: boolean;
  /** Null for a staff member who may neither redeem points nor read the loyalty ledger. */
  points_balance: number | null;
  deposit_policy: DepositPolicy | null;
  deposit_policy_version: number | null;
}
export interface PaymentListRow {
  id: string;
  entry_type: "payment" | "reversal" | "refund";
  purpose: string;
  amount_minor: number;
  method: string;
  receipt_number: string | null;
  received_at: string;
  created_at: string;
  reverses_payment_id: string | null;
  reversed: boolean;
  order_id: string;
  order_ref: string;
  customer_id: string;
  customer_name: string;
  recorded_by: string | null;
  internal_reference: string | null;
}
export interface LoyaltyOverview {
  balances: { customer_id: string; customer_code: string; full_name: string; balance_points: number; entries: number }[];
  entries: { id: string; customer_id: string; full_name: string; entry_type: string; points: number; description: string; created_at: string; order_ref: string | null }[];
}
export interface PolicyRow {
  key: string;
  value: Record<string, unknown>;
  description: string;
  confirmation: "unconfirmed_default" | "confirmed_by_owner";
  open_question: string | null;
  version: number;
}
export interface PolicyVersionRow {
  version: number;
  value: Record<string, unknown>;
  confirmation: string;
  changed_at: string;
  changed_by: string | null;
  reason: string | null;
}
export interface DepositPreview {
  amount_minor: number;
  rate_bps: number | null;
  policy_version: number;
  rule: string;
  /** The subtotal the deposit was worked out on (the total less the discount). */
  after_discount_minor?: number;
}
export interface AuditRow {
  id: number;
  at: string;
  action: string;
  entity: string;
  entity_id: string | null;
  actor: string | null;
  details: Record<string, unknown>;
}

// ---------------------------------------------------------------------------------------------------------------
// Order costs, completion and financial reporting (PLAT-0006). Everything here comes from the owner-only finance functions of
// the database, except the completion fields and the customer order history, which any staff member who may read orders can see
// (they carry no cost, margin or supplier). Amounts are integer QAR minor units.
// ---------------------------------------------------------------------------------------------------------------
export type CostCategory = "components" | "international_shipping" | "customs_duties" | "assembly" | "local_delivery" | "payment_processing" | "other";
export type CostKind = "estimated" | "actual";
/** missing: no entry (the cost is UNKNOWN, never zero). incomplete: entries exist but are not declared complete, or an estimate remains. complete: declared complete. */
export type CostState = "missing" | "incomplete" | "complete";
/** none: no completed order. unavailable: completed orders but no cost entry on any. provisional: some order lacks complete costs. verified: every order has complete costs. */
export type ProfitState = "none" | "unavailable" | "provisional" | "verified";

export interface OrderCostEntry {
  id: string;
  category: CostCategory;
  description: string;
  amount_minor: number;
  cost_kind: CostKind;
  supplier_ref: string | null;
  incurred_on: string;
  notes: string | null;
  status: "active" | "voided";
  version: number;
  created_at: string;
  updated_at: string;
}
export interface OrderCostRevision {
  id: number;
  cost_id: string | null;
  action: "created" | "edited" | "voided" | "marked_complete" | "marked_incomplete";
  revision: number | null;
  old_values: Record<string, unknown> | null;
  new_values: Record<string, unknown> | null;
  reason: string | null;
  by: string | null;
  at: string;
}
export interface OrderCostSummary {
  gross_minor: number;
  discount_minor: number;
  loyalty_credit_minor: number;
  net_revenue_minor: number;
  amount_paid_minor: number;
  balance_due_minor: number;
  actual_cost_minor: number;
  estimated_cost_minor: number;
  recorded_cost_minor: number;
  entries: number;
  estimated_entries: number;
  cost_state: CostState;
  costs_complete: boolean;
  /** NULL when no cost is recorded: there is no profit to show, and it is never revenue minus zero. */
  profit_minor: number | null;
  profit_is_provisional: boolean;
  margin_bps: number | null;
}
export interface OrderCostsView {
  order_id: string;
  order_ref: string;
  status: string;
  completed_at: string | null;
  /** True once the order is completed: the revenue is the snapshot taken then. Before that it is what the revenue WOULD be. */
  revenue_recognized: boolean;
  needs_completion_verification: boolean;
  can_edit: boolean;
  summary: OrderCostSummary;
  entries: OrderCostEntry[];
  revisions: OrderCostRevision[];
}
export interface OrderCompletion {
  order_id: string;
  completed_at: string | null;
  basis: "transition" | "status_history" | "owner_verified" | null;
  basis_reason: string | null;
  needs_verification: boolean;
  can_verify: boolean;
  delivered_moves: { from_status: string | null; at: string; reason: string | null }[] | null;
}
/** One New-order cost row as the form sends it (amounts already in minor units). */
export interface NewOrderCost {
  category: CostCategory;
  description: string;
  amount_minor: number;
  cost_kind: CostKind;
  supplier_ref: string | null;
  incurred_on: string | null;
  notes: string | null;
}

/** One bucket of the report: the whole selected period, or one month of the year. */
export interface FinancialBucket extends Partial<RefundFigures> {
  month: number | null;
  completed_orders: number;
  gross_minor: number;
  discount_minor: number;
  loyalty_credit_minor: number;
  net_revenue_minor: number;
  actual_cost_minor: number;
  estimated_cost_minor: number;
  recorded_cost_minor: number;
  orders_costs_complete: number;
  orders_costs_incomplete: number;
  orders_costs_missing: number;
  profit_minor: number | null;
  profit_basis_revenue_minor: number;
  margin_bps: number | null;
  revenue_without_costs_minor: number;
  profit_state: ProfitState;
  outstanding_balance_minor: number;
  /** Cash and Fawran received (net of reversals) by the PAYMENT date: cash flow, never added to revenue. */
  cash_received_minor: number;
}
export interface FinancialReport {
  year: number;
  month: number | null;
  timezone: string;
  currency: string;
  period: FinancialBucket;
  months: FinancialBucket[];
  years: number[];
  needs_verification: { count: number; orders: { id: string; order_ref: string }[] };
  unrecognized_costs: { open_orders_minor: number; cancelled_orders_minor: number; delivered_unverified_minor: number };
}
export interface CompletedOrderRow {
  id: string;
  order_ref: string;
  customer_id: string;
  customer_name: string;
  completed_at: string;
  created_at: string;
  workflow_version: number;
  fulfillment_type: FulfillmentType | null;
  gross_minor: number;
  discount_minor: number;
  loyalty_credit_minor: number;
  net_revenue_minor: number;
  amount_paid_minor: number;
  balance_due_minor: number;
  // Present only for a person who holds finance.read.
  actual_cost_minor?: number;
  estimated_cost_minor?: number;
  cost_state?: CostState;
  profit_minor?: number | null;
  profit_is_provisional?: boolean;
  margin_bps?: number | null;
}
export interface CompletedOrdersPage {
  year: number;
  month: number | null;
  total: number;
  limit: number;
  offset: number;
  finance: boolean;
  /** Every year that has a completed order, plus the current one (Qatar calendar), newest first. */
  years: number[];
  rows: CompletedOrderRow[];
}
export interface OverviewSummary {
  year: number;
  years: number[];
  active_orders: number;
  completed_orders: number;
  needs_attention: {
    awaiting_confirmation: number;
    awaiting_deposit: number;
    on_hold: number;
    completion_to_verify: number;
    deposit_shortfalls?: number;
    completed_with_balance?: number;
  };
  recent_orders: { id: string; order_ref: string; status: string; status_label: string; total_minor: number; net_payable_minor: number; created_at: string; order_date?: string; origin?: "platform" | "historical_import"; customer_name: string }[];
  /** Present only for a person who holds finance.read. */
  financial?: {
    net_revenue_minor: number;
    profit_minor: number | null;
    margin_bps: number | null;
    profit_state: ProfitState;
    completed_orders: number;
    orders_costs_complete: number;
    orders_costs_incomplete: number;
    orders_costs_missing: number;
  };
}
export interface CustomerOrderLine {
  position: number;
  kind: string;
  description: string;
  quantity: number;
  unit_price_minor: number;
  line_total_minor: number;
  discount_share_minor: number;
  credit_share_minor: number;
  net_line_minor: number;
}
export interface CustomerOrderPayment {
  entry_type: string;
  purpose: string;
  amount_minor: number;
  method: string;
  receipt_number: string | null;
  received_at: string;
  reversed: boolean;
}
export interface CustomerOrderDetail {
  id: string;
  order_ref: string;
  status: string;
  status_label: string;
  workflow_version: number;
  fulfillment_type: FulfillmentType | null;
  delivery_method: string | null;
  created_at: string;
  completed_at: string | null;
  /** The date the order is listed by (the completion date of a historical WhatsApp order) and where it came from. Absent from a database from before the import. */
  order_date?: string;
  origin?: "platform" | "historical_import";
  needs_completion_verification: boolean;
  gross_minor: number;
  discount_minor: number;
  loyalty_points_redeemed: number;
  loyalty_credit_minor: number;
  net_payable_minor: number;
  deposit_required_minor: number;
  amount_paid_minor: number;
  balance_due_minor: number;
  items: CustomerOrderLine[];
  history: { from_status: string | null; to_status: string; at: string }[];
  tracking: { title: string; message: string | null; location: string | null; occurred_at: string | null; published_at: string; event_kind: string; retracted: boolean }[];
  /** Present only for a person who holds payments.read. */
  payments?: CustomerOrderPayment[];
}
export interface CustomerOrdersPage {
  total: number;
  limit: number;
  offset: number;
  orders: CustomerOrderDetail[];
}

// ---- the simplified workflow (PLAT-0013) ---------------------------------------------------------------------------------------------------
export interface PackageEvent {
  id: string;
  status: string;
  message: string | null;
  /** The place the update reports (optional). */
  location: string | null;
  /** "correction" for an entry the owner added after Live Tracking ended. */
  kind: "update" | "correction";
  created_at: string;
  by: string | null;
}
export interface OrderPackage {
  id: string;
  position: number;
  tracking_number: string | null;
  carrier: string | null;
  /** May the customer see the tracking number and the carrier or link? (They are kept either way.) */
  share_tracking?: boolean;
  /** What is in the package, in the owner's own words. Admin only: it is never part of a customer's view. */
  contents?: string | null;
  status: string;
  updated_at: string;
  /** Newest first. */
  events: PackageEvent[];
}
export interface OrderPaidNowEntry {
  id: string;
  description: string;
  amount_minor: number;
  status: "active" | "voided";
  version: number;
  created_at: string;
  by: string | null;
  voided_at: string | null;
  voided_by: string | null;
}
/** The owner's private "Amount paid now" tracker for one order. It is read by nothing else. */
export interface OrderPaidNowView {
  total_minor: number;
  can_edit: boolean;
  entries: OrderPaidNowEntry[];
}
export interface OrderPackagesView {
  /** Whole PC / component / bundle, or null for an order that was not created with the simplified form. */
  order_type: string | null;
  packages: OrderPackage[];
}
export interface PayLaterRow {
  id: string;
  method: string;
  amount_minor: number;
  created_at: string;
}

// ---- cashback received on an order (PLAT-0014) ----------------------------------------------------------------------------------------------
export interface CashbackEntry {
  id: string;
  vendor: string;
  description: string;
  amount_minor: number;
  status: "active" | "voided";
  version: number;
  created_at: string;
  by: string | null;
  voided_at: string | null;
  voided_by: string | null;
}
export interface OrderCashbackView {
  /** Active purchase costs (actual and estimated). */
  purchase_minor: number;
  /** Cashback actually received (active entries only). */
  cashback_minor: number;
  /** Net direct cost: actual purchase cost less received cashback, plus any estimated entries. The figure every profit uses. */
  net_minor: number;
  /** True when received cashback is above the actual purchase cost (a purchase cost was lowered or removed after the cashback). */
  exceeds: boolean;
  can_edit: boolean;
  entries: CashbackEntry[];
}

/** A website login no customer record uses (PLAT-0023). The address is masked: enough to recognise it, not enough to copy it. */
export interface UnlinkedAccount {
  user_id: string;
  email_masked: string | null;
  created_at: string;
  last_sign_in_at: string | null;
  confirmed: boolean;
}
export interface UnlinkedPlan {
  found: boolean;
  user_id?: string;
  email_masked?: string | null;
  created_at?: string;
  last_sign_in_at?: string | null;
  confirmed?: boolean;
  impact?: { sessions: number; identities: number; authenticators: number; customer_sessions: number; sign_in_attempts: number };
  blockers: string[];
  confirm_phrase?: string;
  fingerprint?: string;
  can_execute: boolean;
}
