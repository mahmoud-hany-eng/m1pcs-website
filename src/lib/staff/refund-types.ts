/**
 * The shapes the refund functions (admin.*refund*) return, as the website reads them. Money is in minor units (1/100 QAR). Dates are calendar days
 * (YYYY-MM-DD) in Asia/Qatar unless a field says timestamp. Staff only: a customer sees the customer-safe table through their own session (see
 * src/lib/accounts), never any of this.
 */
export type RefundStatus = "pending" | "confirmed" | "cancelled" | "failed" | "corrected";
export type RefundMethod = "cash" | "fawran" | "bank_transfer" | "card" | "other";
export type RefundScope = "full" | "partial";
export type RefundAllocation = "order" | "unallocated";
export type RefundSource = "staff" | "historical_import";
/** How an order stands against refunds: separate from its fulfilment status (a completed order can also be partially refunded). */
export type OrderRefundStatus = "none" | "refund_pending" | "partially_refunded" | "fully_refunded";
export type RefundLoyaltyStatus = "not_applicable" | "pending_review" | "applied" | "blocked" | "waived" | "reversed";

export interface RefundEligibility {
  eligible: boolean;
  reason: string | null;
  /** What the ceiling is worked out from: what was paid, or (historical order) the revenue recognised. */
  basis: "payments" | "historical_revenue" | null;
  /** A refund of a completed order reduces revenue; a refund of a cancelled order's deposit does not (no revenue was ever recognised). */
  revenue_effect: boolean | null;
  origin: string;
  order_status: string;
  ceiling_minor: number | null;
  revenue_minor: number | null;
  pending_minor: number;
  confirmed_minor: number;
  active_minor: number;
  active_count: number;
  remaining_minor: number;
  refund_status: OrderRefundStatus;
}

export interface RefundItemLine {
  item_id: string;
  position: number;
  description: string;
  quantity: number;
  unit_price_minor: number;
  refunded_quantity: number;
}

export interface LoyaltyPlan {
  applicable: boolean;
  award_points?: number;
  entitlement_points?: number;
  already_taken_back?: number;
  proposed_points: number;
  balance?: number;
  balance_after?: number;
  allowed: boolean;
  explanation: string;
}

export interface RefundResolved {
  ok: boolean;
  error?: string;
  amount_minor?: number;
  scope?: RefundScope;
  items?: { item_id: string; quantity: number; line_minor: number; description: string }[];
  items_minor?: number;
}

export interface RefundPreview {
  order: {
    id: string;
    order_ref: string;
    status: string;
    origin: string;
    total_minor: number;
    discount_minor: number;
    loyalty_credit_minor: number;
    net_payable_minor: number;
    amount_paid_minor: number;
    recognised_revenue_minor: number | null;
    customer_name: string;
    customer_code: string;
  };
  eligibility: RefundEligibility;
  resolved: RefundResolved;
  items: RefundItemLine[];
  financial: {
    amount_minor: number;
    revenue_effect: boolean;
    net_revenue_before_minor: number | null;
    net_revenue_after_minor: number | null;
    refunded_after_minor: number;
    remaining_after_minor: number;
    note: string;
  } | null;
  loyalty: LoyaltyPlan | null;
}

export interface OrderRefundRow {
  id: string;
  refund_ref: string;
  status: RefundStatus;
  scope: RefundScope;
  amount_minor: number;
  method: RefundMethod;
  refund_date: string;
  revenue_effect: boolean;
  reference: string | null;
  source: RefundSource;
  created_at: string;
  confirmed_at: string | null;
  reason: string | null;
  loyalty_status: RefundLoyaltyStatus | null;
  loyalty_points: number | null;
  loyalty_proposed: number | null;
}

export interface OrderRefunds {
  order_id: string;
  order_ref: string;
  eligibility: RefundEligibility;
  items: RefundItemLine[];
  refunds: OrderRefundRow[];
}

export interface RefundSummary {
  refund_status: OrderRefundStatus;
  confirmed_minor: number;
  pending_minor: number;
  remaining_minor: number;
  eligible: boolean;
}

export interface RefundListRow {
  id: string;
  refund_ref: string;
  status: RefundStatus;
  scope: RefundScope;
  allocation: RefundAllocation;
  source: RefundSource;
  amount_minor: number;
  method: RefundMethod;
  refund_date: string;
  revenue_effect: boolean;
  reference: string | null;
  created_at: string;
  order_id: string | null;
  order_ref: string | null;
  order_total_minor: number | null;
  customer_id: string | null;
  customer_name: string | null;
  customer_code: string | null;
  import_customer_name: string | null;
  loyalty_status: RefundLoyaltyStatus | null;
}

export interface RefundsPage {
  total: number;
  limit: number;
  offset: number;
  totals: {
    count: number;
    confirmed_minor: number;
    confirmed_count: number;
    pending_minor: number;
    pending_count: number;
    unallocated_minor: number;
    unallocated_count: number;
    full_count: number;
    partial_count: number;
  };
  rows: RefundListRow[];
}

export interface RefundEvent {
  event: string;
  from_status: string | null;
  to_status: string | null;
  reason: string | null;
  at: string;
  details: Record<string, unknown>;
}

export interface RefundDetail {
  refund: {
    id: string;
    refund_ref: string;
    order_id: string | null;
    customer_id: string | null;
    allocation: RefundAllocation;
    source: RefundSource;
    status: RefundStatus;
    scope: RefundScope;
    amount_minor: number;
    currency: string;
    method: RefundMethod;
    refund_date: string;
    revenue_effect: boolean;
    reference: string | null;
    created_at: string;
    confirmed_at: string | null;
    status_changed_at: string;
  };
  details: { reason: string; internal_notes: string | null; requested_by: string | null; confirmed_by: string | null } | null;
  items: { item_id: string; quantity: number; line_minor: number; description: string }[];
  events: RefundEvent[];
  loyalty: { status: RefundLoyaltyStatus; intent: "apply" | "leave" | null; points_proposed: number; points_applied: number; note: string | null } | null;
  loyalty_plan: LoyaltyPlan | null;
  order: { id: string; order_ref: string; status: string; origin: string; total_minor: number; net_payable_minor: number; amount_paid_minor: number } | null;
  customer: { id: string; customer_code: string; full_name: string } | null;
  provenance: { batch_id: string; source_row_number: number; imported_at: string; customer_name: string | null; file_date: string | null } | null;
  eligibility: RefundEligibility | null;
}

export interface CustomerRefunds {
  purchases_minor: number;
  refunded_minor: number;
  cash_refunded_minor: number;
  pending_minor: number;
  net_spending_minor: number;
  refunds: { id: string; refund_ref: string; order_id: string; order_ref: string; status: RefundStatus; scope: RefundScope; amount_minor: number; method: RefundMethod; refund_date: string }[];
}

/** The refund figures the report adds to every month and to the period. */
export interface RefundFigures {
  sales_revenue_minor: number;
  refunds_minor: number;
  refunds_count: number;
  refunds_unallocated_minor: number;
  refunds_on_costed_orders_minor: number;
  cash_refunded_minor: number;
  pending_refunds_minor: number;
  pending_refunds_count: number;
  net_revenue_after_refunds_minor: number;
  refund_rate_bps: number | null;
  profit_after_refunds_minor: number | null;
  margin_after_refunds_bps: number | null;
}

export interface RefundOverview {
  year: number;
  refunds_minor: number;
  refunds_count: number;
  unallocated_minor: number;
  cash_refunded_minor: number;
  pending_minor: number;
  pending_count: number;
  sales_revenue_minor: number;
}

/** What a refund call answers. */
export interface RefundResult {
  refund_id: string;
  refund_ref: string;
  status: RefundStatus;
  replayed: boolean;
}
