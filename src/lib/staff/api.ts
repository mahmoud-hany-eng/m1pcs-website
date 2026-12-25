/** Typed wrappers over the gateway's fixed call list, bound to one verified person. Server only. */
import type { CustomerCodeNotice } from "@/components/admin/code-notice";
import "server-only";
import { StaffOperationError, staffCall, staffCallMeta, type VerifiedStaff } from "./gateway";
import type {
  AuditRow, OrderCashbackView, OrderPackagesView, OrderPaidNowView, PayLaterRow, ClaimCodeRow, CompletedOrdersPage, CustomerDetail, CustomerListRow, CustomerOrdersPage, CustomersPage, CustomersSort, DashboardSummary, DepositPreview, FinancialReport,
  LoyaltyOverview, NewOrderCost, OrderCompletion, OrderCostsView, OrderDetail, OrderListRow, OrderPricingContext, OrdersOverview, OrdersPage, OrdersSort, OverviewSummary, PaymentListRow,
  PolicyRow, PolicyVersionRow, ReceiptFile, StaffHeaderProfile, LinkedAccount, CustomerMergeOverview,
} from "./types";
import type { EntryInfo, ExpenseInput, ExpensesView, RecurringInput, RecurringView } from "./expenses";
import type {
  AttachmentFile, CommitConfirmation, HistoricalItem, HistoricalOrderInfo, HistoricalPaymentInput, HistoricalPaymentsView, ImportBatch, ImportBatchListRow, ImportReport, OrderOrigin, StagedBatch, StoredAttachment,
} from "./historical/types";
import type { StagePayload, DbRow } from "./historical/payload";
import type { CleanupPreview, CleanupResult, CleanupStatus } from "./synthetic-cleanup";
import type { UnlinkedAccount, UnlinkedPlan } from "./types";
import type { CustomerRefunds, OrderRefunds, RefundDetail, RefundFigures, RefundOverview, RefundPreview, RefundRecoveryResult, RefundResult, RefundsPage, RefundSummary } from "./refund-types";

export interface NewOrderItem {
  kind: "component" | "build_service" | "delivery" | "discount" | "other";
  description: string;
  quantity: number;
  unit_price_minor: number;
}

/** The discount the owner entered, in the shape the database takes (the reason is kept with the record of who authorized it). */
export type DiscountParam = { mode: "fixed"; amount_minor: number; reason: string } | { mode: "percent"; percent_bps: number; reason: string };

/** One of the customer's recent orders with the same items as the one being created: evidence for a warning, never a block. */
export interface SimilarOrder {
  order_id: string;
  order_ref: string;
  status: string;
  total_minor: number;
  created_at: string;
}
/** A keyed write's answer: the record's id, and whether this was a REPEAT of an earlier request (so nothing new was saved). */
export interface KeyedResult {
  id: string;
  replayed: boolean;
}

export interface TestAccount {
  user_id: string;
  code: string;
  email: string;
  verified: boolean;
  created_at: string;
  last_sign_in_at: string | null;
  sample_loaded_at: string | null;
  orders: { ref: string; description: string; price_minor: number; completed_at: string | null }[];
}

export function staffApi(staff: VerifiedStaff) {
  const call = <T>(name: Parameters<typeof staffCall>[1], params: readonly unknown[] = []) => staffCall<T>(staff, name, params);
  return {
    isStaffMember: () => call<boolean>("is_staff_member"),
    /** null when the caller is not active staff; otherwise the display name the staff table holds for them (null when none is set yet). */
    myStaffProfile: () => call<StaffHeaderProfile | null>("my_staff_profile"),
    permissions: () => call<string[]>("my_permissions"),
    dashboard: () => call<DashboardSummary>("dashboard_summary"),
    previewDeposit: (totalMinor: number, discountMinor = 0) =>
      discountMinor > 0 ? call<DepositPreview>("preview_deposit_after_discount", [totalMinor, discountMinor]) : call<DepositPreview>("preview_deposit", [totalMinor]),

    searchCustomers: (query: string, limit = 25) => call<CustomerListRow[]>("search_customers", [query, limit]),
    // The Customers page: one page of customers, searched, sorted and counted by the database (historical customers first by default).
    listCustomersPage: (o: { search: string | null; sort: CustomersSort; page: number; pageSize: number }) => call<CustomersPage>("list_customers_page", [o.search, o.sort, o.page, o.pageSize]),
    getCustomer: (id: string) => call<CustomerDetail>("get_customer", [id]),
    createCustomer: (c: { fullName: string; phone: string | null; email: string | null; source: string; language: string; address: string | null }) =>
      call<string>("create_customer", [c.fullName, c.phone, c.email, c.source, c.language, c.address]),
    issueClaimCode: (customerId: string, hours: number) => call<string>("issue_claim_code", [customerId, hours]),
    revokeClaimCode: (codeId: string, reason: string) => call<string>("revoke_claim_code", [codeId, reason]),
    claimCodes: (customerId: string) => call<ClaimCodeRow[]>("list_claim_codes", [customerId]),

    listOrders: (opts: { status?: string | null; search?: string | null; limit?: number; offset?: number } = {}) =>
      call<OrderListRow[]>("list_orders", [opts.status ?? null, opts.search ?? null, opts.limit ?? 50, opts.offset ?? 0]),
    // One page of the Orders list, filtered, sorted and counted by the database. Dates are Qatar calendar days (YYYY-MM-DD), inclusive.
    listOrdersPage: (o: { search: string | null; status: string | null; year: number | null; month: number | null; from: string | null; to: string | null; sort: OrdersSort; page: number; pageSize: number }) =>
      call<OrdersPage>("list_orders_page", [o.search, o.status, o.year, o.month, o.from, o.to, o.sort, o.page, o.pageSize]),
    getOrder: (id: string) => call<OrderDetail>("get_order", [id]),
    // The simplified Orders page: the same filters and paging, plus the order price, and cost, profit and receipts only where the database allows them.
    listOrdersOverview: (o: { search: string | null; status: string | null; year: number | null; month: number | null; from: string | null; to: string | null; sort: OrdersSort; page: number; pageSize: number }) =>
      call<OrdersOverview>("list_orders_overview", [o.search, o.status, o.year, o.month, o.from, o.to, o.sort, o.page, o.pageSize]),
    // PDF receipts on an order. The receipt id is chosen once by the form: sending the same upload again stores it once. The file is a bound bytea parameter.
    addOrderReceipt: async (orderId: string, receiptId: string, fileName: string, content: Buffer): Promise<KeyedResult> => {
      const { value, replayed } = await staffCallMeta<string>(staff, "add_order_receipt", [orderId, receiptId, fileName, content]);
      return { id: value, replayed };
    },
    removeOrderReceipt: async (receiptId: string, reason: string): Promise<KeyedResult> => {
      const { value, replayed } = await staffCallMeta<string>(staff, "remove_order_receipt", [receiptId, reason]);
      return { id: value, replayed };
    },
    getOrderReceipt: (receiptId: string) => call<ReceiptFile>("get_order_receipt", [receiptId]),

    // Historical orders import. Owner only: the database requires import.manage (and the second factor) on every one of these calls.
    // The website only reads the file; the database re-validates every row, decides every duplicate and commits all of it or none of it.
    histStageBatch: (payload: StagePayload) => call<StagedBatch>("hist_stage_batch", [JSON.stringify(payload)]),
    histGetBatch: (batchId: string) => call<ImportBatch>("hist_get_batch", [batchId]),
    histListBatches: () => call<ImportBatchListRow[]>("hist_list_batches"),
    histUpdateRow: (batchId: string, rowId: string, row: DbRow) => call<{ row_id: string; batch_id: string }>("hist_update_row", [batchId, rowId, JSON.stringify(row)]),
    histSetRowDecision: (batchId: string, rowId: string, decision: "import" | "skip", reason: string | null) =>
      call<string>("hist_set_row_decision", [batchId, rowId, decision, reason]),
    histMergeGroups: (batchId: string, fromGroup: string, intoGroup: string) => call<string>("hist_merge_groups", [batchId, fromGroup, intoGroup]),
    histUnmergeGroup: (batchId: string, group: string) => call<string>("hist_unmerge_group", [batchId, group]),
    histSetGroupCustomer: (batchId: string, group: string, choice: "new" | "existing", customerId: string | null) =>
      call<string>("hist_set_group_customer", [batchId, group, choice, customerId]),
    histResolveFlag: (batchId: string, flagKey: string, resolution: "keep_separate" | "import_anyway" | "verify_unallocated_recovery", note: string | null) =>
      call<string>("hist_resolve_flag", [batchId, flagKey, resolution, note]),
    histDiscardBatch: (batchId: string, reason: string) => call<string>("hist_discard_batch", [batchId, reason]),
    histCommitBatch: (batchId: string, confirmation: CommitConfirmation, dryRun: boolean) =>
      call<ImportReport>("hist_commit_batch", [batchId, JSON.stringify(confirmation), dryRun]),
    // Files: bound bytea parameters, never text in a statement. The database checks the bytes, not the name.
    histStoreAttachment: (attachmentId: string, content: Buffer, classification: string | null) =>
      call<StoredAttachment>("hist_store_attachment", [attachmentId, content, classification]),
    histAddAttachment: (rowId: string, fileName: string, content: Buffer, classification: string) =>
      call<StoredAttachment>("hist_add_attachment", [rowId, fileName, content, classification]),
    histSetAttachmentClass: (attachmentId: string, classification: string, customerVisible: boolean) =>
      call<string>("hist_set_attachment_class", [attachmentId, classification, customerVisible]),
    histMarkAttachmentUnavailable: (attachmentId: string, reason: string) => call<string>("hist_mark_attachment_unavailable", [attachmentId, reason]),
    histGetAttachment: (attachmentId: string) => call<AttachmentFile>("hist_get_attachment", [attachmentId]),
    // An imported order: where it came from (null for any other order), its files, and the later enrichment of its item lines.
    histOrderInfo: (orderId: string) => call<HistoricalOrderInfo | null>("hist_order_info", [orderId]),
    histSetOrderItems: (orderId: string, items: readonly HistoricalItem[], reason: string) =>
      call<{ order_id: string; lines: number }>("hist_set_order_items", [orderId, JSON.stringify(items), reason]),
    // The actual payments of a settled historical order: what is recorded (read) and recording them (owner only; history, never a new amount).
    histPayments: (orderId: string) => call<HistoricalPaymentsView | null>("hist_payments", [orderId]),
    recordHistoricalPayments: (orderId: string, payments: readonly HistoricalPaymentInput[], reason: string) =>
      call<{ order_id: string; payments: number; total_minor: number; replayed: boolean }>("record_historical_payments", [orderId, JSON.stringify(payments), reason]),
    // Business expenses (owner only). The caller supplies the new row's id, so the same form sent twice is saved once.
    listExpenses: (year: number | null, month: number | null) => call<ExpensesView>("list_expenses", [year, month]),
    addExpense: (id: string, input: ExpenseInput) => call<{ id: string; replayed: boolean }>("add_expense", [id, input.type, input.description, input.amountMinor, input.date]),
    updateExpense: (id: string, input: ExpenseInput) => call<{ id: string; changed: boolean }>("update_expense", [id, input.type, input.description, input.amountMinor, input.date]),
    deleteExpense: (id: string) => call<{ id: string; removed: boolean }>("delete_expense", [id]),
    // PLAT-0028: recurring expenses. Saving a schedule creates no expense; the daily job posts the entries.
    listRecurringExpenses: () => call<RecurringView>("list_recurring_expenses", []),
    expenseEntryInfo: (year: number | null, month: number | null) => call<EntryInfo>("expense_entry_info", [year, month]),
    addRecurringExpense: (id: string, input: RecurringInput) =>
      call<{ id: string; replayed: boolean; next_due: string }>("add_recurring_expense", [id, input.description, input.vendor, input.amountMinor, input.frequency, input.firstDate, input.mode]),
    stopRecurringExpense: (id: string) => call<{ id: string; stopped: boolean }>("stop_recurring_expense", [id]),
    expenseTotal: async (year: number | null): Promise<number> => (await call<{ total_minor: number }>("expense_total", [year])).total_minor,
    // What an order is and the date it is listed by: for any staff member who may read orders.
    orderOrigin: (orderId: string) => call<OrderOrigin>("order_origin", [orderId]),
    // SYNTHETIC DEV ONLY: preview (read only) and permanent deletion of synthetic test records. The database refuses everything unless the owner holds synthetic.cleanup
    // with the second factor and its own marker is enabled; the deletes need the preview's fingerprint and the typed confirmation, and run in one transaction.
    syntheticStatus: () => call<CleanupStatus>("synthetic_status"),
    syntheticCustomerPreview: (customerId: string) => call<CleanupPreview>("synthetic_customer_preview", [customerId]),
    syntheticBatchPreview: (batchId: string) => call<CleanupPreview>("synthetic_batch_preview", [batchId]),
    syntheticCustomerDelete: (customerId: string, fingerprint: string, confirmation: string, acknowledgeNonSynthetic: boolean) =>
      call<CleanupResult>("synthetic_customer_delete", [customerId, fingerprint, confirmation, acknowledgeNonSynthetic]),
    syntheticBatchDelete: (batchId: string, fingerprint: string, confirmation: string, acknowledgeNonSynthetic: boolean) =>
      call<CleanupResult>("synthetic_batch_delete", [batchId, fingerprint, confirmation, acknowledgeNonSynthetic]),
    // The Customers and Orders pages: one combined plan for the ticked customers and orders (PLAT-0010).
    syntheticSelectionPreview: (customerIds: readonly string[], orderIds: readonly string[]) => call<CleanupPreview>("synthetic_selection_preview", [customerIds, orderIds]),
    syntheticSelectionDelete: (customerIds: readonly string[], orderIds: readonly string[], fingerprint: string, confirmation: string, acknowledgeNonSynthetic: boolean) =>
      call<CleanupResult>("synthetic_selection_delete", [customerIds, orderIds, fingerprint, confirmation, acknowledgeNonSynthetic]),
    // Official references (PLAT-0012), owner only.
    assignOrderReference: (orderId: string, officialRef: string) => call<{ order_id: string; order_ref: string; previous_ref: string }>("assign_order_reference", [orderId, officialRef]),
    proposedReferenceMapping: () => call<unknown>("proposed_reference_mapping", []),
    customerCodeNotice: (code: string) => call<CustomerCodeNotice | null>("customer_code_notice", [code]),
    // Targeted administrative deletion (records.delete): the same preview and result shapes as the selection above.
    recordsPreview: (customerIds: readonly string[], orderIds: readonly string[]) => call<CleanupPreview>("records_delete_preview", [customerIds, orderIds]),
    recordsPreviewChoice: (customerIds: readonly string[], orderIds: readonly string[], accountMode: string) => call<CleanupPreview>("records_delete_preview_choice", [customerIds, orderIds, accountMode]),
    recordsDeleteChoice: (customerIds: readonly string[], orderIds: readonly string[], fingerprint: string, confirmation: string, accountMode: string) =>
      call<CleanupResult>("records_delete_choice", [customerIds, orderIds, fingerprint, confirmation, accountMode]),
    recordsExist: (customerIds: readonly string[], orderIds: readonly string[]) =>
      call<{ customers_asked: number; customers_remaining: number; orders_asked: number; orders_remaining: number }>("records_exist", [customerIds, orderIds]),
    listUnlinkedAccounts: (search: string | null) => call<{ accounts: UnlinkedAccount[]; search_exact: boolean }>("list_unlinked_accounts", [search, 50]),
    unlinkedAccountPreview: (userId: string) => call<UnlinkedPlan>("unlinked_account_preview", [userId]),
    unlinkedAccountDelete: (userId: string, fingerprint: string, confirmation: string) => call<{ ok: boolean; auth_removal_confirmed: boolean }>("unlinked_account_delete", [userId, fingerprint, confirmation]),
    recordsDelete: (customerIds: readonly string[], orderIds: readonly string[], fingerprint: string, confirmation: string) =>
      call<CleanupResult>("records_delete", [customerIds, orderIds, fingerprint, confirmation]),
    // The idempotency key is chosen once per intended action and reused by every retry of it: a repeat returns the same order.
    createOrder: async (customerId: string, items: readonly NewOrderItem[], deliveryMethod: string | null, deliveryAddress: string | null, idempotencyKey: string): Promise<KeyedResult> => {
      const { value, replayed } = await staffCallMeta<string>(staff, "create_order", [customerId, JSON.stringify(items), deliveryMethod, deliveryAddress, idempotencyKey]);
      return { id: value, replayed };
    },
    // The order with its Pricing & Rewards: a discount (owner only) and points to redeem (owner only), created together or not at all. The
    // net payable amount and the deposit are the figures the screen SHOWED: the database refuses the order if it works out something else.
    createOrderPriced: async (
      customerId: string, items: readonly NewOrderItem[], deliveryMethod: string | null, deliveryAddress: string | null, idempotencyKey: string,
      discount: DiscountParam | null, redeemPoints: number, expectedNetMinor: number, expectedDepositMinor: number,
    ): Promise<KeyedResult> => {
      const { value, replayed } = await staffCallMeta<string>(staff, "create_order_priced", [
        customerId, JSON.stringify(items), deliveryMethod, deliveryAddress, idempotencyKey,
        discount ? JSON.stringify(discount) : null, redeemPoints, expectedNetMinor, expectedDepositMinor,
      ]);
      return { id: value, replayed };
    },
    // The same order, with optional private costs ($10) saved in the same transaction. Costs need finance.manage (owner only): without it the
    // database refuses the whole order rather than quietly dropping them.
    createOrderCosted: async (
      customerId: string, items: readonly NewOrderItem[], deliveryMethod: string | null, deliveryAddress: string | null, idempotencyKey: string,
      discount: DiscountParam | null, redeemPoints: number, expectedNetMinor: number, expectedDepositMinor: number, costs: readonly NewOrderCost[],
    ): Promise<KeyedResult> => {
      const { value, replayed } = await staffCallMeta<string>(staff, "create_order_costed", [
        customerId, JSON.stringify(items), deliveryMethod, deliveryAddress, idempotencyKey,
        discount ? JSON.stringify(discount) : null, redeemPoints, expectedNetMinor, expectedDepositMinor, costs.length ? JSON.stringify(costs) : null,
      ]);
      return { id: value, replayed };
    },
    orderPricingContext: (customerId: string) => call<OrderPricingContext>("order_pricing_context", [customerId]),

    // Private order costs. Owner only (the database checks finance.read / finance.manage on every call).
    orderCosts: (orderId: string) => call<OrderCostsView>("order_costs", [orderId]),
    // The entry id is chosen once by the form and reused by every retry: a repeat saves nothing and returns the entry already saved.
    addOrderCost: async (orderId: string, entryId: string, c: NewOrderCost): Promise<KeyedResult> => {
      const { value, replayed } = await staffCallMeta<string>(staff, "add_order_cost", [orderId, entryId, c.category, c.description, c.amount_minor, c.cost_kind, c.supplier_ref, c.incurred_on, c.notes]);
      return { id: value, replayed };
    },
    editOrderCost: async (costId: string, expectedVersion: number, c: NewOrderCost, reason: string): Promise<{ version: number; replayed: boolean }> => {
      const { value, replayed } = await staffCallMeta<number>(staff, "edit_order_cost", [costId, expectedVersion, c.category, c.description, c.amount_minor, c.cost_kind, c.supplier_ref, c.incurred_on, c.notes, reason]);
      return { version: value, replayed };
    },
    voidOrderCost: async (costId: string, expectedVersion: number, reason: string): Promise<{ version: number; replayed: boolean }> => {
      const { value, replayed } = await staffCallMeta<number>(staff, "void_order_cost", [costId, expectedVersion, reason]);
      return { version: value, replayed };
    },
    setCostsComplete: (orderId: string, complete: boolean, reason: string | null) => call<boolean>("set_order_costs_complete", [orderId, complete, reason]),

    // Completion dates (recorded by the database when an order is delivered) and reports grouped by them, in Asia/Qatar months.
    orderCompletion: (orderId: string) => call<OrderCompletion>("order_completion", [orderId]),
    verifyHistoricalCompletion: (orderId: string, completedAt: string, reason: string) => call<string>("verify_historical_completion", [orderId, completedAt, reason]),
    financialReport: (year: number | null, month: number | null) => call<FinancialReport>("financial_report", [year, month]),
    completedOrders: (year: number | null, month: number | null, limit = 50, offset = 0) => call<CompletedOrdersPage>("list_completed_orders", [year, month, limit, offset]),
    overview: (year: number | null) => call<OverviewSummary>("overview_summary", [year]),
    customerOrders: (customerId: string, limit = 25, offset = 0) => call<CustomerOrdersPage>("customer_orders", [customerId, limit, offset]),
    // Read-only evidence for the duplicate-order warning. The order this key already created is never listed.
    similarOrders: (customerId: string, items: readonly NewOrderItem[], idempotencyKey: string) =>
      call<SimilarOrder[]>("similar_orders", [customerId, JSON.stringify(items), idempotencyKey]),
    transitionOrder: (orderId: string, toStatus: string, reason: string | null) => call<string>("transition_order", [orderId, toStatus, reason]),
    // Leaving Live Tracking while a package has not arrived: the owner's explicit, reasoned, audited override.
    transitionOrderOverride: (orderId: string, toStatus: string, reason: string | null, overrideReason: string) => call<string>("transition_order_override", [orderId, toStatus, reason, overrideReason]),
    // DEV test-record deletion: is this order one the owner may designate, and is it designated (never true outside the DEV test database)
    orderTestMark: (orderId: string) => call<{ available: boolean; marked: boolean }>("order_test_mark", [orderId]),
    setTestOrder: (orderId: string, isTest: boolean) => call<{ order_id: string; marked: boolean }>("set_test_order", [orderId, isTest]),
    publishTracking: (orderId: string, title: string, message: string | null, statusCode: string | null) =>
      call<string>("publish_tracking_event", [orderId, title, message, statusCode]),
    // Shipment progress: where it is and when it happened. Accepted only while the order is in Live tracking (the database decides).
    publishTrackingUpdate: (orderId: string, title: string, message: string | null, location: string | null, occurredAt: string | null) =>
      call<string>("publish_tracking_update", [orderId, title, message, location, occurredAt]),
    // After Live tracking has ended: an owner-only, reasoned, visibly marked addition. The original updates stay.
    publishTrackingCorrection: (
      orderId: string, title: string, message: string | null, location: string | null, occurredAt: string | null, reason: string, correctsEventId: string | null,
    ) => call<string>("publish_tracking_correction", [orderId, title, message, location, occurredAt, reason, correctsEventId]),
    retractTracking: (eventId: string, reason: string) => call<string>("retract_tracking_event", [eventId, reason]),
    // An explicit choice, never inferred: "custom_pc_build" or "parts_only".
    setFulfillmentType: (orderId: string, fulfillmentType: string, reason: string | null) =>
      call<string>("set_order_fulfillment_type", [orderId, fulfillmentType, reason]),
    // Puts ONE existing order onto the current workflow (owner only). Returns the status it was placed at.
    adoptWorkflow: (orderId: string, reason: string, targetStatus: string | null, fulfillmentType: string | null) =>
      call<string>("adopt_new_workflow", [orderId, reason, targetStatus, fulfillmentType]),

    // The business accepts cash and Fawran. The database also knows older methods for historical records; the website
    // records only the two that are in use, so a crafted request cannot record another.
    // A repeat with the same idempotency key records nothing and returns the payment that was already recorded, as long as that
    // payment still stands. `expectedPaidMinor` is the amount already paid that the person was looking at: the database refuses
    // the payment if the order's real balance is different (someone else paid, or a payment was reversed, in the meantime).
    recordPayment: async (
      orderId: string, purpose: string, amountMinor: number, method: string, reference: string | null, notes: string | null,
      idempotencyKey: string, expectedPaidMinor: number,
    ): Promise<KeyedResult> => {
      if (method !== "cash" && method !== "fawran" && method !== "card") throw new StaffOperationError("Payments are recorded as cash, card or Fawran.");
      const { value, replayed } = await staffCallMeta<string>(staff, "record_payment", [orderId, purpose, amountMinor, method, reference, notes, idempotencyKey, expectedPaidMinor]);
      return { id: value, replayed };
    },
    // ---- services and test accounts (PLAT-0031)
    createServiceOrder: async (customerId: string, description: string, priceMinor: number, idempotencyKey: string, complete: boolean, method: string | null, reference: string | null): Promise<KeyedResult> => {
      const { value, replayed } = await staffCallMeta<string>(staff, "create_service_order", [customerId, description, priceMinor, idempotencyKey, complete, method, reference]);
      return { id: value, replayed };
    },
    completeServiceOrder: async (orderId: string, method: string | null, owedMinor: number, confirm: boolean, reference: string | null): Promise<KeyedResult> => {
      const { value, replayed } = await staffCallMeta<string>(staff, "complete_service_order", [orderId, method, owedMinor, confirm, reference]);
      return { id: value, replayed };
    },
    serviceOrdersAmong: (orderIds: readonly string[]) => call<string[]>("service_orders_among", [orderIds]),
    testAccountPrecheck: (email: string) => call<boolean>("test_account_precheck", [email]),
    testAccountRegister: (userId: string, email: string, verify: boolean) => call<string>("test_account_register", [userId, email, verify]),
    testAccountList: () => call<TestAccount[]>("test_account_list", []),
    testAccountLoadSample: (userId: string) => call<string>("test_account_load_sample", [userId]),
    testAccountDelete: (userId: string) => call<string>("test_account_delete", [userId]),
    testServiceOrderCreate: (userId: string, description: string, priceMinor: number, requestKey: string, complete: boolean, method: string | null) =>
      call<string>("test_service_order_create", [userId, description, priceMinor, requestKey, complete, method]),
    // ---- the simplified workflow (PLAT-0013) ----
    createSimpleOrder: async (customerId: string, orderType: string, description: string, packages: number, totalMinor: number, idempotencyKey: string, expectedDepositMinor: number): Promise<KeyedResult> => {
      const { value, replayed } = await staffCallMeta<string>(staff, "create_simple_order", [customerId, orderType, description, packages, totalMinor, idempotencyKey, expectedDepositMinor]);
      return { id: value, replayed };
    },
    // The same simplified order with its pricing (PLAT-0014): the discount (owner only, with a reason), the points, and the figures the screen showed.
    // PLAT-0019: the next free official order number (consumes nothing) and a check of a typed one; the order itself with a chosen number.
    nextOrderRefPreview: () => call<{ order_ref: string; year: number }>("next_order_ref_preview", []),
    checkOrderRef: (ref: string) => call<{ ok: boolean; order_ref: string; problem: string | null }>("check_order_ref", [ref]),
    createSimpleOrderPricedNumbered: async (
      customerId: string, orderType: string, description: string, packages: number, grossMinor: number, idempotencyKey: string,
      discount: DiscountParam | null, redeemPoints: number, expectedNetMinor: number, expectedDepositMinor: number, orderRef: string,
    ): Promise<KeyedResult> => {
      const { value, replayed } = await staffCallMeta<string>(staff, "create_simple_order_priced_numbered", [
        customerId, orderType, description, packages, grossMinor, idempotencyKey, discount ? JSON.stringify(discount) : null, redeemPoints, expectedNetMinor, expectedDepositMinor, orderRef,
      ]);
      return { id: value, replayed };
    },
    createSimpleOrderPriced: async (
      customerId: string, orderType: string, description: string, packages: number, grossMinor: number, idempotencyKey: string,
      discount: DiscountParam | null, redeemPoints: number, expectedNetMinor: number, expectedDepositMinor: number,
    ): Promise<KeyedResult> => {
      const { value, replayed } = await staffCallMeta<string>(staff, "create_simple_order_priced", [
        customerId, orderType, description, packages, grossMinor, idempotencyKey, discount ? JSON.stringify(discount) : null, redeemPoints, expectedNetMinor, expectedDepositMinor,
      ]);
      return { id: value, replayed };
    },
    addOrderPackage: (orderId: string) => call<{ package_id: string; position: number }>("add_order_package", [orderId]),
    updateOrderPackage: (packageId: string, trackingNumber: string | null, carrier: string | null, status: string, message: string | null, location: string | null = null, share: boolean | null = null) =>
      share === null
        ? call<{ package_id: string; changed: boolean }>("update_order_package_located", [packageId, trackingNumber, carrier, status, message, location])
        : call<{ package_id: string; changed: boolean; shared: boolean }>("update_order_package_shared", [packageId, trackingNumber, carrier, status, message, location, share]),
    // Website accounts linked to a customer, and the owner's removal of one link (owner + second factor; the database decides)
    customerMergeOverview: (customerId: string) => call<CustomerMergeOverview>("customer_merge_overview", [customerId]),
    mergeCustomerProfiles: (primaryId: string, sourceId: string) => call<{ merge_id: string }>("merge_customer_profiles", [primaryId, sourceId]),
    reverseCustomerMerge: (mergeId: string) => call<{ merge_id: string; orders_restored: number; points_returned: number }>("reverse_customer_merge", [mergeId]),
    addOrderReceiptKind: async (orderId: string, receiptId: string, fileName: string, content: Buffer, category: string | null, visible: boolean | null): Promise<KeyedResult> => {
      const { value, replayed } = await staffCallMeta<string>(staff, "add_order_receipt_kind", [orderId, receiptId, fileName, content, category, visible]);
      return { id: value, replayed };
    },
    setReceiptVisibility: (receiptId: string, visible: boolean) => call<{ receipt_id: string; visible: boolean }>("set_receipt_visibility", [receiptId, visible]),
    customerAccounts: (customerId: string) => call<LinkedAccount[]>("list_customer_accounts", [customerId]),
    unlinkCustomerAccount: (customerId: string, userId: string) => call<{ customer_id: string; user_id: string; codes_revoked: number }>("unlink_customer_account", [customerId, userId]),
    // After Live Tracking an entry in a package's shipment history is a correction: owner only, with a reason, audited.
    correctPackageUpdate: (packageId: string, trackingNumber: string | null, carrier: string | null, status: string, message: string | null, location: string | null, reason: string) =>
      call<{ package_id: string; event_id: string }>("correct_package_update", [packageId, trackingNumber, carrier, status, message, location, reason]),
    orderPackages: (orderId: string) => call<OrderPackagesView>("order_packages", [orderId]),
    addOrderCostSimple: async (orderId: string, entryId: string, vendor: string, description: string, amountMinor: number): Promise<KeyedResult> => {
      const { value, replayed } = await staffCallMeta<string>(staff, "add_order_cost_simple", [orderId, entryId, vendor, description, amountMinor]);
      return { id: value, replayed };
    },
    // Cashback received (PLAT-0014): a separate credit. The entry id is chosen once by the form, so a repeat saves nothing.
    orderCashback: (orderId: string) => call<OrderCashbackView>("order_cashback", [orderId]),
    addOrderCashback: async (orderId: string, entryId: string, vendor: string, description: string, amountMinor: number): Promise<KeyedResult> => {
      const { value, replayed } = await staffCallMeta<string>(staff, "add_order_cashback", [orderId, entryId, vendor, description, amountMinor]);
      return { id: value, replayed };
    },
    voidOrderCashback: (cashbackId: string, expectedVersion: number, reason: string) => call<number>("void_order_cashback", [cashbackId, expectedVersion, reason]),
    // PLAT-0025: the package label (admin only), package deletion, and the private "Amount paid now" tracker (finance access only, checked again in the database).
    orderPackageLabels: (orderId: string) => call<Record<string, string>>("order_package_labels", [orderId]),
    setPackageContents: (packageId: string, contents: string) => call<{ package_id: string; contents: string | null; changed: boolean }>("set_package_contents", [packageId, contents]),
    deleteOrderPackage: (packageId: string) => call<{ deleted_package_id: string; remaining: number; selected_package_id: string | null }>("delete_order_package", [packageId]),
    orderPaidNow: (orderId: string) => call<OrderPaidNowView>("order_paid_now", [orderId]),
    addOrderPaidNow: (orderId: string, entryId: string, description: string, amountMinor: number) => call<string>("add_order_paid_now", [orderId, entryId, description, amountMinor]),
    voidOrderPaidNow: (entryId: string, expectedVersion: number, reason: string) => call<number>("void_order_paid_now", [entryId, expectedVersion, reason]),
    orderCostVendors: (orderId: string) => call<Record<string, string>>("order_cost_vendors", [orderId]),
    recordPayLater: (orderId: string, method: string, amountMinor: number) => call<string>("record_paylater", [orderId, method, amountMinor]),
    orderPayLater: (orderId: string) => call<PayLaterRow[]>("order_paylater", [orderId]),
    reversePayment: (paymentId: string, reason: string) => call<string>("reverse_payment", [paymentId, reason]),
    listPayments: (limit = 100, offset = 0) => call<PaymentListRow[]>("list_payments", [limit, offset]),

    loyalty: (customerId: string | null = null, limit = 100) => call<LoyaltyOverview>("list_loyalty", [customerId, limit]),

    policies: () => call<PolicyRow[]>("list_policies"),
    policyVersions: (key: string) => call<PolicyVersionRow[]>("list_policy_versions", [key]),
    setPolicy: (key: string, value: unknown, confirmation: "unconfirmed_default" | "confirmed_by_owner", reason: string) =>
      call<number>("set_policy", [key, JSON.stringify(value), confirmation, reason]),

    audit: (limit = 100) => call<AuditRow[]>("list_audit", [limit]),

    // ---- refunds (PLAT-0011). A refund is a record, never a money transfer; the database works out every figure and checks every rule. ----
    refundPreview: (orderId: string, scope: "full" | "partial", items: readonly { item_id: string; quantity: number }[], amountMinor: number | null) =>
      call<RefundPreview>("refund_preview", [orderId, scope, items.length ? JSON.stringify(items) : null, amountMinor]),
    orderRefunds: (orderId: string) => call<OrderRefunds>("get_order_refunds", [orderId]),
    refundSummaries: (orderIds: readonly string[]) => call<Record<string, RefundSummary>>("refund_summaries", [orderIds]),
    refund: (refundId: string) => call<RefundDetail>("get_refund", [refundId]),
    listRefunds: (o: { search: string | null; status: string | null; method: string | null; from: string | null; to: string | null; scope: string | null; limit: number; offset: number }) =>
      call<RefundsPage>("list_refunds", [o.search, o.status, o.method, o.from, o.to, o.scope, o.limit, o.offset]),
    customerRefunds: (customerId: string) => call<CustomerRefunds>("customer_refunds", [customerId]),
    financialReportNet: (year: number | null, month: number | null) => call<FinancialReport & { period: FinancialReport["period"] & RefundFigures; months: (FinancialReport["months"][number] & RefundFigures)[] }>("financial_report_net", [year, month]),
    refundOverview: (year: number | null) => call<RefundOverview>("refund_overview", [year]),
    createRefund: async (a: {
      orderId: string; scope: "full" | "partial"; items: readonly { item_id: string; quantity: number }[]; amountMinor: number | null; method: string; refundDate: string | null;
      reason: string; notes: string | null; reference: string | null; issued: boolean; loyalty: "apply" | "leave"; idempotencyKey: string; expectedActiveMinor: number;
      /** The recoverable product cost, in minor units: an amount (0 included) or null for "not stated". Never defaulted from anything else. */
      recoveryMinor: number | null;
    }): Promise<RefundResult> => {
      const { value, replayed } = await staffCallMeta<RefundResult>(staff, "create_refund", [
        a.orderId, a.scope, a.items.length ? JSON.stringify(a.items) : null, a.amountMinor, a.method, a.refundDate, a.reason, a.notes, a.reference, a.issued, a.loyalty, a.idempotencyKey, a.expectedActiveMinor,
        a.recoveryMinor,
      ]);
      return { ...value, replayed: replayed || value.replayed === true };
    },
    /** `recovery.set` false leaves the recovery proposed when the refund was recorded as it is; true states it now (an amount, 0, or null = not stated). */
    confirmRefund: async (
      refundId: string, issuedOn: string | null, method: string | null, reference: string | null, loyalty: string | null, recovery: { set: boolean; minor: number | null }, idempotencyKey: string,
    ): Promise<RefundResult> => {
      const { value, replayed } = await staffCallMeta<RefundResult>(staff, "confirm_refund", [refundId, issuedOn, method, reference, loyalty, recovery.set ? recovery.minor : null, recovery.set, idempotencyKey]);
      return { ...value, replayed: replayed || value.replayed === true };
    },
    recordRefundRecovery: async (refundId: string, amountMinor: number, effectiveDate: string | null, note: string, idempotencyKey: string): Promise<RefundRecoveryResult> => {
      const { value, replayed } = await staffCallMeta<RefundRecoveryResult>(staff, "record_refund_recovery", [refundId, amountMinor, effectiveDate, note, idempotencyKey]);
      return { ...value, replayed: replayed || value.replayed === true };
    },
    cancelRefund: async (refundId: string, reason: string, failed: boolean, idempotencyKey: string): Promise<RefundResult> => {
      const { value, replayed } = await staffCallMeta<RefundResult>(staff, "cancel_refund", [refundId, reason, failed, idempotencyKey]);
      return { ...value, replayed: replayed || value.replayed === true };
    },
    correctRefund: async (refundId: string, reason: string, idempotencyKey: string): Promise<RefundResult> => {
      const { value, replayed } = await staffCallMeta<RefundResult>(staff, "correct_refund", [refundId, reason, idempotencyKey]);
      return { ...value, replayed: replayed || value.replayed === true };
    },
    decideRefundLoyalty: async (refundId: string, action: "apply" | "leave", note: string | null, idempotencyKey: string): Promise<{ refund_id: string; loyalty_status: string; replayed: boolean }> => {
      const { value, replayed } = await staffCallMeta<{ refund_id: string; loyalty_status: string; replayed: boolean }>(staff, "decide_refund_loyalty", [refundId, action, note, idempotencyKey]);
      return { ...value, replayed: replayed || value.replayed === true };
    },
    allocateHistoricalRefund: (refundId: string, orderId: string, reason: string) => call<{ refund_id: string; refund_ref: string; order_id: string; order_ref: string }>("allocate_historical_refund", [refundId, orderId, reason]),
    histSetRefundRecovery: (batchId: string, rowId: string, choice: "amount" | "not_stated", amountMinor: number | null) =>
      call<{ row_id: string; batch_id: string; choice: string }>("hist_set_refund_recovery", [batchId, rowId, choice, amountMinor]),
    histSetRefundLink: (batchId: string, rowId: string, choice: "row" | "order" | "unallocated", linkRow: number | null, orderRef: string | null) =>
      call<{ row_id: string; batch_id: string; choice: string }>("hist_set_refund_link", [batchId, rowId, choice, linkRow, orderRef]),
  };
}

export type StaffApi = ReturnType<typeof staffApi>;
