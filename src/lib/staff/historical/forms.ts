/**
 * What the Import Historical Orders forms send, read on the server. Pure: no server code and no database, so every rule here is unit-tested with
 * plain FormData. The server decides: nothing the browser checked is trusted, and the database checks every value again.
 *
 * What a form may NOT supply: who is acting (the session), a permission, an order total or a loyalty balance (the database computes them), the
 * points an order earns, or the identity of a purchase. The "expected" figures of the commit form are not inputs of the import: they are the
 * figures the owner SAW, and the database refuses the commit if what it would do has changed since.
 */
import type { StaffFieldErrors } from "../form-state";
import { parseRecoveryAmount } from "../refunds";
import { isUuid } from "../validation";
import { CSV_LIMITS, decodeCsvBytes } from "./csv";
import { inspectAttachment, MAX_ATTACHMENT_BYTES } from "./attachments";
import { parseMoney, type DateFormat, type YearMonthDay } from "./normalize";
import { MAX_ITEM_LINES, MAX_PAYMENT_LINES } from "./choices";
import type { AttachmentClass, CommitConfirmation, HistoricalItem, HistoricalPaymentInput } from "./types";

/** Today's calendar date in Asia/Qatar (UTC+3, no daylight saving). */
export function qatarToday(now: Date = new Date()): YearMonthDay {
  const q = new Date(now.getTime() + 3 * 3_600_000);
  return { y: q.getUTCFullYear(), m: q.getUTCMonth() + 1, d: q.getUTCDate() };
}

/** A ticked checkbox: the browser sends "on" for a plain one, and the admin forms' shared checkbox sends "yes". Anything else is not ticked. */
export const isChecked = (form: FormData, name: string): boolean => {
  const value = form.get(name);
  return value === "on" || value === "yes";
};

const text = (form: FormData, name: string, max = 300): string => {
  const value = form.get(name);
  return typeof value === "string" ? value.trim().slice(0, max) : "";
};

type FileLike = { name?: unknown; size?: unknown; arrayBuffer?: unknown };
const asFile = (value: unknown): (FileLike & { arrayBuffer: () => Promise<ArrayBuffer>; size: number }) | null => {
  const file = value as FileLike | null;
  if (!file || typeof file === "string" || typeof file.arrayBuffer !== "function" || typeof file.size !== "number") return null;
  return file as FileLike & { arrayBuffer: () => Promise<ArrayBuffer>; size: number };
};

const safeName = (raw: unknown, fallback: string): string => {
  const name = typeof raw === "string" ? raw : "";
  const cleaned = name.replace(/[\u0000-\u001f\u007f/\\]/g, " ").replace(/\s+/g, " ").trim().slice(0, 120);
  return cleaned || fallback;
};

// ---------------------------------------------------------------------------------------------------------------
// The CSV
// ---------------------------------------------------------------------------------------------------------------
export const CHOOSE_A_CSV = "Choose the CSV file first.";
export const CSV_EMPTY = "That file is empty.";
export const CSV_TOO_BIG = "The file is larger than 512 KB. A historical export should be far smaller; check that it is the right file.";
export const CSV_NOT_TEXT = "The file is not a text CSV (it contains binary data or is not UTF-8). Export it again as CSV (UTF-8).";

export type CsvUpload = { ok: true; text: string; name: string; dateFormat: DateFormat | null } | { ok: false; field: string; message: string };

export async function readCsvUpload(form: FormData, field = "file"): Promise<CsvUpload> {
  const file = asFile(form.get(field));
  if (!file) return { ok: false, field, message: CHOOSE_A_CSV };
  if (file.size === 0) return { ok: false, field, message: CSV_EMPTY };
  if (file.size > CSV_LIMITS.maxBytes) return { ok: false, field, message: CSV_TOO_BIG };
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (bytes.length === 0) return { ok: false, field, message: CSV_EMPTY };
  if (bytes.length > CSV_LIMITS.maxBytes) return { ok: false, field, message: CSV_TOO_BIG };
  const decoded = decodeCsvBytes(bytes);
  if (decoded === null) return { ok: false, field, message: CSV_NOT_TEXT };
  const choice = text(form, "date_format", 8);
  if (choice !== "" && choice !== "auto" && choice !== "dmy" && choice !== "mdy" && choice !== "iso") {
    return { ok: false, field: "date_format", message: "Choose how the dates are written." };
  }
  return { ok: true, text: decoded, name: safeName(file.name, "export.csv"), dateFormat: choice === "" || choice === "auto" ? null : choice };
}

// ---------------------------------------------------------------------------------------------------------------
// Correcting one row
// ---------------------------------------------------------------------------------------------------------------
export interface RowCorrection {
  customer: string;
  phone: string;
  date: string;
  revenue: string;
  cost: string;
}

export function parseRowCorrection(form: FormData): RowCorrection {
  return { customer: text(form, "customer"), phone: text(form, "phone"), date: text(form, "date", 40), revenue: text(form, "revenue", 40), cost: text(form, "cost", 40) };
}

export function parseDecision(form: FormData): { ok: true; decision: "import" | "skip"; reason: string | null } | { ok: false; errors: StaffFieldErrors } {
  const decision = text(form, "decision", 10);
  if (decision !== "import" && decision !== "skip") return { ok: false, errors: { decision: "Choose to import or to skip this row." } };
  const reason = text(form, "reason", 300);
  if (decision === "skip" && (reason.length < 3 || reason.length > 300)) return { ok: false, errors: { reason: "Say why this row is skipped (3 to 300 characters)." } };
  return { ok: true, decision, reason: decision === "skip" ? reason : null };
}

export function parseCustomerChoice(form: FormData): { ok: true; choice: "new" | "existing"; customerId: string | null } | { ok: false; errors: StaffFieldErrors } {
  const choice = text(form, "choice", 10);
  if (choice === "new") return { ok: true, choice, customerId: null };
  if (choice === "existing") {
    const customerId = text(form, "customer_id", 40);
    if (!isUuid(customerId)) return { ok: false, errors: { customer_id: "Choose which existing customer this is." } };
    return { ok: true, choice, customerId };
  }
  return { ok: false, errors: { choice: "Choose a new profile or an existing customer." } };
}

export type FlagResolution = "keep_separate" | "import_anyway" | "verify_unallocated_recovery";
export function parseFlagResolution(form: FormData): { ok: true; key: string; resolution: FlagResolution; note: string | null } | { ok: false; errors: StaffFieldErrors } {
  const key = text(form, "flag_key", 120);
  const resolution = text(form, "resolution", 40);
  if (!/^[A-Za-z0-9:_-]{3,120}$/.test(key)) return { ok: false, errors: { flag_key: "That item could not be found." } };
  if (resolution !== "keep_separate" && resolution !== "import_anyway" && resolution !== "verify_unallocated_recovery") return { ok: false, errors: { resolution: "Choose a decision." } };
  const note = text(form, "note", 300);
  return { ok: true, key, resolution, note: note || null };
}

export function parseDiscardReason(form: FormData): { ok: true; value: string } | { ok: false; errors: StaffFieldErrors } {
  const reason = text(form, "reason", 300);
  if (reason.length < 3) return { ok: false, errors: { reason: "Say why this import is being discarded (at least 3 characters)." } };
  return { ok: true, value: reason };
}

// ---------------------------------------------------------------------------------------------------------------
// The final confirmation
// ---------------------------------------------------------------------------------------------------------------
export type CommitIntent = "check" | "import";

export function parseCommit(form: FormData): { ok: true; intent: CommitIntent; confirmation: CommitConfirmation } | { ok: false; errors: StaffFieldErrors } {
  const errors: StaffFieldErrors = {};
  const intent = text(form, "intent", 10);
  if (intent !== "check" && intent !== "import") errors.intent = "Choose to check or to import.";
  const checked = (name: string) => isChecked(form, name);
  const digits = (name: string, absent = -1): number => {
    const raw = text(form, name, 16);
    if (raw === "") return absent;
    return /^\d{1,13}$/.test(raw) ? Number(raw) : -1;
  };
  // The figures the owner SAW. A file with no refunds sends none, which reads as zero refunds (an older page behaves exactly as before).
  const expected = {
    orders: digits("expected_orders"),
    revenue_minor: digits("expected_revenue_minor"),
    cost_minor: digits("expected_cost_minor"),
    points: digits("expected_points"),
    refunds: digits("expected_refunds", 0),
    refund_minor: digits("expected_refund_minor", 0),
  };
  // The recovered product cost the owner SAW (only a page that shows it sends it). 0 is a real figure; absent means an older page.
  const recoveredRaw = text(form, "expected_recovered_minor", 16);
  const recovered = recoveredRaw === "" ? null : /^\d{1,13}$/.test(recoveredRaw) ? Number(recoveredRaw) : -1;
  if (Object.values(expected).some((n) => n < 0) || (recovered !== null && recovered < 0)) errors.expected = "The page is out of date. Reload it and review the import again.";
  const hasSales = expected.orders !== 0;
  const hasRefunds = expected.refunds > 0;
  const dateIsCompletion = checked("attest_date");
  const revenueIsFinal = checked("attest_revenue");
  const fullyPaid = checked("attest_paid");
  const refundsReturned = checked("attest_refunds");
  if (hasSales) {
    if (!dateIsCompletion) errors.attest_date = "Confirm that the dates are the completion dates.";
    if (!revenueIsFinal) errors.attest_revenue = "Confirm that the revenue is the final amount the customer paid.";
    if (!fullyPaid) errors.attest_paid = "Confirm that every one of these orders was fully paid.";
  }
  if (hasRefunds && !refundsReturned) errors.attest_refunds = "Confirm that these refunds were really returned to the customers on the dates in the file.";
  const costs = text(form, "costs_complete", 4);
  if (hasSales && costs !== "yes" && costs !== "no") errors.costs_complete = "Say whether the costs are the complete direct costs.";
  if (Object.keys(errors).length > 0) return { ok: false, errors };
  return {
    ok: true,
    intent: intent as CommitIntent,
    confirmation: {
      phrase: text(form, "phrase", 60),
      attest: {
        date_is_completion_date: dateIsCompletion,
        revenue_is_final_payable: revenueIsFinal,
        orders_fully_paid: fullyPaid,
        costs_complete: costs === "yes",
        ...(hasRefunds ? { refunds_returned: true } : {}),
      },
      expected: hasRefunds ? { ...expected, ...(recovered !== null ? { recovered_minor: recovered } : {}) } : { orders: expected.orders, revenue_minor: expected.revenue_minor, cost_minor: expected.cost_minor, points: expected.points },
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Refund rows: the owner's own reading of a file, a correction, and where a refund belongs
// ---------------------------------------------------------------------------------------------------------------
export interface RefundMappingInput {
  markerColumn: string | null;
  markerText: string | null;
  amountFrom: "auto" | "refund" | "revenue" | "cost" | "profit";
}

/**
 * The owner's own rules for a file whose refund wording the importer does not know: a column to look in, the text that marks a refund there, and where
 * the amount is. Both of the first two or neither: a column with no text (or the reverse) would be a rule that matches nothing, or everything.
 */
export function parseRefundMapping(form: FormData): { ok: true; mapping: RefundMappingInput | null } | { ok: false; errors: StaffFieldErrors } {
  const column = text(form, "refund_marker_column", 60);
  const marker = text(form, "refund_marker_text", 60);
  const from = text(form, "refund_amount_from", 10) || "auto";
  if (from !== "auto" && from !== "refund" && from !== "revenue" && from !== "cost" && from !== "profit") return { ok: false, errors: { refund_amount_from: "Choose where the refund amount is." } };
  if ((column === "") !== (marker === "")) {
    return { ok: false, errors: { [column === "" ? "refund_marker_column" : "refund_marker_text"]: "Give both the column and the text that marks a refund, or leave both empty." } };
  }
  if (marker !== "" && marker.length < 3) return { ok: false, errors: { refund_marker_text: "The text that marks a refund needs at least 3 characters, so it cannot match ordinary rows by accident." } };
  if (column === "" && from === "auto") return { ok: true, mapping: null };
  return { ok: true, mapping: { markerColumn: column || null, markerText: marker || null, amountFrom: from } };
}

export interface RefundCorrection {
  customer: string;
  phone: string;
  date: string;
  refund: string;
  reference: string;
}

export function parseRefundCorrection(form: FormData): RefundCorrection {
  return { customer: text(form, "customer"), phone: text(form, "phone"), date: text(form, "date", 40), refund: text(form, "refund", 40), reference: text(form, "reference", 60) };
}

/** Where the owner says a refund belongs: a sale of this file ("row:12"), an order that exists ("order:O-2611-00001"), or nowhere ("unallocated"). */
export function parseRefundLink(form: FormData): { ok: true; choice: "row" | "order" | "unallocated"; row: number | null; orderRef: string | null } | { ok: false; errors: StaffFieldErrors } {
  const target = text(form, "target", 60);
  if (target === "unallocated") return { ok: true, choice: "unallocated", row: null, orderRef: null };
  const row = /^row:(\d{1,6})$/.exec(target);
  if (row) return { ok: true, choice: "row", row: Number(row[1]), orderRef: null };
  const order = /^order:([A-Za-z0-9-]{3,40})$/.exec(target);
  if (order) return { ok: true, choice: "order", row: null, orderRef: order[1] };
  return { ok: false, errors: { target: "Choose the sale this refund belongs to, or leave it unallocated." } };
}

/**
 * The owner's decision about what product cost was recovered with a refund of the file: an amount (0 when nothing was recovered) or "not stated". Nothing is assumed
 * from the refund amount or from the file's cost; an empty amount with the "amount" choice is an error, never a silent 0.
 */
export function parseRefundRecovery(form: FormData): { ok: true; choice: "amount" | "not_stated"; amountMinor: number | null } | { ok: false; errors: StaffFieldErrors } {
  const choice = text(form, "choice", 12);
  if (choice === "not_stated") return { ok: true, choice: "not_stated", amountMinor: null };
  if (choice !== "amount") return { ok: false, errors: { choice: "Say what was recovered: an amount (0 when nothing was recovered) or not stated." } };
  const amount = parseRecoveryAmount(text(form, "amount", 20));
  if (!amount.ok) return { ok: false, errors: { amount: amount.error } };
  if (amount.minor === null) return { ok: false, errors: { amount: "Enter the recoverable product cost in QAR, or 0 when nothing was recovered. To leave it out, choose Not stated." } };
  return { ok: true, choice: "amount", amountMinor: amount.minor };
}

// ---------------------------------------------------------------------------------------------------------------
// Files
// ---------------------------------------------------------------------------------------------------------------
export function parseAttachmentClass(form: FormData, field = "classification"): AttachmentClass | null {
  const value = text(form, field, 20);
  return value === "unclassified" || value === "customer_receipt" || value === "supplier_invoice" ? value : null;
}

export type AttachmentUpload =
  | { ok: true; name: string; bytes: Uint8Array; ext: "pdf" | "png"; mime: string }
  | { ok: false; message: string };

/** A PDF or PNG, looked at by its BYTES (signature, structure, no active content), not by its name or the type the browser claimed. */
export async function readAttachmentUpload(form: FormData, field = "file"): Promise<AttachmentUpload> {
  const file = asFile(form.get(field));
  if (!file) return { ok: false, message: "Choose a PDF or PNG file first." };
  if (file.size === 0) return { ok: false, message: "That file is empty." };
  if (file.size > MAX_ATTACHMENT_BYTES) return { ok: false, message: "That file is larger than 4 MB. Attach a smaller file." };
  const bytes = new Uint8Array(await file.arrayBuffer());
  const verdict = inspectAttachment(bytes);
  if (!verdict.ok) return { ok: false, message: verdict.message };
  return { ok: true, name: safeName(file.name, verdict.ext === "pdf" ? "receipt.pdf" : "receipt.png"), bytes, ext: verdict.ext, mime: verdict.mime };
}

export function parseUnavailableReason(form: FormData): { ok: true; value: string } | { ok: false; errors: StaffFieldErrors } {
  const reason = text(form, "reason", 300);
  if (reason.length < 3) return { ok: false, errors: { reason: "Say why the original is not available (3 to 300 characters)." } };
  return { ok: true, value: reason };
}

// ---------------------------------------------------------------------------------------------------------------
// Describing what was bought, later
// ---------------------------------------------------------------------------------------------------------------
/**
 * The item lines the owner typed (description, quantity, unit price in QAR). The lines must add up to the order's amount: the database checks that
 * against the order itself, so a typed total can never change what a customer paid.
 */
export function parseItemLines(form: FormData): { ok: true; items: HistoricalItem[]; reason: string } | { ok: false; errors: StaffFieldErrors } {
  const errors: StaffFieldErrors = {};
  const items: HistoricalItem[] = [];
  for (let i = 1; i <= MAX_ITEM_LINES; i += 1) {
    const description = text(form, `description_${i}`, 300);
    const quantityRaw = text(form, `quantity_${i}`, 6);
    const priceRaw = text(form, `price_${i}`, 20);
    if (description === "" && quantityRaw === "" && priceRaw === "") continue;
    if (description === "") {
      errors[`description_${i}`] = "Describe this line.";
      continue;
    }
    if (/[\u0000-\u001f\u007f]/.test(description)) {
      errors[`description_${i}`] = "That description has characters that cannot be saved.";
      continue;
    }
    const quantity = quantityRaw === "" ? 1 : /^\d{1,4}$/.test(quantityRaw) ? Number(quantityRaw) : 0;
    if (quantity < 1 || quantity > 1000) {
      errors[`quantity_${i}`] = "Quantity is a whole number from 1 to 1000.";
      continue;
    }
    const price = parseMoney(priceRaw);
    if (!price.ok || price.minor < 0 || price.minor > 99_999_999_999) {
      errors[`price_${i}`] = "Enter the price of one unit in QAR (for example 1,250 or 1250.50).";
      continue;
    }
    items.push({ kind: "other", description, quantity, unit_price_minor: price.minor });
  }
  if (items.length === 0 && Object.keys(errors).length === 0) errors.description_1 = "Describe at least one item.";
  const reason = text(form, "reason", 500);
  if (reason.length < 3) errors.reason = "Say what this description is based on (3 to 500 characters).";
  if (Object.keys(errors).length > 0) return { ok: false, errors };
  return { ok: true, items, reason };
}

export const PAYMENT_METHODS = ["cash", "fawran", "bank_transfer", "card", "other"] as const;
export const PAYMENT_PURPOSES = ["deposit", "balance", "other"] as const;

/**
 * The actual payments of a settled historical order. Each row needs an amount and a date (never in the future); the rows must add up to exactly the
 * amount the order is recorded as paid, which is checked here for a clear message and again by the database.
 */
export function parsePaymentLines(
  form: FormData,
  paidMinor: number,
  today: string,
): { ok: true; payments: HistoricalPaymentInput[]; reason: string } | { ok: false; errors: StaffFieldErrors } {
  const errors: StaffFieldErrors = {};
  const payments: HistoricalPaymentInput[] = [];
  let total = 0;
  for (let i = 1; i <= MAX_PAYMENT_LINES; i += 1) {
    const amountRaw = text(form, `amount_${i}`, 20);
    const date = text(form, `date_${i}`, 10);
    const method = text(form, `method_${i}`, 20);
    const purpose = text(form, `purpose_${i}`, 20);
    const receipt = text(form, `receipt_${i}`, 60);
    if (amountRaw === "" && date === "") continue;
    const amount = parseMoney(amountRaw);
    if (!amount.ok || amount.minor <= 0 || amount.minor > 99_999_999_999) {
      errors[`amount_${i}`] = "Enter the amount of this payment in QAR (for example 10,000).";
      continue;
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || new Date(`${date}T00:00:00Z`).toISOString().slice(0, 10) !== date || date < "2020-01-01" || date > today) {
      errors[`date_${i}`] = "Enter the date this payment was received (not in the future).";
      continue;
    }
    if (!(PAYMENT_METHODS as readonly string[]).includes(method)) {
      errors[`method_${i}`] = "Choose how it was paid.";
      continue;
    }
    if (!(PAYMENT_PURPOSES as readonly string[]).includes(purpose)) {
      errors[`purpose_${i}`] = "Choose what it was for.";
      continue;
    }
    if (/[\u0000-\u001f\u007f]/.test(receipt)) {
      errors[`receipt_${i}`] = "That reference has characters that cannot be saved.";
      continue;
    }
    total += amount.minor;
    payments.push({ amount_minor: amount.minor, received_on: date, method: method as HistoricalPaymentInput["method"], purpose: purpose as HistoricalPaymentInput["purpose"], ...(receipt ? { receipt_number: receipt } : {}) });
  }
  if (payments.length === 0 && Object.keys(errors).length === 0) errors.amount_1 = "Enter at least one payment.";
  if (Object.keys(errors).length === 0 && total !== paidMinor) {
    errors.amount_1 = `The payments add up to ${(total / 100).toLocaleString("en-US", { minimumFractionDigits: 2 })} QAR, but the order is recorded as paid ${(paidMinor / 100).toLocaleString("en-US", { minimumFractionDigits: 2 })} QAR. They must add up exactly.`;
  }
  const reason = text(form, "reason", 500);
  if (reason.length < 3) errors.reason = "Say what these payments are based on (3 to 500 characters).";
  if (Object.keys(errors).length > 0) return { ok: false, errors };
  return { ok: true, payments, reason };
}

/** A path parameter or hidden field that must be a record id. */
export const idField = (form: FormData, name: string): string | null => {
  const value = text(form, name, 40);
  return isUuid(value) ? value : null;
};
