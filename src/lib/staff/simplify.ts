/**
 * The simplified admin workflow (PLAT-0013): the few fields the owner sees, their validation, and the pure arithmetic behind the compact
 * summaries. Nothing here talks to a database; the database functions re-check every rule (permission, ranges, vendor list).
 */
import { parseQarToMinor } from "@/lib/platform/money";
import { marginText } from "./finance";
import type { StaffFieldErrors } from "./form-state";
import type { FinancialBucket, FinancialReport } from "./types";

type Parsed<T> = { ok: true; value: T } | { ok: false; errors: StaffFieldErrors };

const text = (form: FormData, name: string): string => {
  const value = form.get(name);
  return typeof value === "string" ? value.trim() : "";
};

// ---- order ------------------------------------------------------------------------------------------------------------------------------
export const ORDER_TYPES = [
  { value: "whole_pc", label: "Whole PC Order" },
  { value: "component", label: "Individual Component Order" },
  { value: "bundle", label: "Bundle Deal" },
] as const;
export type OrderType = (typeof ORDER_TYPES)[number]["value"];
export const orderTypeLabel = (type: string | null | undefined): string => (type === "service" ? "Service" : ORDER_TYPES.find((t) => t.value === type)?.label ?? "Not recorded");

// ---- services (PLAT-0031) ---------------------------------------------------------------------------------------------------------------
export interface ServiceOrderInput {
  description: string;
  priceMinor: number;
  /** The explicit confirmation that the full price has been received: the order is then paid and completed in the same step. */
  complete: boolean;
  method: SimpleMethod | null;
  reference: string | null;
}
export function parseServiceOrder(form: FormData): Parsed<ServiceOrderInput> {
  const errors: StaffFieldErrors = {};
  const description = text(form, "description");
  if (description.length < 3 || description.length > 200 || /[\r\n]/.test(description)) errors.description = "Describe the service in one line (3 to 200 characters).";
  const priceMinor = parseQarToMinor(text(form, "price"));
  if (priceMinor === null || priceMinor <= 0) errors.price = "Enter the full price in QAR, like 250 or 1,250.50.";
  const complete = form.get("received") === "yes";
  const method = text(form, "method");
  if (complete && !SIMPLE_PAYMENT_METHODS.some((m) => m.value === method)) errors.method = "Choose how the payment was received.";
  const reference = text(form, "reference");
  if (reference.length > 100) errors.reference = "The reference is too long (100 characters at most).";
  if (Object.keys(errors).length || priceMinor === null) return { ok: false, errors };
  return { ok: true, value: { description, priceMinor, complete, method: complete ? (method as SimpleMethod) : null, reference: complete ? reference || null : null } };
}

export interface SimpleOrderInput {
  customerId: string;
  orderType: OrderType;
  description: string;
  packages: number;
  totalMinor: number;
}
export function parseSimpleOrder(form: FormData, customerId: string): Parsed<SimpleOrderInput> {
  const errors: StaffFieldErrors = {};
  const orderType = text(form, "order_type");
  if (!ORDER_TYPES.some((t) => t.value === orderType)) errors.order_type = "Choose the order type.";
  const description = text(form, "description");
  if (description.length < 3 || description.length > 200 || /[\r\n]/.test(description)) errors.description = "Describe the order in one line (3 to 200 characters).";
  const packagesText = text(form, "packages") || "1";
  const packages = /^[0-9]{1,2}$/.test(packagesText) ? Number(packagesText) : 0;
  if (packages < 1 || packages > 20) errors.packages = "Enter the number of packages (1 to 20).";
  const totalMinor = parseQarToMinor(text(form, "total"));
  if (totalMinor === null || totalMinor <= 0) errors.total = "Enter the total selling price in QAR, like 3390 or 3,390.50.";
  if (Object.keys(errors).length || totalMinor === null) return { ok: false, errors };
  return { ok: true, value: { customerId, orderType: orderType as OrderType, description, packages, totalMinor } };
}

// ---- packages ---------------------------------------------------------------------------------------------------------------------------
export { PACKAGE_STATUSES, packageStatusLabel, type PackageStatus } from "@/lib/platform/packages";
import { PACKAGE_STATUSES, type PackageStatus } from "@/lib/platform/packages";

export interface PackageUpdateInput {
  trackingNumber: string | null;
  carrier: string | null;
  status: PackageStatus;
  message: string | null;
  location: string | null;
}
export function parsePackageUpdate(form: FormData): Parsed<PackageUpdateInput> {
  const errors: StaffFieldErrors = {};
  const status = text(form, "status");
  if (!PACKAGE_STATUSES.some((s) => s.value === status)) errors.status = "Choose the tracking status.";
  const trackingNumber = text(form, "tracking_number");
  if (trackingNumber.length > 80) errors.tracking_number = "The tracking number is too long (80 characters at most).";
  const carrier = text(form, "carrier");
  if (carrier.length > 200) errors.carrier = "The carrier or link is too long (200 characters at most).";
  const message = text(form, "message");
  if (message.length > 500) errors.message = "The update is too long (500 characters at most).";
  const location = text(form, "location");
  if (location.length > 120) errors.location = "The location is too long (120 characters at most).";
  if (Object.keys(errors).length) return { ok: false, errors };
  return { ok: true, value: { trackingNumber: trackingNumber || null, carrier: carrier || null, status: status as PackageStatus, message: message || null, location: location || null } };
}

/** The free-text "Package contents" label (for example "CPU" or "CPU, RAM and SSD"). Empty clears it. */
export const PACKAGE_CONTENTS_MAX = 200;
export function parsePackageContents(form: FormData): Parsed<string> {
  const contents = text(form, "contents").replace(/\s+/g, " ");
  if (contents.length > PACKAGE_CONTENTS_MAX) return { ok: false, errors: { contents: `The package contents are too long (${PACKAGE_CONTENTS_MAX} characters at most).` } };
  return { ok: true, value: contents };
}

// ---- the owner's private "Amount paid now" tracker --------------------------------------------------------------------------------------------
export interface PaidNowInput {
  description: string;
  amountMinor: number;
}
export function parsePaidNow(form: FormData): Parsed<PaidNowInput> {
  const errors: StaffFieldErrors = {};
  const description = text(form, "description");
  if (description.length < 1 || description.length > 200) errors.description = "Describe the amount in a few words (200 characters at most).";
  const amountMinor = parseQarToMinor(text(form, "amount"));
  if (amountMinor === null || amountMinor <= 0) errors.amount = "Enter the amount in QAR, like 500 or 500.25.";
  if (Object.keys(errors).length || amountMinor === null) return { ok: false, errors };
  return { ok: true, value: { description, amountMinor } };
}

// ---- direct cost ------------------------------------------------------------------------------------------------------------------------
export const VENDORS = ["Store974", "ABBASMA Store", "PCbuilder Qatar", "Amazon US", "Amazon Qatar", "Best Buy", "Aramex"] as const;
export type Vendor = (typeof VENDORS)[number];

export interface SimpleCostInput {
  vendor: Vendor;
  description: string;
  amountMinor: number;
}
export function parseSimpleCost(form: FormData): Parsed<SimpleCostInput> {
  const errors: StaffFieldErrors = {};
  const vendor = text(form, "vendor");
  if (!(VENDORS as readonly string[]).includes(vendor)) errors.vendor = "Choose the vendor.";
  const description = text(form, "description");
  if (description.length < 1 || description.length > 200) errors.description = "Describe the cost in a few words (200 characters at most).";
  const amountMinor = parseQarToMinor(text(form, "amount"));
  if (amountMinor === null) errors.amount = "Enter the amount paid in QAR, like 1000 or 1,000.50.";
  if (Object.keys(errors).length || amountMinor === null) return { ok: false, errors };
  return { ok: true, value: { vendor: vendor as Vendor, description, amountMinor } };
}

// ---- cashback received ----------------------------------------------------------------------------------------------------------------------
/** The two kinds of entry the Add Cost form takes: money spent (a purchase cost) and money received back (cashback, a separate positive credit). */
export const ENTRY_TYPES = [
  { value: "purchase", label: "Purchase Cost" },
  { value: "paid_now", label: "Amount paid now" },
  { value: "cashback", label: "Cashback" },
] as const;
export type EntryType = (typeof ENTRY_TYPES)[number]["value"];
export const entryType = (form: FormData): EntryType => {
  const value = text(form, "entry_type");
  return value === "cashback" ? "cashback" : value === "paid_now" ? "paid_now" : "purchase";
};

export interface CashbackInput {
  vendor: Vendor;
  description: string;
  amountMinor: number;
}
/** Cashback is only ever RECEIVED cashback: there is no field for an expected one. The amount is positive; the database refuses more than the purchase costs. */
export function parseCashback(form: FormData): Parsed<CashbackInput> {
  const errors: StaffFieldErrors = {};
  const vendor = text(form, "vendor");
  if (!(VENDORS as readonly string[]).includes(vendor)) errors.vendor = "Choose the vendor that paid the cashback.";
  const description = text(form, "description");
  if (description.length < 1 || description.length > 200) errors.description = "Describe the cashback in a few words (200 characters at most).";
  const amountMinor = parseQarToMinor(text(form, "amount"));
  if (amountMinor === null || amountMinor <= 0) errors.amount = "Enter the cashback received in QAR, like 50 or 50.25.";
  if (Object.keys(errors).length || amountMinor === null) return { ok: false, errors };
  return { ok: true, value: { vendor: vendor as Vendor, description, amountMinor } };
}

/** What a legacy cost (entered before vendors existed) shows in the Vendor column: honest, and the original category stays visible. */
export const LEGACY_CATEGORY_LABEL: Record<string, string> = {
  components: "components",
  international_shipping: "international shipping",
  customs_duties: "customs duties",
  assembly: "assembly",
  local_delivery: "local delivery",
  payment_processing: "payment processing",
  other: "other",
};
export function vendorCell(vendor: string | null | undefined, category: string): { text: string; legacy: boolean } {
  if (vendor) return { text: vendor, legacy: false };
  return { text: `Not recorded (earlier entry: ${LEGACY_CATEGORY_LABEL[category] ?? category})`, legacy: true };
}

// ---- payment ----------------------------------------------------------------------------------------------------------------------------
export const PAYMENT_TYPES = [
  { value: "deposit", label: "Deposit Payment" },
  { value: "finalized", label: "Finalized Payment" },
  { value: "paylater", label: "PayLater" },
] as const;
export type PaymentType = (typeof PAYMENT_TYPES)[number]["value"];
export const SIMPLE_PAYMENT_METHODS = [
  { value: "cash", label: "Cash" },
  { value: "card", label: "Card" },
  { value: "fawran", label: "Fawran Transfer" },
] as const;
export type SimpleMethod = (typeof SIMPLE_PAYMENT_METHODS)[number]["value"];
/** The ledger's own purposes: a Finalized Payment is the balance. PayLater is not a ledger entry at all (it is not cash received). */
export const LEDGER_PURPOSE: Record<"deposit" | "finalized", "deposit" | "balance"> = { deposit: "deposit", finalized: "balance" };
export const paymentTypeLabel = (purpose: string): string => (purpose === "deposit" ? "Deposit Payment" : purpose === "balance" ? "Finalized Payment" : purpose === "paylater" ? "PayLater" : "Other payment");
export const paymentMethodLabel = (method: string): string => SIMPLE_PAYMENT_METHODS.find((m) => m.value === method)?.label ?? (method === "bank_transfer" ? "Bank transfer" : "Other");

export interface SimplePaymentInput {
  type: PaymentType;
  method: SimpleMethod;
  amountMinor: number;
}
export function parseSimplePayment(form: FormData): Parsed<SimplePaymentInput> {
  const errors: StaffFieldErrors = {};
  const type = text(form, "payment_type");
  if (!PAYMENT_TYPES.some((t) => t.value === type)) errors.payment_type = "Choose the payment type.";
  const method = text(form, "method");
  if (!SIMPLE_PAYMENT_METHODS.some((m) => m.value === method)) errors.method = "Choose the payment method.";
  const amountMinor = parseQarToMinor(text(form, "amount"));
  if (amountMinor === null || amountMinor <= 0) errors.amount = "Enter the amount in QAR, like 1000 or 1,000.50.";
  if (Object.keys(errors).length || amountMinor === null) return { ok: false, errors };
  return { ok: true, value: { type: type as PaymentType, method: method as SimpleMethod, amountMinor } };
}

// ---- the order page's money ---------------------------------------------------------------------------------------------------------------
export interface OrderMoneyInput {
  /** What the customer pays: the total less any discount and loyalty credit. */
  orderValueMinor: number;
  /** Recorded NET direct costs (purchase costs less received cashback; estimated and actual), or null when no cost has been entered: unknown is never zero. */
  costsMinor: number | null;
  costsComplete: boolean;
  /** Confirmed refunds and the product cost recovered with them. */
  refundedMinor: number;
  recoveredMinor: number;
  /** What the customer still has to pay. */
  outstandingMinor: number;
}
export interface OrderMoney {
  outstandingMinor: number;
  costsMinor: number | null;
  /** Value less refunds, less costs (less recovered cost). Null while no cost is recorded: there is nothing to estimate yet. */
  profitMinor: number | null;
  /** "estimate" while more costs may still come; "final" once the costs are declared complete. */
  profitKind: "none" | "estimate" | "final";
  /** Only worked out when the profit is final and the value is above zero: a margin on an incomplete cost would mislead. */
  marginBps: number | null;
}
export function orderMoney(i: OrderMoneyInput): OrderMoney {
  const net = i.orderValueMinor - i.refundedMinor;
  if (i.costsMinor === null) return { outstandingMinor: i.outstandingMinor, costsMinor: null, profitMinor: null, profitKind: "none", marginBps: null };
  const costs = i.costsMinor - i.recoveredMinor;
  const profit = net - costs;
  const final = i.costsComplete;
  return {
    outstandingMinor: i.outstandingMinor,
    costsMinor: i.costsMinor,
    profitMinor: profit,
    profitKind: final ? "final" : "estimate",
    marginBps: final && net > 0 ? Math.round((profit * 10000) / net) : null,
  };
}

// ---- refund ------------------------------------------------------------------------------------------------------------------------------
/** What a refund does to the books: revenue falls by the refund; profit falls by the refund less the product cost that comes back. */
export function refundImpact(refundMinor: number, recoveryMinor: number): { revenueReductionMinor: number; profitImpactMinor: number } {
  return { revenueReductionMinor: refundMinor, profitImpactMinor: -(refundMinor - recoveryMinor) };
}
/** The full refund is whatever the order can still give back: never more, so the same value cannot be refunded twice. */
export const fullRefundAmount = (remainingMinor: number): number => Math.max(remainingMinor, 0);

// ---- the monthly report -----------------------------------------------------------------------------------------------------------------
export interface SimpleReportRow {
  month: number | null;
  revenueMinor: number;
  costsMinor: number;
  profitMinor: number | null;
  marginText: string;
  /** True when a cost is missing or not final for some completed order of the period: the profit is a provisional figure. */
  partial: boolean;
}
type Bucket = FinancialBucket & Partial<{ net_revenue_after_refunds_minor: number; adjusted_direct_costs_minor: number | null; profit_after_refunds_minor: number | null; margin_after_refunds_bps: number | null }>;

/**
 * One bucket as the simple report shows it. Revenue is after confirmed refunds; costs are the recorded direct costs less recovered product cost;
 * profit and margin are the report's own (a missing cost is never counted as zero, so the profit can be partial). The margin of a total is the
 * total profit over the total revenue it covers, never an average of monthly percentages, and is a dash when that revenue is not above zero.
 */
export function simpleRow(b: Bucket): SimpleReportRow {
  const revenue = b.net_revenue_after_refunds_minor ?? b.net_revenue_minor;
  const costs = b.adjusted_direct_costs_minor ?? b.recorded_cost_minor;
  const profit = b.profit_after_refunds_minor !== undefined ? b.profit_after_refunds_minor : b.profit_minor;
  const bps = b.margin_after_refunds_bps !== undefined ? b.margin_after_refunds_bps : b.margin_bps;
  return {
    month: b.month,
    revenueMinor: revenue,
    costsMinor: costs ?? 0,
    profitMinor: profit,
    marginText: revenue > 0 && profit !== null ? marginText(bps) : "—",
    partial: b.profit_state !== undefined && b.profit_state !== "verified" && b.profit_state !== "none",
  };
}
export function simpleReport(report: FinancialReport): { rows: SimpleReportRow[]; total: SimpleReportRow } {
  const months: Bucket[] = report.months as Bucket[];
  // all twelve months, in order, even when a month is missing from the answer
  const rows = Array.from({ length: 12 }, (_, i) => {
    const found = months.find((m) => m.month === i + 1);
    return found ? simpleRow(found) : { month: i + 1, revenueMinor: 0, costsMinor: 0, profitMinor: null, marginText: "—", partial: false };
  });
  return { rows, total: simpleRow(report.period as Bucket) };
}
