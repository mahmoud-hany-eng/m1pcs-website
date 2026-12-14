/**
 * The shapes the historical import functions return (admin.hist_*), as the website reads them. Owner only: nothing here reaches a customer.
 * Money is in minor units (1/100 QAR). Dates are calendar days (YYYY-MM-DD) in Asia/Qatar unless a field says timestamp.
 */
import type { Issue } from "./parse";

export type ImportStatus = "staged" | "committed" | "discarded";
export type RowKind = "purchase" | "refund" | "ad_expense" | "invalid_summary" | "invalid";
export type RowDecision = "import" | "skip";
export type RowStatus = "staged" | "skipped" | "imported";
export type CustomerChoice = "new" | "existing";
export type AttachmentStatus = "pending" | "stored" | "unavailable";
export type AttachmentClass = "unclassified" | "customer_receipt" | "supplier_invoice" | "internal";

export interface ImportTotals {
  orders: number;
  revenue_minor: number;
  cost_minor: number;
  orders_with_cost: number;
  profit_minor: number;
  points: number;
  loss_orders: number;
  customers: number;
  ad_rows: number;
  ad_minor: number;
  invalid_summary_rows: number;
  invalid_rows: number;
  skipped_by_owner: number;
  skipped_already_imported: number;
  data_rows: number;
  // refunds (rows the file marks as refunds; none of these is sales revenue)
  refunds: number;
  refund_minor: number;
  refunds_full: number;
  refunds_full_minor: number;
  refunds_partial: number;
  refunds_partial_minor: number;
  refunds_unallocated: number;
  refunds_unallocated_minor: number;
  gross_revenue_minor: number;
  net_revenue_minor: number;
  profit_after_refunds_minor: number;
  // cost recovery (PLAT-0011): the recorded direct costs of the file's sales, what the owner has recovered on its refunds, and the profit the refunds really cost
  original_costs_minor?: number;
  recovered_minor?: number;
  recoveries_stated?: number;
  recoveries_not_stated?: number;
  adjusted_direct_costs_minor?: number;
  refunds_in_profit_minor?: number;
  profit_reduction_minor?: number;
}

/** A thing the owner must look at: `error` blocks the import until decided, `warning`/`info` do not. */
export interface ImportFlag {
  flag_key: string;
  kind: "row_invalid" | "already_imported" | "possible_duplicate" | "possible_duplicate_refund" | "refund_link" | "identical_refunds" | "identical_rows" | "shared_phone" | "same_name_other_phone" | "missing_phone" | "existing_customer" | "previous_import" | string;
  severity: "error" | "warning" | "info";
  row_id: string | null;
  group_id: string | null;
  other_group_id: string | null;
  existing_customer_id: string | null;
  message: string;
  resolved: boolean;
  resolution: string | null;
}

export interface ImportRow {
  id: string;
  row_number: number;
  kind: RowKind;
  customer_name: string | null;
  phone: string | null;
  happened_on: string | null;
  month_label: string | null;
  revenue_minor: number | null;
  cost_minor: number | null;
  profit_minor: number | null;
  points: number;
  issues: Issue[];
  decision: RowDecision;
  skip_reason: string | null;
  status: RowStatus;
  corrected: boolean;
  group_id: string | null;
  group_no: number | null;
  order_ref: string | null;
  order_id: string | null;
  // refund rows
  refund_minor: number | null;
  refund_source: "refund_column" | "revenue" | "cost" | "profit" | "owner" | null;
  refund_reference: string | null;
  refund_note: string | null;
  refund_link_row: number | null;
  refund_link_order: string | null;
  refund_link_order_ref: string | null;
  /** Where the refund will be recorded: a sale of this file ("row"), an order that exists ("order"), or nowhere ("none": unallocated). */
  refund_target: "row" | "order" | "none" | null;
  refund_scope: "full" | "partial" | null;
  refund_problem: string | null;
  refund_target_ref: string | null;
  refund_remaining_minor: number | null;
  refund_ref: string | null;
  refund_allocation: "order" | "unallocated" | null;
  // the recoverable product cost of a refund row (null = not stated; 0 is an amount)
  refund_recovery_minor?: number | null;
  refund_recovery_file_minor?: number | null;
  refund_recovery_decided?: boolean;
  refund_recovery_problem?: string | null;
  refund_recovery_recognised_minor?: number | null;
  refund_recovery_needs_verify?: boolean;
  refund_recovery_verified?: boolean;
  refund_recovery_recorded_minor?: number | null;
}

/** A sale a refund row could belong to (never linked on its own: the owner chooses). */
export interface RefundCandidate {
  row_id: string;
  kind: "row" | "order";
  row_number: number | null;
  order_id: string | null;
  order_ref: string | null;
  happened_on: string | null;
  amount_minor: number;
  refundable_minor: number;
}

export interface ImportGroup {
  id: string;
  group_no: number;
  display_name: string;
  phone: string | null;
  merged_into: string | null;
  customer_choice: CustomerChoice;
  existing_customer_id: string | null;
  customer_code: string | null;
  orders: number;
  points: number;
  existing_balance_points: number;
}

export interface ImportAttachment {
  id: string;
  row_id: string;
  position: number;
  file_name: string;
  declared_ext: string | null;
  status: AttachmentStatus;
  classification: AttachmentClass;
  customer_visible: boolean;
  source_expiring: boolean;
  source_host: string | null;
  source_ref: string | null;
  byte_size: number | null;
  mime: string | null;
  unavailable_reason: string | null;
}

export interface ImportReport {
  batch_id: string;
  committed_at: string;
  orders: number;
  customers_created: number;
  customers_reused: number;
  revenue_minor: number;
  cost_minor: number;
  profit_minor: number;
  orders_with_cost: number;
  loss_orders: number;
  points: number;
  qar_per_point_minor: number;
  costs_declared_complete: boolean;
  skipped: { by_owner: number; already_imported: number };
  exclusions: { ad_rows: number; ad_minor: number; invalid_summary_rows: number };
  attachments: { total: number; pending: number };
  warnings: { code: string; severity: string; count: number }[];
  customer_codes: string[];
  per_order: { row_number: number; order_ref: string; customer_code: string; points: number }[];
  refunds?: number;
  refund_minor?: number;
  refunds_unallocated?: number;
  gross_revenue_minor?: number;
  net_revenue_minor?: number;
  profit_after_refunds_minor?: number;
  original_costs_minor?: number;
  recovered_minor?: number;
  adjusted_direct_costs_minor?: number;
  profit_reduction_minor?: number;
  per_refund?: { row_number: number; refund_ref: string; order_ref: string | null; amount_minor: number; allocated: boolean }[];
  replayed?: boolean;
  dry_run?: boolean;
}

export interface ImportBatch {
  batch: {
    id: string;
    status: ImportStatus;
    created_at: string;
    committed_at: string | null;
    discarded_at: string | null;
    date_format: "iso" | "dmy" | "mdy" | null;
    date_format_reason: string | null;
    qar_per_point_minor: number;
    notes: Issue[];
    source_label: string | null;
  };
  rate_now: number | null;
  totals: ImportTotals;
  flags: ImportFlag[];
  blocking: number;
  rows: ImportRow[];
  groups: ImportGroup[];
  attachments: ImportAttachment[];
  refund_candidates: RefundCandidate[];
  result: ImportReport | null;
}

export interface ImportBatchListRow {
  id: string;
  status: ImportStatus;
  created_at: string;
  committed_at: string | null;
  discarded_at: string | null;
  orders: number;
  revenue_minor: number;
  points: number;
  blocking: number;
}

export interface StagedBatch {
  batch_id: string;
  status: ImportStatus;
  reused: boolean;
}

export interface CommitConfirmation {
  phrase: string;
  attest: { date_is_completion_date: boolean; revenue_is_final_payable: boolean; orders_fully_paid: boolean; costs_complete: boolean; refunds_returned?: boolean };
  expected: { orders: number; revenue_minor: number; cost_minor: number; points: number; refunds?: number; refund_minor?: number; recovered_minor?: number };
}

/** What a historical order is, for the owner's order page: where it came from, what was attested, which files it has. */
export interface HistoricalOrderInfo {
  order_id: string;
  batch_id: string;
  source_row_number: number;
  historical_date: string;
  date_meaning: "completion";
  placement_date_known: boolean;
  imported_at: string;
  imported_by_name: string | null;
  paid_basis: "owner_attestation";
  points_awarded: number;
  attestation: { date_is_completion_date: boolean; revenue_is_final_payable: boolean; orders_fully_paid: boolean; costs_complete: boolean; attested_at: string } | null;
  item_revisions: number;
  row_id: string;
  attachments: {
    id: string;
    position: number;
    file_name: string;
    declared_ext: string | null;
    status: AttachmentStatus;
    classification: AttachmentClass;
    customer_visible: boolean;
    source_expiring: boolean;
    source_host: string | null;
    byte_size: number | null;
    mime: string | null;
    unavailable_reason: string | null;
  }[];
}

/** What an order is, for any staff member who may read orders: a platform order, or a historical import, and the date it is listed by. */
export interface OrderOrigin {
  origin: "platform" | "historical_import";
  order_date: string;
  completed_at: string | null;
  created_at: string;
}

export interface StoredAttachment {
  id: string;
  mime: string;
  byte_size: number;
  sha256: string;
}

export interface AttachmentFile {
  id: string;
  file_name: string;
  mime: string;
  byte_size: number;
  content_base64: string;
}

export interface HistoricalItem {
  kind: "component" | "build_service" | "delivery" | "other";
  description: string;
  quantity: number;
  unit_price_minor: number;
}

/** One actual payment of a settled historical order, as the owner enters it. */
export interface HistoricalPaymentInput {
  amount_minor: number;
  received_on: string;
  method: "cash" | "fawran" | "bank_transfer" | "card" | "other";
  purpose: "deposit" | "balance" | "other";
  receipt_number?: string;
}

/** What `admin.hist_payments` returns: the recorded paid amount and the actual payments recorded for it, if any. */
export interface HistoricalPaymentsView {
  order_id: string;
  order_ref: string;
  paid_minor: number;
  balance_minor: number;
  recorded: boolean;
  recorded_at: string | null;
  can_record: boolean;
  payments: { received_at: string; amount_minor: number; method: string; purpose: string; receipt_number: string | null }[];
}
