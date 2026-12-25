/**
 * TypeScript shapes for the business-platform database (supabase/migrations).
 *
 * Only what a CUSTOMER session may read is described here, plus the shapes the staff functions return. Supplier
 * costs, margins, internal payment references, staff notes and the status-change history live in the `private`
 * schema and have no type in this file on purpose: nothing in the browser bundle can name them.
 *
 * These interfaces are maintained by hand until the project generates types from a real Supabase project. A test
 * (supabase/tests/db.test.mjs, "typed interfaces match the database") compares every interface below with the
 * migrated database, so a column added in SQL and forgotten here fails the suite.
 *
 * Money is always an integer count of minor units (1 QAR = 100). Never a float. See ./money.ts.
 */

export type Uuid = string;
/** ISO 8601 text, as PostgREST returns timestamptz. */
export type Timestamp = string;
/** An integer number of minor units of QAR (dirhams). */
export type MinorUnits = number;

export type PreferredLanguage = "en" | "ar";
export type CustomerSource = "website" | "whatsapp" | "instagram" | "walk_in" | "other";
export type AccountLinkMethod = "self_signup" | "claim_code" | "admin";

/** table: public.customers */
export interface CustomerRow {
  id: Uuid;
  customer_code: string;
  /** The customer code before an official one was assigned (still found by search), or null. */
  legacy_code: string | null;
  full_name: string;
  phone: string | null;
  email: string | null;
  preferred_language: PreferredLanguage;
  delivery_address: string | null;
  source: CustomerSource;
  marketing_consent: boolean;
  /** Set when a staff-created profile was merged into the customer's own profile (it is archived, never shown in lists). A customer never sees it for their own profile. */
  merged_into: Uuid | null;
  merged_at: Timestamp | null;
  created_at: Timestamp;
  updated_at: Timestamp;
}

/**
 * The only customer columns a customer session may change (column-level UPDATE grant). Identity and linking
 * columns are not here: a customer cannot rename their own record's identity, source or code.
 */
export type CustomerProfileEdit = Partial<
  Pick<CustomerRow, "full_name" | "phone" | "email" | "preferred_language" | "delivery_address" | "marketing_consent">
>;

/** table: public.customer_accounts */
export interface CustomerAccountRow {
  user_id: Uuid;
  customer_id: Uuid;
  linked_via: AccountLinkMethod;
  linked_at: Timestamp;
}

/** table: public.quote_categories (the 18 categories of the public quote form) */
export interface QuoteCategoryRow {
  label: string;
  sort_order: number;
}

export type QuotationStatus = "submitted" | "in_review" | "quoted" | "accepted" | "declined" | "expired" | "converted";
export type QuotationSource = "website_form" | "whatsapp" | "admin";

/** table: public.quotations */
export interface QuotationRow {
  id: Uuid;
  quote_ref: string;
  customer_id: Uuid | null;
  guest_name: string | null;
  guest_phone: string | null;
  guest_email: string | null;
  category: string;
  requested_budget_minor: MinorUnits | null;
  quantity: number;
  product_preference: string;
  specific_model: string | null;
  /** The category-specific answers of the quote form, as the form produced them. */
  requested_specs: Record<string, string | string[]>;
  additional_notes: string | null;
  source: QuotationSource;
  status: QuotationStatus;
  /** Present only once staff have quoted. A customer never sees a draft price. */
  quoted_total_minor: MinorUnits | null;
  valid_until: Timestamp | null;
  created_at: Timestamp;
  updated_at: Timestamp;
}

/** table: public.quotation_lines (visible to a customer only once the quotation is quoted) */
export interface QuotationLineRow {
  id: Uuid;
  quotation_id: Uuid;
  position: number;
  description: string;
  quantity: number;
  unit_price_minor: MinorUnits;
  line_total_minor: MinorUnits;
}

/** table: public.order_statuses. The vocabulary is data, not code (OQ-0005), so a status code is plain text. */
export interface OrderStatusRow {
  code: string;
  sort_order: number;
  customer_label: string;
  customer_description: string;
  is_terminal: boolean;
  is_provisional: boolean;
}

export type PlacedVia = "website" | "whatsapp" | "admin";
export type DeliveryMethod = "delivery" | "collection";

/** table: public.orders. The amounts are the agreed price and what has been paid: nothing about cost or margin. */
export interface OrderRow {
  id: Uuid;
  order_ref: string;
  /** Whole PC / component / bundle (PLAT-0013); null on an order created before the simplified form. */
  order_type: "whole_pc" | "component" | "bundle" | "service" | null;
  /** The order reference before its official number was assigned (still found by search), or null. */
  legacy_ref: string | null;
  customer_id: Uuid;
  quotation_id: Uuid | null;
  status: string;
  currency: "QAR";
  total_minor: MinorUnits;
  deposit_required_minor: MinorUnits;
  /** Set when the order is confirmed: the deposit is then fixed and later policy changes never touch it. */
  deposit_policy_version: number | null;
  deposit_rate_bps: number | null;
  deposit_rule: string | null;
  deposit_gate_status: string | null;
  deposit_fixed_at: Timestamp | null;
  amount_paid_minor: MinorUnits;
  /**
   * `total_minor` is the GROSS order value and is never reduced by a discount or a redemption; the deposit is taken from it. The two amounts
   * below are what the order was sold for after them. A redeemed point is an order credit, not a payment: `amount_paid_minor` is cash received.
   */
  discount_minor: MinorUnits;
  loyalty_points_redeemed: MinorUnits;
  loyalty_credit_minor: MinorUnits;
  /** Generated: total - discount - loyalty credit. What the customer has to pay. */
  net_payable_minor: MinorUnits;
  /** Generated: net payable - amount paid. */
  balance_due_minor: MinorUnits;
  delivery_method: DeliveryMethod | null;
  delivery_address: string | null;
  placed_via: PlacedVia;
  /** Which order workflow the order follows: 1 is the earlier provisional path, 2 the owner-defined one (see order_workflow_stages). */
  workflow_version: number;
  /** Chosen explicitly by staff; null until chosen (every earlier order). Never inferred. */
  fulfillment_type: FulfillmentType | null;
  /**
   * When the order FIRST reached Delivered / Collected, recorded by the database (never typed in, never changed). Null for an order that is not
   * delivered, and for an older delivered order whose date could not be proven from its history. It is the only column added for financial reporting;
   * costs, profit and margin are in the owner-only private schema and never reach a customer.
   */
  completed_at: Timestamp | null;
  /**
   * `platform` for every order this system created; `historical_import` for a purchase made on WhatsApp before the website existed, brought in by the
   * owner's import. Set once. Optional because a database from before the import has neither column.
   */
  origin?: OrderOrigin;
  /**
   * The date an order is listed by: the creation date of every ordinary order and the COMPLETION date of a historical one (whose placement date is not known).
   * Never a placement date for a historical order.
   */
  order_date?: Timestamp;
  created_at: Timestamp;
  updated_at: Timestamp;
}

export type OrderOrigin = "platform" | "historical_import";
export type FulfillmentType = "custom_pc_build" | "parts_only";
export type OrderItemKind = "component" | "build_service" | "delivery" | "discount" | "other";

/** table: public.order_items */
export interface OrderItemRow {
  id: Uuid;
  order_id: Uuid;
  position: number;
  kind: OrderItemKind;
  description: string;
  quantity: number;
  unit_price_minor: MinorUnits;
  line_total_minor: MinorUnits;
}

/** table: public.order_packages (one tracking record per package of an order; a customer reads those of their own orders) */
export interface OrderPackageRow {
  id: Uuid;
  order_id: Uuid;
  position: number;
  /** PRIVATE (staff only): a customer session is not allowed to read these three columns at all (column privileges); the customer reads the shared_* copies. */
  tracking_number: string | null;
  carrier: string | null;
  share_tracking: boolean;
  /** What staff chose to share with the customer: null when the details are private or none were entered. The private values are not readable by a customer at all. */
  shared_tracking_number: string | null;
  shared_carrier: string | null;
  status: string;
  created_at: Timestamp;
  updated_at: Timestamp;
}
/** What a customer session may read of a package (the private tracking number, carrier and the sharing flag are not readable by it). */
export type CustomerPackageRow = Omit<OrderPackageRow, "tracking_number" | "carrier" | "share_tracking">;
/** table: public.order_package_events (what staff said about a package; the author is never shown to a customer) */
export interface OrderPackageEventRow {
  id: Uuid;
  package_id: Uuid;
  status: string;
  message: string | null;
  /** The place the update reports (optional). */
  location: string | null;
  /** "correction" for an entry the owner added after Live Tracking ended; the reason stays private. */
  event_kind: "update" | "correction";
  created_at: Timestamp;
}

/** table: public.order_tracking_events (updates that staff chose to publish to the customer) */
export interface OrderTrackingEventRow {
  id: Uuid;
  order_id: Uuid;
  status_code: string | null;
  title: string;
  message: string | null;
  published_at: Timestamp;
  /** Where the shipment is, as typed by staff. Null for updates that did not name a place. */
  location: string | null;
  /** When the event happened, as typed by staff. Null means "when it was published". */
  occurred_at: Timestamp | null;
  /** A correction is an addition made after Live tracking ended; it is shown to the customer as a correction. */
  event_kind: "update" | "correction";
  corrects_event_id: Uuid | null;
}

/** table: public.order_workflow_stages. What each workflow's timeline is drawn from (readable by signed-in customers). */
export interface OrderWorkflowStageRow {
  workflow_version: number;
  branch: "any" | FulfillmentType;
  position: number;
  status_code: string;
  /** The stage that owns the nested, expandable shipment updates. */
  shows_tracking: boolean;
}

export type PaymentEntryType = "payment" | "reversal" | "refund";
export type PaymentPurpose = "deposit" | "balance" | "other";
export type PaymentMethod = "cash" | "fawran" | "bank_transfer" | "card" | "other";

/**
 * table: public.payments. A row exists only after staff recorded a real receipt: submitting a quotation or an
 * order never creates one. Internal references and notes are in the private schema.
 */
export interface PaymentRow {
  id: Uuid;
  order_id: Uuid;
  entry_type: PaymentEntryType;
  purpose: PaymentPurpose;
  /** Positive for a payment, negative for a reversal or refund. */
  amount_minor: MinorUnits;
  currency: "QAR";
  method: PaymentMethod;
  receipt_number: string | null;
  received_at: Timestamp;
  reverses_payment_id: Uuid | null;
  created_at: Timestamp;
}

export type OrderRefundStatus = "pending" | "confirmed" | "cancelled" | "failed" | "corrected";

/**
 * table: public.order_refunds. A customer's row level security shows them only the refunds of THEIR orders that are recorded (`pending`) or returned (`confirmed`); never a
 * cancelled, failed or corrected one, and never the reason or the internal notes (those are in the private schema). `pending` means the refund is recorded and the money
 * has NOT been returned yet.
 */
export interface OrderRefundRow {
  id: Uuid;
  refund_ref: string;
  order_id: Uuid | null;
  customer_id: Uuid | null;
  allocation: "order" | "unallocated";
  source: "staff" | "historical_import";
  status: OrderRefundStatus;
  scope: "full" | "partial";
  amount_minor: MinorUnits;
  currency: "QAR";
  method: PaymentMethod;
  refund_date: string;
  revenue_effect: boolean;
  reference: string | null;
  created_at: Timestamp;
  confirmed_at: Timestamp | null;
  status_changed_at: Timestamp;
}

/** `redemption` spends points on an order (an order credit, not a payment); `redemption_restore` gives them back when that order is cancelled. */
export type LoyaltyEntryType = "award" | "reversal" | "adjustment" | "redemption" | "redemption_restore";

/** table: public.loyalty_ledger (append-only; the staff reason is private) */
export interface LoyaltyLedgerRow {
  id: Uuid;
  customer_id: Uuid;
  order_id: Uuid | null;
  entry_type: LoyaltyEntryType;
  /** Positive for an award or a restoration, negative for a reversal or a redemption, either sign for an adjustment. Never zero. */
  points: number;
  reverses_entry_id: Uuid | null;
  description: string;
  created_at: Timestamp;
}

/** view: public.loyalty_balances. The balance is derived from the ledger; no client can set it. */
export interface LoyaltyBalanceRow {
  customer_id: Uuid | null;
  balance_points: number | null;
  entries: number | null;
}

/**
 * Functions a signed-in customer may call (schema `public`). Every other write is made by staff through the
 * `admin` functions, which are not exposed through the API in this phase.
 */
export interface TestAccountView {
  code: string;
  created_at: Timestamp;
  /** Set when staff loaded the sample orders, receipt and points. */
  sample_loaded_at: Timestamp | null;
  profile: { full_name?: string; phone?: string; preferred_language?: PreferredLanguage; delivery_address?: string; marketing_consent?: boolean };
  orders: { ref: string; description: string; price_minor: number; method: PaymentMethod | null; created_at: Timestamp; completed_at: Timestamp | null }[];
}

export interface CustomerFunctions {
  /** Creates the caller's own customer record and links it. Returns the new customer id. */
  create_my_customer_profile: {
    args: { p_full_name: string; p_phone?: string | null; p_email?: string | null; p_preferred_language?: PreferredLanguage };
    returns: Uuid;
  };
  /**
   * Links the caller to an existing customer record using a one-time code that staff issued. Returns the customer
   * id, or null for any failure (wrong, used or expired code, or too many attempts). The failure is deliberately
   * not described.
   */
  claim_customer_profile: { args: { p_code: string }; returns: Uuid | null };
  /** The caller's own test account (PLAT-0031) with its test service orders, or null for every real account. */
  my_test_account: { args: Record<string, never>; returns: TestAccountView | null };
  /** A test login saving its own "My profile" fields (PLAT-0032). */
  save_my_test_profile: { args: { p_profile: Record<string, unknown> }; returns: boolean };
  /** Shared attachments (receipts, invoices, warranty documents) of the caller's own orders: metadata only, checked on every call. */
  my_attachments: { args: { p_order_id?: Uuid | null }; returns: { id: Uuid; order_id: Uuid; file_name: string; category: string; size_bytes: number; uploaded_at: Timestamp }[] };
  /** One shared attachment of the caller's own order, or null. */
  my_attachment_download: { args: { p_receipt_id: Uuid }; returns: { id: Uuid; order_id: Uuid; file_name: string; size_bytes: number; content_base64: string } | null };
  /** The sign-in security state of the caller's own session (PLAT-0021). The typed shape is AuthStatus in src/lib/accounts/server/second-step.ts. */
  my_auth_status: {
    args: Record<string, never>;
    returns: Record<string, unknown>;
  };
  /** Checks the six-digit e-mail code of the caller's own sign-in. A wrong answer says only invalid, expired or locked. */
  verify_login_code: { args: { p_code: string }; returns: { ok: boolean; reason?: "invalid" | "expired" | "locked"; expires_at?: Timestamp; already?: boolean } };
  /** Records the authorization of a session whose authenticator the auth service verified; the deadline is calculated by the database. */
  complete_totp_login: { args: { p_challenge: string; p_remember?: boolean }; returns: { method: "email_otp" | "totp"; expires_at: Timestamp } };
  /** Ends the authorization of every other sign-in of the caller's account. Returns how many. */
  revoke_my_other_sessions: { args: Record<string, never>; returns: number };
}

/** Staff-only shapes (schema `admin`). Described for the later admin phase; no customer code may import these. */
export interface AdminOrderFinancials {
  order_id: Uuid;
  revenue_minor: MinorUnits;
  cost_qar_minor: MinorUnits;
  cost_usd_minor: MinorUnits;
  items_without_cost: number;
  /** Null unless every cost is in QAR: no exchange rate is assumed (OQ-0012). */
  margin_qar_minor: MinorUnits | null;
}

export type PolicyConfirmation = "unconfirmed_default" | "confirmed_by_owner";

export interface AdminPolicyRow {
  key: string;
  value: Record<string, unknown>;
  description: string;
  confirmation: PolicyConfirmation;
  open_question: string | null;
  version: number;
}

/** The `public` tables and views, keyed by name. */
export interface PublicTables {
  customers: CustomerRow;
  customer_accounts: CustomerAccountRow;
  quote_categories: QuoteCategoryRow;
  quotations: QuotationRow;
  quotation_lines: QuotationLineRow;
  order_statuses: OrderStatusRow;
  order_workflow_stages: OrderWorkflowStageRow;
  orders: OrderRow;
  order_items: OrderItemRow;
  order_tracking_events: OrderTrackingEventRow;
  order_packages: OrderPackageRow;
  order_package_events: OrderPackageEventRow;
  payments: PaymentRow;
  order_refunds: OrderRefundRow;
  loyalty_ledger: LoyaltyLedgerRow;
  loyalty_balances: LoyaltyBalanceRow;
}
