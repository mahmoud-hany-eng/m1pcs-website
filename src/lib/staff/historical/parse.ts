/**
 * Reads the Airtable export of historical WhatsApp purchases and says, row by row, what each row is and what is wrong with it.
 * Pure (no database, no clock: today's Qatar date is passed in), so every rule is unit-tested with synthetic CSV text.
 *
 * What it produces is a PROPOSAL. Nothing here saves anything. The result is sent to the database as a staged batch; the owner reviews it,
 * corrects or skips rows, confirms what the dates and amounts mean, and only then does the database commit it, again checking everything.
 *
 * Row kinds:
 *   purchase         a customer order with a date, a revenue and (usually) a cost.
 *   ad_expense       an Instagram advertising expense. Never an order: no revenue, no order count, no points. Reported separately.
 *   invalid_summary  a spreadsheet summary or error row with no customer data (for example Month = #ERROR!). Excluded.
 *   invalid          a row that looks like a purchase but cannot be trusted as it is. It blocks the import until corrected or skipped.
 *   refund           a refund the customer was given back. It is recognised ONLY by an explicit indicator (a refund column with an amount, a Type or Status cell that
 *                    says "Refund", or a marker the owner chose); its amount is read from a named column, never guessed; it has no sales revenue, so a blank or
 *                    zero revenue is correct for it. A normal sale still needs a revenue above zero, and a negative or missing amount is never taken for a refund
 *                    without an indicator.
 */
import { CSV_LIMITS, parseCsv, type CsvRecord } from "./csv";
import {
  fingerprintOf,
  inferDateFormat,
  loyaltyPoints,
  normalizeName,
  normalizePhone,
  refundCanonical,
  parseAttachments,
  parseDate,
  parseMoney,
  parseMonthLabel,
  purchaseCanonical,
  type AttachmentExt,
  type DateFormat,
  type YearMonthDay,
} from "./normalize";

export type Severity = "error" | "warning" | "info";
export interface Issue {
  code: string;
  severity: Severity;
  field?: string;
  message: string;
}
export type RowKind = "purchase" | "refund" | "ad_expense" | "invalid_summary" | "invalid";
/** Where the amount of a refund row was read from. `owner` is an amount the owner typed or an explicit column the owner chose. */
export type RefundSource = "refund_column" | "revenue" | "cost" | "profit" | "owner";

export interface AnalyzedAttachment {
  fileName: string;
  ext: AttachmentExt;
  ref: string | null;
  host: string | null;
  expiring: boolean;
}

export interface AnalyzedRow {
  rowNumber: number;
  kind: RowKind;
  customerName: string | null;
  nameKey: string;
  phone: string | null;
  phoneKey: string;
  /** ISO date (YYYY-MM-DD) as the export states it, read with the file's date order. */
  happenedOn: string | null;
  monthLabel: string | null;
  revenueMinor: number | null;
  costMinor: number | null;
  profitMinor: number | null;
  /** A refund row only: the amount given back (always above zero), where it was read from, and what made the row a refund. */
  refundMinor: number | null;
  refundSource: RefundSource | null;
  refundIndicator: "refund_column" | "type_column" | "owner_marker" | "owner_amount" | null;
  refundReference: string | null;
  refundNote: string | null;
  /**
   * A refund row only: the recoverable product cost the file states in its dedicated column. null = the file does not say (blank cell or no such column); 0 is an
   * amount ("nothing recovered"), never the same as blank. It is not used until the owner has looked at it on the review screen.
   */
  recoveryMinor: number | null;
  /** A sale row only: the official order number the file states (261007), or null. Validated here; the database checks that no other order holds it. */
  officialRef: string | null;
  points: number;
  occurrence: number | null;
  fingerprint: string | null;
  attachments: AnalyzedAttachment[];
  issues: Issue[];
}

export interface AnalysisSummary {
  dataRows: number;
  purchases: number;
  validPurchases: number;
  /** Refund rows that can be imported, and their total. */
  refundRows: number;
  refundMinor: number;
  /** Refund rows whose recoverable product cost the file states (0 counts), and the sum of those amounts. */
  recoveryRows: number;
  recoveryMinor: number;
  invalidRows: number;
  adExpenseRows: number;
  adExpenseMinor: number;
  invalidSummaryRows: number;
  customers: number;
  revenueMinor: number;
  costMinor: number;
  profitMinor: number;
  points: number;
  lossOrders: number;
  attachmentRefs: number;
  attachmentPdf: number;
  attachmentPng: number;
  attachmentOther: number;
  ordersWithAttachments: number;
  years: number[];
}

export type AnalyzeResult =
  | {
      ok: true;
      rows: AnalyzedRow[];
      dateFormat: DateFormat | null;
      dateFormatReason: "iso_or_text" | "forced" | "month_column" | "ambiguous" | "mixed" | "owner_choice";
      summary: AnalysisSummary;
      notes: Issue[];
    }
  | { ok: false; code: string; message: string };

export interface AnalyzeOptions {
  /** How numeric dates are ordered, when the owner chose it; null or undefined to infer it from the file. */
  dateFormat?: DateFormat | null;
  today: YearMonthDay;
  /** QAR minor units per loyalty point (the current policy: 1000 = QAR 10 per point). */
  ratePerPointMinor: number;
  /**
   * The owner's own rules for refund rows, when the file's wording is not one the importer knows. `markerColumn` is a column of the file (its header text) and
   * `markerText` is text that makes a row a refund when that column contains it; `amountFrom` names the column that holds the refund amount ("auto" reads it
   * from the refund column, or from the one other amount the row shows, and refuses a row where that is not clear).
   */
  refundMapping?: { markerColumn?: string | null; markerText?: string | null; amountFrom?: "auto" | "refund" | "revenue" | "cost" | "profit" } | null;
}

const COLUMN_ALIASES: Record<string, readonly string[]> = {
  customer: ["customer", "customername", "name", "clientname", "client"],
  phone: ["phonenumber", "phone", "mobile", "mobilenumber", "whatsapp", "whatsappnumber", "tel"],
  date: ["date", "orderdate", "transactiondate", "saledate"],
  revenue: ["revenue", "income", "sales", "saleprice", "price"],
  cost: ["cost", "costs", "directcost", "expense"],
  profit: ["profit", "margin"],
  month: ["month"],
  refund: ["refund", "refunds", "refunded", "refundamount", "refundedamount", "amountrefunded", "returnamount", "returnedamount"],
  // The recoverable product cost of a refund row: a DEDICATED column only. The ordinary Cost column is never read as a recovery (it is a sale's cost, or an ambiguous amount).
  recovery: ["recoverablecost", "recoverableproductcost", "recoveredcost", "recoveredproductcost", "costrecovered", "productcostrecovered", "costrecovery", "recoverycost", "recoverablecostqar", "recoverableproductcostqar", "recoverableproduct"],
  // a column whose cell can SAY a row is a refund ("Type: Refund", "Status: Refunded"); a free-text note is deliberately not one
  kind: ["type", "transactiontype", "entrytype", "rowtype", "status", "category"],
  orderref: ["orderref", "orderreference", "orderno", "ordernumber", "originalorder", "originalorderref", "originalreference", "reference", "ref"],
  refundnote: ["refundreason", "reason", "notes", "note", "remarks", "description", "details"],
  receipt: ["receipt", "receipts", "attachments", "attachment", "invoice", "files"],
  // an OPTIONAL official order number the owner already holds (PLAT-0012), for a sale row: 261007 (year, a 1, at least three digits)
  officialref: ["officialorderref", "officialorderno", "officialordernumber", "officialreference", "officialref", "officialnumber"],
};
const REQUIRED: readonly string[] = ["customer", "date", "revenue", "cost"];
const SPREADSHEET_ERROR = /^#(ERROR!|REF!|N\/A|VALUE!|DIV\/0!|NAME\?|NUM!|NULL!|SPILL!|CALC!)/i;
const AD_NAME_KEY = /^instagram ads?( |$)/;
/** What a Type / Status cell must say, exactly, to mark a refund (the whole cell: "Refunded", "Partial refund", "Full refund"; never a sentence that merely mentions one). */
const REFUND_WORD = /^(partial |full |part )?(refund|refunds|refunded)( issued| paid| given)?$/i;

const issue = (code: string, severity: Severity, message: string, field?: string): Issue => ({ code, severity, message, ...(field ? { field } : {}) });
const headerKey = (text: string): string => text.toLowerCase().replace(/[^a-z0-9]/g, "");

const MONEY_MESSAGES: Record<string, string> = {
  empty: "is missing",
  format: "is not a valid amount",
  separator: "has a comma that could be a decimal comma; write it as 1234.50 or 1,234.50",
  decimals: "has more than two decimal places",
  range: "is outside the accepted range",
};
const DATE_MESSAGES: Record<string, string> = {
  empty: "is missing",
  format: "is not a date the importer can read",
  ambiguous: "could be day-month or month-day; choose the date order for this file",
  invalid: "is not a real calendar date",
  out_of_range: "is before 2020 or after 2100",
  future: "is in the future",
};
const NAME_MESSAGES: Record<string, string> = {
  empty: "is missing",
  too_long: "is longer than 120 characters",
  characters: "contains characters that do not belong in a name",
  control: "contains control or direction-changing characters",
};

/** Reads the whole export. Never throws: a problem is a returned result. */
export function analyzeHistoricalCsv(text: string, options: AnalyzeOptions): AnalyzeResult {
  const parsed = parseCsv(text, CSV_LIMITS);
  if (!parsed.ok) return { ok: false, code: parsed.code, message: parsed.message };

  // ---- columns ---------------------------------------------------------------------------------------------
  const index: Record<string, number> = {};
  const notes: Issue[] = [];
  const claimed = new Set<number>();
  for (const [field, aliases] of Object.entries(COLUMN_ALIASES)) {
    const found = parsed.header.map((h, i) => ({ h: headerKey(h), i })).filter(({ h }) => aliases.includes(h));
    if (found.length > 1) return { ok: false, code: "duplicate_column", message: `The column "${field}" appears more than once in the header. Remove the duplicate and upload again.` };
    if (found.length === 1) {
      index[field] = found[0].i;
      claimed.add(found[0].i);
    }
  }
  // the owner's own marker column (any column of the file, by its header text)
  const mapping = options.refundMapping ?? null;
  const markerText = (mapping?.markerText ?? "").trim().toLowerCase();
  let markerIndex: number | null = null;
  if (mapping?.markerColumn && markerText.length >= 3) {
    const wanted = headerKey(mapping.markerColumn);
    const hit = parsed.header.findIndex((h) => headerKey(h) === wanted);
    if (hit < 0) return { ok: false, code: "marker_column", message: `The file has no column called "${mapping.markerColumn.slice(0, 40)}" to look for refunds in.` };
    markerIndex = hit;
  }
  const missing = REQUIRED.filter((f) => index[f] === undefined);
  if (missing.length > 0) {
    return { ok: false, code: "missing_columns", message: `The file has no column for: ${missing.join(", ")}. Expected: Customer, Phone Number, Date, Revenue, Cost, Profit, Month, Receipt.` };
  }
  for (const optional of ["phone", "profit", "month", "receipt"]) {
    if (index[optional] === undefined) notes.push(issue(`no_${optional}_column`, "info", `The file has no "${optional}" column; that information is treated as missing.`));
  }
  parsed.header.forEach((h, i) => {
    if (!claimed.has(i) && h !== "") notes.push(issue("ignored_column", "info", `The column "${h.slice(0, 40)}" is not part of the import and was ignored.`));
  });

  const cell = (record: CsvRecord, field: string): string => (index[field] === undefined ? "" : (record.cells[index[field]] ?? ""));

  // ---- the file's date order -----------------------------------------------------------------------------
  const records = parsed.records.filter((r) => r.cells.some((c) => c.trim() !== ""));
  const owner = options.dateFormat === "dmy" || options.dateFormat === "mdy" || options.dateFormat === "iso" ? options.dateFormat : null;
  const inferred = owner ? { format: owner, reason: "owner_choice" as const } : inferDateFormat(records.map((r) => cell(r, "date")), records.map((r) => (index.month === undefined ? undefined : cell(r, "month"))));
  const dateFormat = inferred.format;

  // ---- rows --------------------------------------------------------------------------------------------------
  const refundRules = { markerIndex, markerText, amountFrom: mapping?.amountFrom ?? "auto" };
  const rows: AnalyzedRow[] = records.map((record) => analyzeRow(record, cell, dateFormat, options, refundRules));

  // ---- identity: the same values twice are two purchases, numbered, so a reorder or a re-upload cannot change which is which ------
  const seen = new Map<string, number>();
  for (const row of rows) {
    if (row.kind !== "purchase" || row.happenedOn === null || row.revenueMinor === null) continue;
    const base = purchaseCanonical({ nameKey: row.nameKey, phoneKey: row.phoneKey, happenedOn: row.happenedOn, revenueMinor: row.revenueMinor, costMinor: row.costMinor }, 0);
    const occurrence = (seen.get(base) ?? 0) + 1;
    seen.set(base, occurrence);
    row.occurrence = occurrence;
    row.fingerprint = fingerprintOf(purchaseCanonical({ nameKey: row.nameKey, phoneKey: row.phoneKey, happenedOn: row.happenedOn, revenueMinor: row.revenueMinor, costMinor: row.costMinor }, occurrence));
    if (occurrence > 1) row.issues.push(issue("identical_purchase", "warning", "Another row has exactly the same customer, date, revenue and cost. Both are kept as separate purchases; skip one if it is a repeated line."));
  }
  const seenOfficial = new Set<string>();
  for (const row of rows) {
    if (row.kind !== "purchase" || row.officialRef === null) continue;
    if (seenOfficial.has(row.officialRef)) row.issues.push(issue("official_ref_duplicate", "error", `The official order number ${row.officialRef} appears on another row of this file. Each order has its own number.`, "official_ref"));
    seenOfficial.add(row.officialRef);
  }
  const seenRefunds = new Map<string, number>();
  for (const row of rows) {
    if (row.kind !== "refund" || row.happenedOn === null || row.refundMinor === null) continue;
    const parts = { nameKey: row.nameKey, phoneKey: row.phoneKey, happenedOn: row.happenedOn, refundMinor: row.refundMinor, reference: row.refundReference, recoveryMinor: row.recoveryMinor };
    const base = refundCanonical(parts, 0);
    const occurrence = (seenRefunds.get(base) ?? 0) + 1;
    seenRefunds.set(base, occurrence);
    row.occurrence = occurrence;
    row.fingerprint = fingerprintOf(refundCanonical(parts, occurrence));
    if (occurrence > 1) row.issues.push(issue("identical_refund", "warning", "Another row has exactly the same customer, date, refund amount and reference. Both are kept as separate refunds; skip one if it is a repeated line."));
  }

  return { ok: true, rows, dateFormat, dateFormatReason: inferred.reason, summary: summarize(rows), notes };
}

interface RefundRules {
  markerIndex: number | null;
  markerText: string;
  amountFrom: "auto" | "refund" | "revenue" | "cost" | "profit";
}

function analyzeRow(record: CsvRecord, cell: (r: CsvRecord, f: string) => string, dateFormat: DateFormat | null, options: AnalyzeOptions, rules: RefundRules): AnalyzedRow {
  const row: AnalyzedRow = {
    rowNumber: record.rowNumber,
    kind: "purchase",
    customerName: null,
    nameKey: "",
    phone: null,
    phoneKey: "",
    happenedOn: null,
    monthLabel: null,
    revenueMinor: null,
    costMinor: null,
    profitMinor: null,
    refundMinor: null,
    refundSource: null,
    refundIndicator: null,
    refundReference: null,
    refundNote: null,
    recoveryMinor: null,
    officialRef: null,
    points: 0,
    occurrence: null,
    fingerprint: null,
    attachments: [],
    issues: [],
  };
  const customerRaw = cell(record, "customer");
  const phoneRaw = cell(record, "phone");
  const dateRaw = cell(record, "date");
  const revenueRaw = cell(record, "revenue");
  const costRaw = cell(record, "cost");
  const profitRaw = cell(record, "profit");
  const monthRaw = cell(record, "month");
  const receiptRaw = cell(record, "receipt");
  const refundRaw = cell(record, "refund");
  const recoveryRaw = cell(record, "recovery");
  const kindRaw = cell(record, "kind");
  const blank = (s: string) => s.trim() === "";

  const errorCell = record.cells.find((c) => SPREADSHEET_ERROR.test(c.trim()));
  if (errorCell !== undefined && [customerRaw, phoneRaw, dateRaw, revenueRaw, costRaw, profitRaw, receiptRaw].every(blank)) {
    row.kind = "invalid_summary";
    row.monthLabel = null;
    row.issues.push(issue("spreadsheet_error_row", "info", "A spreadsheet error or summary row with no customer data. It is excluded."));
    return row;
  }

  // ---- who ------------------------------------------------------------------------------------------------------
  const name = normalizeName(customerRaw);
  if (name.ok) {
    row.customerName = name.value;
    row.nameKey = name.key;
    if (name.neutralized) row.issues.push(issue("text_neutralized", "warning", "The name started with a character a spreadsheet would run as a formula; it was removed.", "customer"));
  } else {
    row.issues.push(issue(`name_${name.code}`, "error", `The customer name ${NAME_MESSAGES[name.code]}.`, "customer"));
  }
  const isAd = name.ok && AD_NAME_KEY.test(name.key);

  const phone = normalizePhone(phoneRaw);
  if (phone.kind === "ok") {
    row.phone = phone.e164;
    row.phoneKey = phone.key;
    if (phone.assumedQatar) row.issues.push(issue("phone_assumed_qatar", "info", "An 8-digit number was read as a Qatar number (+974).", "phone"));
  } else if (phone.kind === "invalid") {
    row.issues.push(issue("phone_invalid", "error", "The phone number cannot be read (check the digits and the country code), or clear it.", "phone"));
  } else if (!isAd) {
    row.issues.push(issue("phone_missing", "warning", "There is no phone number, so this customer cannot be matched with anyone else's records.", "phone"));
  }

  // ---- when -----------------------------------------------------------------------------------------------------
  const date = parseDate(dateRaw, dateFormat, options.today);
  if (date.ok) row.happenedOn = date.iso;
  else row.issues.push(issue(`date_${date.code}`, "error", `The date ${DATE_MESSAGES[date.code]}.`, "date"));

  // ---- how much ---------------------------------------------------------------------------------------------------
  const revenue = blank(revenueRaw) ? null : parseMoney(revenueRaw);
  if (revenue && revenue.ok) row.revenueMinor = revenue.minor;
  else if (revenue) row.issues.push(issue("revenue_invalid", "error", `The revenue ${MONEY_MESSAGES[revenue.code]}.`, "revenue"));
  const cost = blank(costRaw) ? null : parseMoney(costRaw);
  if (cost && cost.ok) row.costMinor = cost.minor;
  else if (cost) row.issues.push(issue("cost_invalid", "error", `The cost ${MONEY_MESSAGES[cost.code]}.`, "cost"));
  const profit = blank(profitRaw) ? null : parseMoney(profitRaw);
  if (profit && profit.ok) row.profitMinor = profit.minor;
  else if (profit) row.issues.push(issue("profit_invalid", "error", `The profit ${MONEY_MESSAGES[profit.code]}.`, "profit"));

  // ---- the month column is only a cross-check -------------------------------------------------------------------
  if (!blank(monthRaw)) {
    row.monthLabel = monthRaw.trim().slice(0, 40);
    const label = parseMonthLabel(monthRaw);
    if (SPREADSHEET_ERROR.test(monthRaw.trim())) row.issues.push(issue("spreadsheet_error_cell", "error", "The Month cell holds a spreadsheet error.", "month"));
    else if (!label) row.issues.push(issue("month_unreadable", "warning", "The Month column could not be read, so it was not used as a cross-check.", "month"));
    else if (row.happenedOn && (label.y !== Number(row.happenedOn.slice(0, 4)) || label.m !== Number(row.happenedOn.slice(5, 7)))) {
      row.issues.push(issue("month_mismatch", "warning", "The Month column names a different month from the date. The date is used.", "month"));
    }
  }
  for (const [value, field] of [[customerRaw, "customer"], [revenueRaw, "revenue"], [costRaw, "cost"], [dateRaw, "date"]] as const) {
    if (SPREADSHEET_ERROR.test(value.trim())) row.issues.push(issue("spreadsheet_error_cell", "error", `The ${field} cell holds a spreadsheet error.`, field));
  }

  // ---- advertising expenses are never orders --------------------------------------------------------------------
  if (isAd) {
    row.kind = "ad_expense";
    if (row.revenueMinor !== null && row.revenueMinor !== 0) row.issues.push(issue("ad_with_revenue", "error", "An Instagram advertising row has a revenue. It cannot be both an expense and an order.", "revenue"));
    if (row.costMinor === null) row.issues.push(issue("ad_without_cost", "error", "An Instagram advertising row has no cost.", "cost"));
    else if (row.costMinor < 0) row.issues.push(issue("cost_negative", "error", "A cost cannot be negative.", "cost"));
    if (row.issues.some((i) => i.severity === "error")) row.kind = "invalid";
    else row.issues.push(issue("ad_expense", "info", "An advertising expense, excluded from customer orders, revenue and points. It is reported separately."));
    return row;
  }

  // ---- a refund: only where the row says so explicitly ------------------------------------------------------------
  const refundCell = blank(refundRaw) ? null : parseMoney(refundRaw);
  const markerHit = rules.markerIndex !== null && rules.markerText !== "" && (record.cells[rules.markerIndex] ?? "").toLowerCase().includes(rules.markerText);
  const indicator: AnalyzedRow["refundIndicator"] =
    refundCell && (!refundCell.ok || refundCell.minor !== 0) ? "refund_column" : REFUND_WORD.test(kindRaw.trim().replace(/\s+/g, " ")) ? "type_column" : markerHit ? "owner_marker" : null;
  if (indicator !== null) return analyzeRefundRow(row, indicator, { record, cell, revenue, cost, profit, refundCell, revenueRaw, costRaw, profitRaw, refundRaw, blank, rules, recoveryRaw });

  // ---- a purchase ------------------------------------------------------------------------------------------------
  const officialRaw = cell(record, "officialref").trim() || (/^\d{2}1\d{3,}$/.test(cell(record, "orderref").trim()) ? cell(record, "orderref").trim() : "");
  if (officialRaw !== "") {
    if (/^\d{2}1\d{3,}$/.test(officialRaw)) row.officialRef = officialRaw;
    else row.issues.push(issue("official_ref_invalid", "error", "The official order number is the year, a 1 and at least three digits, for example 261007. Correct it or leave it empty.", "official_ref"));
  }
  if (!blank(recoveryRaw)) row.issues.push(issue("recovery_ignored", "info", "A recoverable product cost belongs to a refund. This row is a sale, so that value was not used.", "recovery"));
  if (row.revenueMinor === null && revenue === null) row.issues.push(issue("revenue_missing", "error", "The revenue is missing.", "revenue"));
  if (row.revenueMinor !== null && row.revenueMinor <= 0) row.issues.push(issue("revenue_not_positive", "error", "The revenue must be more than zero.", "revenue"));
  if (row.costMinor !== null && row.costMinor < 0) row.issues.push(issue("cost_negative", "error", "A cost cannot be negative.", "cost"));
  if (row.costMinor === null && cost === null) row.issues.push(issue("cost_missing", "warning", "There is no cost, so this order will have no cost record and no profit (a missing cost is never counted as zero).", "cost"));
  if (row.revenueMinor !== null && row.costMinor !== null && row.profitMinor !== null && row.profitMinor !== row.revenueMinor - row.costMinor) {
    row.issues.push(issue("profit_mismatch", "error", "The profit is not revenue minus cost. Correct the revenue or the cost.", "profit"));
  }
  if (row.costMinor === null && row.profitMinor !== null) row.issues.push(issue("profit_without_cost", "warning", "A profit is given but no cost; the profit is ignored.", "profit"));
  if (row.revenueMinor !== null && row.costMinor !== null && row.costMinor > row.revenueMinor) {
    row.issues.push(issue("loss_recorded", "info", "A recorded loss. It is kept exactly as written."));
  }

  // ---- attachments -------------------------------------------------------------------------------------------------
  if (!blank(receiptRaw)) {
    const { items, unreadable } = parseAttachments(receiptRaw);
    row.attachments = items.map((a) => ({ fileName: a.fileName, ext: a.ext, ref: a.ref, host: a.host, expiring: a.expiring }));
    if (unreadable) row.issues.push(issue("attachment_unreadable", "warning", "The Receipt cell has text that is not a recognisable attachment reference. Upload the original files instead.", "receipt"));
    if (items.some((a) => a.expiring)) row.issues.push(issue("attachment_expiring", "info", "The export's attachment links are temporary and may already have expired. This does not mean the receipt never existed: upload the original file when you have it.", "receipt"));
    if (items.some((a) => a.problems.includes("unsupported_type"))) row.issues.push(issue("attachment_unsupported", "warning", "An attachment is not a PDF or a PNG; only those can be stored.", "receipt"));
    if (items.some((a) => a.ref === null)) row.issues.push(issue("attachment_ref_unusable", "info", "An attachment reference was not a plain https address and was not kept.", "receipt"));
  }

  if (row.issues.some((i) => i.severity === "error")) row.kind = "invalid";
  else row.points = loyaltyPoints(row.revenueMinor ?? 0, options.ratePerPointMinor);
  return row;
}

type Money = ReturnType<typeof parseMoney> | null;
interface RefundContext {
  record: CsvRecord;
  cell: (r: CsvRecord, f: string) => string;
  revenue: Money;
  cost: Money;
  profit: Money;
  refundCell: Money;
  revenueRaw: string;
  costRaw: string;
  profitRaw: string;
  refundRaw: string;
  recoveryRaw: string;
  blank: (s: string) => boolean;
  rules: RefundRules;
}

/**
 * A row the file explicitly marks as a refund. Its revenue, cost and profit are NOT those of a sale: they are never imported from it. The refund amount is read
 * from the one place that is unambiguous (a refund column; the owner's chosen column; or the single negative revenue / profit the row shows). Anything else
 * (two different amounts, a positive revenue on a refund row, only a cost) is not guessed: the row is invalid, with the reason, until the owner corrects it.
 */
function analyzeRefundRow(row: AnalyzedRow, indicator: NonNullable<AnalyzedRow["refundIndicator"]>, c: RefundContext): AnalyzedRow {
  const errors: Issue[] = [];
  const fail = (code: string, message: string, field?: string) => errors.push(issue(code, "error", message, field));
  const abs = (m: Money): number | null => (m && m.ok && m.minor !== 0 ? Math.abs(m.minor) : null);
  const positive = (m: Money): boolean => Boolean(m && m.ok && m.minor > 0);
  const negative = (m: Money): boolean => Boolean(m && m.ok && m.minor < 0);
  row.refundIndicator = indicator;
  let amount: number | null = null;
  let source: AnalyzedRow["refundSource"] = null;
  const from = c.rules.amountFrom;

  if (from !== "auto") {
    // the owner named the column that holds the refund amount: it is used as written, and the other amounts of the row are not a refund
    const chosen: Money = from === "refund" ? c.refundCell : from === "revenue" ? c.revenue : from === "cost" ? c.cost : c.profit;
    const raw = from === "refund" ? c.refundRaw : from === "revenue" ? c.revenueRaw : from === "cost" ? c.costRaw : c.profitRaw;
    const field = from === "refund" ? "refund" : from;
    if (c.blank(raw)) fail("refund_amount_missing", `This row is marked as a refund, but its ${field} cell, where you said the refund amount is, is empty.`, field);
    else if (!chosen || !chosen.ok) fail("refund_amount_invalid", `The ${field} cell, where you said the refund amount is, is not a valid amount.`, field);
    else if (chosen.minor === 0) fail("refund_amount_zero", `The ${field} cell, where you said the refund amount is, is zero.`, field);
    else {
      amount = Math.abs(chosen.minor);
      source = from === "refund" ? "refund_column" : from;
    }
  } else if (c.refundCell) {
    // a refund column with an amount is the answer; the sales columns must not say something else
    if (!c.refundCell.ok) fail("refund_amount_invalid", `The refund amount ${MONEY_MESSAGES[c.refundCell.code]}.`, "refund");
    else if (c.refundCell.minor === 0) fail("refund_amount_zero", "The refund amount is zero.", "refund");
    else {
      amount = Math.abs(c.refundCell.minor);
      source = "refund_column";
      if (positive(c.revenue)) fail("refund_has_revenue", "This row has both a refund amount and a positive sales revenue. A refund is not a sale: remove the revenue, or say which column holds the refund amount.", "revenue");
      else if (negative(c.revenue) && abs(c.revenue) !== amount) fail("refund_amount_conflict", "The refund column and the negative revenue show different amounts. Say which one is the refund.", "revenue");
      if (negative(c.profit) && abs(c.profit) !== amount) fail("refund_amount_conflict", "The refund column and the profit show different amounts. Say which one is the refund.", "profit");
    }
  } else if (positive(c.revenue)) {
    fail("refund_has_revenue", "This row is marked as a refund but shows a positive sales revenue, so it is not clear whether that number is a sale or the refund. If it is the refund amount, choose Revenue as the refund amount column; otherwise correct the row.", "revenue");
  } else if (negative(c.revenue) || negative(c.profit)) {
    // a negative revenue or profit on a row the file marks as a refund is a refund amount. Two negative numbers must agree.
    const fromRevenue = negative(c.revenue) ? abs(c.revenue) : null;
    const fromProfit = negative(c.profit) ? abs(c.profit) : null;
    if (fromRevenue !== null && fromProfit !== null && fromRevenue !== fromProfit) fail("refund_amount_conflict", "The revenue and the profit are both negative but show different amounts. Say which one is the refund.", "revenue");
    else {
      amount = fromRevenue ?? fromProfit;
      source = fromRevenue !== null ? "revenue" : "profit";
    }
  } else if (c.cost && c.cost.ok && c.cost.minor > 0) {
    fail("refund_amount_ambiguous", "The only amount on this refund row is in the Cost column. A cost could be the refunded amount or a cost that was recovered, and the importer will not guess which: choose Cost as the refund amount column, or correct the row.", "cost");
  } else {
    fail("refund_amount_missing", "This row is marked as a refund but shows no refund amount. Add the amount, or correct the row.", "refund");
  }
  if (amount !== null && amount > 10_000_000_000) fail("refund_amount_invalid", "The refund amount is outside the accepted range.", "refund");

  // the recoverable product cost, from the dedicated column only: blank = the file does not say; 0 = nothing recovered; negative or unreadable = a row to correct
  if (!c.blank(c.recoveryRaw)) {
    const rec = parseMoney(c.recoveryRaw);
    if (!rec.ok) fail("recovery_invalid", `The recoverable product cost ${MONEY_MESSAGES[rec.code]}. Leave it empty if it is not known, or enter 0 when nothing was recovered.`, "recovery");
    else if (rec.minor < 0) fail("recovery_negative", "The recoverable product cost cannot be negative. Enter 0 when nothing was recovered.", "recovery");
    else if (rec.minor > 10_000_000_000) fail("recovery_invalid", "The recoverable product cost is outside the accepted range.", "recovery");
    else row.recoveryMinor = rec.minor;
  }

  // the other cells of a refund row are not imported as a sale
  const costGiven = c.cost && c.cost.ok && c.cost.minor !== 0 && source !== "cost";
  if (costGiven) row.issues.push(issue("refund_cost_ignored", "info", "A cost on a refund row is not imported: direct costs are never reduced by a refund. To state a recovered product cost, put it in the Recoverable Product Cost column (0 when nothing was recovered).", "cost"));
  row.revenueMinor = null;
  row.costMinor = null;
  row.profitMinor = null;

  const refText = (c.cell(c.record, "orderref") ?? "").trim();
  if (refText !== "") row.refundReference = refText.length <= 60 && !/[\x00-\x1f\x7f|]/.test(refText) ? refText : null;
  if (refText !== "" && row.refundReference === null) row.issues.push(issue("refund_reference_unusable", "warning", "The order reference on this row is too long or has characters that cannot be kept; it was not used.", "reference"));
  const noteText = (c.cell(c.record, "refundnote") ?? "").trim();
  if (noteText !== "") row.refundNote = noteText.replace(/[\x00-\x1f\x7f]/g, " ").slice(0, 200);

  if (errors.length > 0 || amount === null) {
    row.issues.push(...errors);
    row.kind = "invalid";
    return row;
  }
  row.issues.push(issue("refund_row", "info", `A refund of ${(amount / 100).toFixed(2)} QAR, read from the ${source === "refund_column" ? "refund" : source} column. It has no sales revenue and is not an order.`));
  if (row.issues.some((i) => i.severity === "error")) {
    // the name or the date is wrong (their errors are already on the row): not importable until corrected
    row.kind = "invalid";
    return row;
  }
  row.refundMinor = amount;
  row.refundSource = source;
  row.kind = "refund";
  return row;
}

function summarize(rows: AnalyzedRow[]): AnalysisSummary {
  const valid = rows.filter((r) => r.kind === "purchase");
  const customers = new Set(valid.map((r) => `${r.nameKey}|${r.phoneKey}`));
  const attachments = valid.flatMap((r) => r.attachments);
  const years = new Set(valid.map((r) => Number((r.happenedOn ?? "0000").slice(0, 4))));
  return {
    dataRows: rows.length,
    purchases: rows.filter((r) => r.kind === "purchase" || (r.kind === "invalid" && !AD_NAME_KEY.test(r.nameKey))).length,
    validPurchases: valid.length,
    refundRows: rows.filter((r) => r.kind === "refund").length,
    refundMinor: rows.filter((r) => r.kind === "refund").reduce((sum, r) => sum + (r.refundMinor ?? 0), 0),
    recoveryRows: rows.filter((r) => r.kind === "refund" && r.recoveryMinor !== null).length,
    recoveryMinor: rows.filter((r) => r.kind === "refund").reduce((sum, r) => sum + (r.recoveryMinor ?? 0), 0),
    invalidRows: rows.filter((r) => r.kind === "invalid").length,
    adExpenseRows: rows.filter((r) => r.kind === "ad_expense").length,
    adExpenseMinor: rows.filter((r) => r.kind === "ad_expense").reduce((sum, r) => sum + (r.costMinor ?? 0), 0),
    invalidSummaryRows: rows.filter((r) => r.kind === "invalid_summary").length,
    customers: customers.size,
    revenueMinor: valid.reduce((sum, r) => sum + (r.revenueMinor ?? 0), 0),
    costMinor: valid.reduce((sum, r) => sum + (r.costMinor ?? 0), 0),
    profitMinor: valid.reduce((sum, r) => sum + (r.costMinor === null ? 0 : (r.revenueMinor ?? 0) - r.costMinor), 0),
    points: valid.reduce((sum, r) => sum + r.points, 0),
    lossOrders: valid.filter((r) => r.costMinor !== null && r.revenueMinor !== null && r.costMinor > r.revenueMinor).length,
    attachmentRefs: attachments.length,
    attachmentPdf: attachments.filter((a) => a.ext === "pdf").length,
    attachmentPng: attachments.filter((a) => a.ext === "png").length,
    attachmentOther: attachments.filter((a) => a.ext === "other").length,
    ordersWithAttachments: valid.filter((r) => r.attachments.length > 0).length,
    years: [...years].filter((y) => y > 0).sort(),
  };
}
