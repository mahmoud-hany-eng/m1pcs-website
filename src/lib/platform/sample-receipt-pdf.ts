/** PLAT-0032: the receipt file a TEST login can open and download. A small one-page PDF that says in words that no payment was made, so it can never pass for a real receipt. */
import { formatQar } from "./money";

export function buildSampleReceiptPdf(input: { orderRef: string; amountMinor: number; date: string }): Buffer {
  const lines: [number, number, string][] = [
    [18, 780, "M1 PCs - Deposit receipt (SAMPLE)"],
    [12, 740, `Order: ${input.orderRef}`],
    [12, 720, `Amount: ${formatQar(input.amountMinor)}`],
    [12, 700, `Date: ${input.date}`],
    [11, 660, "Sample document for trying the website. No payment was made."],
  ];
  const content = lines.map(([size, y, t]) => `BT /F1 ${size} Tf 1 0 0 1 56 ${y} Tm (${t.replace(/[^\x20-\x7e]/g, " ").replace(/[()\\]/g, "\\$&")}) Tj ET`).join("\n");
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
  ];
  let out = "%PDF-1.4\n";
  const offsets: number[] = [];
  objects.forEach((body, i) => {
    offsets.push(out.length);
    out += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}`;
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, "latin1");
}
