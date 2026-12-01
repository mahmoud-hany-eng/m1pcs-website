/**
 * The refund receipt: a one-page PDF a customer (or the owner) can keep. Pure and dependency-free: a small, valid PDF written by hand with the standard Helvetica fonts, so
 * it needs no library, no network and no hosting plan. It is built from facts the database already decided; nothing here works a figure out.
 *
 * What it says and does not say:
 *   * A CONFIRMED refund is a "Refund receipt": the money was returned, on the date and by the method shown.
 *   * A PENDING refund is a "Refund record (pending)": it says in words that the money has NOT yet been returned. It never says "paid" or "refunded" as done.
 *   * It is not a tax invoice and not a formal credit note, and says so: the business has not configured the details such a document needs.
 */
import { formatQar } from "./money";

export interface RefundPdfInput {
  refundRef: string;
  orderRef: string;
  customerName: string;
  /** confirmed or pending: the only two states a customer can see. */
  status: "confirmed" | "pending";
  scope: "full" | "partial";
  amountMinor: number;
  /** YYYY-MM-DD, Qatar. */
  refundDate: string;
  method: string;
  reference: string | null;
  /** The order's amount payable and what is refunded in total (confirmed), for the context lines. */
  orderAmountMinor: number | null;
}

const METHOD: Record<string, string> = { cash: "Cash", fawran: "Fawran", bank_transfer: "Bank transfer", card: "Card", other: "Other" };

/** Latin-1 only (the standard fonts): anything else becomes "?" rather than a broken glyph. */
const win = (text: string): string =>
  [...text]
    .map((ch) => {
      const code = ch.codePointAt(0) ?? 63;
      if (code === 40 || code === 41 || code === 92) return `\\${ch}`;
      if (code >= 32 && code < 127) return ch;
      if (code >= 160 && code < 256) return `\\${code.toString(8).padStart(3, "0")}`;
      return "?";
    })
    .join("");

interface Line {
  x: number;
  y: number;
  size: number;
  bold?: boolean;
  text: string;
  gray?: number;
}

/** Wraps text to a width (in characters) without breaking words longer than the line. */
function wrap(text: string, width: number): string[] {
  const out: string[] = [];
  let line = "";
  for (const word of text.split(/\s+/).filter(Boolean)) {
    if (word.length > width) {
      if (line) out.push(line);
      for (let i = 0; i < word.length; i += width) out.push(word.slice(i, i + width));
      line = "";
      continue;
    }
    if ((line ? line.length + 1 : 0) + word.length > width) {
      out.push(line);
      line = word;
    } else line = line ? `${line} ${word}` : word;
  }
  if (line) out.push(line);
  return out;
}

export function refundReceiptLines(input: RefundPdfInput): Line[] {
  const confirmed = input.status === "confirmed";
  const lines: Line[] = [];
  let y = 790;
  const add = (text: string, size = 11, opts: Partial<Line> = {}) => {
    lines.push({ x: 56, y, size, text, ...opts });
    y -= size + 7;
  };
  add("M1 PCs", 12, { bold: true, gray: 0.35 });
  y -= 8;
  add(confirmed ? "Refund receipt" : "Refund record (pending)", 24, { bold: true });
  y -= 6;
  if (!confirmed) {
    for (const l of wrap("This refund has been recorded but the money has NOT yet been returned. This page is not proof of payment.", 82)) add(l, 11, { bold: true });
    y -= 4;
  }
  const rows: [string, string][] = [
    ["Refund reference", input.refundRef],
    ["Original order", input.orderRef],
    ["Customer", input.customerName],
    ["Refund type", input.scope === "full" ? "Full refund" : "Partial refund"],
    [confirmed ? "Amount refunded" : "Amount to be refunded", formatQar(input.amountMinor)],
    [confirmed ? "Date refunded" : "Date recorded", input.refundDate],
    [confirmed ? "Method" : "Planned method", METHOD[input.method] ?? input.method],
  ];
  if (input.reference) rows.push(["Transaction reference", input.reference]);
  if (input.orderAmountMinor !== null) rows.push(["Order amount", formatQar(input.orderAmountMinor)]);
  for (const [label, value] of rows) {
    lines.push({ x: 56, y, size: 10, text: label.toUpperCase(), gray: 0.45 });
    lines.push({ x: 220, y, size: 12, text: value, bold: label.startsWith("Amount") });
    y -= 22;
  }
  y -= 10;
  const notes = confirmed
    ? ["This receipt confirms that the amount above was returned to you. The original order is unchanged."]
    : ["You will be told when the money has been returned. Until then this is a record of a refund in progress."];
  notes.push("This is not a tax invoice and not a formal credit note.");
  for (const n of notes) for (const l of wrap(n, 90)) add(l, 9, { gray: 0.4 });
  return lines;
}

/** The PDF bytes. Every object offset is computed, so the cross-reference table is exact. */
export function buildRefundReceiptPdf(input: RefundPdfInput): Buffer {
  const lines = refundReceiptLines(input);
  const content = lines
    .map((l) => `BT /${l.bold ? "F2" : "F1"} ${l.size} Tf ${(l.gray ?? 0).toFixed(2)} g 1 0 0 1 ${l.x} ${l.y} Tm (${win(l.text)}) Tj ET`)
    .join("\n");
  const objects: string[] = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 4 0 R /F2 5 0 R >> >> /Contents 6 0 R >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>",
    `<< /Length ${Buffer.byteLength(content, "latin1")} >>\nstream\n${content}\nendstream`,
  ];
  let out = "%PDF-1.4\n%\xE2\xE3\xCF\xD3\n";
  const offsets: number[] = [];
  objects.forEach((body, i) => {
    offsets.push(Buffer.byteLength(out, "latin1"));
    out += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xref = Buffer.byteLength(out, "latin1");
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}`;
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, "latin1");
}
