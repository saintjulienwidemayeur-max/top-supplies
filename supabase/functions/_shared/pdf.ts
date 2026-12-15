// Builds the PDF of a proforma or an invoice (pdf-lib, standard fonts, no network needed).
import { PDFDocument, PDFFont, PDFPage, rgb, StandardFonts } from "npm:pdf-lib@1.17.1";

export type DocItem = { description: string; unit: string; qty: number; unit_price: number };
export type DocData = {
  kind: "proforma" | "invoice";
  number: string;
  status: string;
  currency: "USD" | "HTG";
  issue_date: string;
  second_date: string | null; // valid until (proforma) or due date (invoice)
  customer_name: string;
  customer_contact: string;
  customer_email: string;
  customer_address: string;
  discount: number;
  tax_percent: number;
  shipping: number;
  notes: string;
  terms: string;
  items: DocItem[];
  payments?: { paid_on: string; method: string; amount: number; reference: string }[];
};
export type Company = { legal_name: string; address: string; email: string; phone: string; website: string; tax_id: string; payment_info: string };

export const r2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;

export function totals(d: Pick<DocData, "items" | "discount" | "tax_percent" | "shipping">) {
  let subtotal = 0;
  for (const i of d.items) subtotal = r2(subtotal + r2(i.qty * i.unit_price));
  const net = r2(subtotal - d.discount);
  const tax = r2(net * d.tax_percent / 100);
  return { subtotal, net, tax, total: r2(net + tax + d.shipping) };
}

export function money(n: number, cur: string): string {
  const s = Math.abs(n).toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return (n < 0 ? "-" : "") + (cur === "HTG" ? "G " : "$") + s;
}

/** The standard PDF fonts only know Latin-1: anything else becomes "?" so drawing never throws. */
export function pdfSafe(s: string): string {
  return s.replace(/[\u0000-\u0008\u000b-\u001f]/g, " ").replace(/[^\u0009\u000a -~ -ÿ]/g, "?");
}

function wrap(text: string, font: PDFFont, size: number, width: number): string[] {
  const out: string[] = [];
  for (const para of pdfSafe(text).split(/\r?\n/)) {
    let line = "";
    for (const word of para.split(/\s+/).filter(Boolean)) {
      let w = word;
      while (font.widthOfTextAtSize(w, size) > width) {
        // a very long word: cut it
        let cut = w.length - 1;
        while (cut > 1 && font.widthOfTextAtSize(w.slice(0, cut), size) > width) cut--;
        if (line) { out.push(line); line = ""; }
        out.push(w.slice(0, cut));
        w = w.slice(cut);
      }
      const tryLine = line ? line + " " + w : w;
      if (font.widthOfTextAtSize(tryLine, size) <= width) line = tryLine;
      else { out.push(line); line = w; }
    }
    out.push(line);
  }
  return out;
}

export async function buildPdf(d: DocData, c: Company, logoPng?: Uint8Array | null): Promise<Uint8Array> {
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold);
  const W = 595.28, H = 841.89, M = 40;
  const red = rgb(0.89, 0.08, 0.12), dark = rgb(0.055, 0.067, 0.086), grey = rgb(0.35, 0.36, 0.39), line = rgb(0.85, 0.85, 0.83);
  let page!: PDFPage;
  let y = 0;
  const title = d.kind === "invoice" ? "INVOICE" : "PROFORMA";

  const text = (s: string, x: number, yy: number, size = 10, f = font, color = dark) =>
    page.drawText(pdfSafe(s), { x, y: yy, size, font: f, color });
  const right = (s: string, xr: number, yy: number, size = 10, f = font, color = dark) => {
    const t = pdfSafe(s);
    page.drawText(t, { x: xr - f.widthOfTextAtSize(t, size), y: yy, size, font: f, color });
  };

  async function newPage(first: boolean) {
    page = pdf.addPage([W, H]);
    y = H - M;
    if (!first) {
      text(`${title} ${d.number}`, M, y - 10, 10, bold);
      y -= 34;
      return;
    }
    let logoH = 0;
    if (logoPng) {
      try {
        const img = await pdf.embedPng(logoPng);
        const h = 40, w = img.width * (h / img.height);
        page.drawImage(img, { x: M, y: y - h, width: Math.min(w, 170), height: h });
        logoH = h;
      } catch { /* the name below is enough */ }
    }
    let yy = y - (logoH ? logoH + 14 : 12);
    if (!logoH) { text(c.legal_name, M, y - 12, 14, bold, dark); yy = y - 30; }
    else text(c.legal_name, M, yy, 10, bold);
    for (const l of [c.address, [c.email, c.phone].filter(Boolean).join("  |  "), c.website, c.tax_id ? `Tax ID: ${c.tax_id}` : ""].filter(Boolean)) {
      yy -= 13;
      text(l, M, yy, 9, font, grey);
    }
    right(title, W - M, y - 22, 26, bold, dark);
    right(d.number, W - M, y - 42, 12, bold);
    right(`Date: ${d.issue_date}`, W - M, y - 58, 10);
    if (d.second_date) right(`${d.kind === "invoice" ? "Due" : "Valid until"}: ${d.second_date}`, W - M, y - 72, 10);
    if (d.kind === "invoice" && d.status === "void") right("VOID", W - M, y - 92, 12, bold, red);
    y = Math.min(yy, y - 92) - 12;
    page.drawLine({ start: { x: M, y }, end: { x: W - M, y }, thickness: 1.5, color: red });
    y -= 22;
  }

  await newPage(true);
  text("PREPARED FOR", M, y, 8, bold, grey);
  y -= 14;
  text(d.customer_name, M, y, 11, bold);
  for (const l of [d.customer_contact, ...wrap(d.customer_address, font, 10, 300), d.customer_email].filter(Boolean)) {
    y -= 13;
    text(l, M, y, 10);
  }
  y -= 26;

  // lines table
  const colX = { n: M + 6, desc: M + 28, unit: 318, qty: 385, price: 470, amt: W - M - 6 };
  const header = () => {
    page.drawRectangle({ x: M, y: y - 6, width: W - 2 * M, height: 20, color: dark });
    text("#", colX.n, y, 8, bold, rgb(1, 1, 1));
    text("DESCRIPTION", colX.desc, y, 8, bold, rgb(1, 1, 1));
    text("UNIT", colX.unit, y, 8, bold, rgb(1, 1, 1));
    right("QTY", colX.qty, y, 8, bold, rgb(1, 1, 1));
    right("UNIT PRICE", colX.price, y, 8, bold, rgb(1, 1, 1));
    right("AMOUNT", colX.amt, y, 8, bold, rgb(1, 1, 1));
    y -= 22;
  };
  header();
  for (let idx = 0; idx < d.items.length; idx++) {
    const it = d.items[idx];
    const lines = wrap(it.description, font, 10, colX.unit - colX.desc - 10);
    const rowH = lines.length * 12 + 10;
    if (y - rowH < M + 40) { await newPage(false); header(); }
    text(String(idx + 1), colX.n, y, 10);
    lines.forEach((l, k) => text(l, colX.desc, y - k * 12, 10));
    text(it.unit, colX.unit, y, 10);
    right(String(Number(it.qty)), colX.qty, y, 10);
    right(money(it.unit_price, d.currency), colX.price, y, 10);
    right(money(r2(it.qty * it.unit_price), d.currency), colX.amt, y, 10);
    y -= rowH;
    page.drawLine({ start: { x: M, y: y + 14 }, end: { x: W - M, y: y + 14 }, thickness: 0.5, color: line });
  }

  // totals
  const t = totals(d);
  const rows: [string, string, boolean?][] = [["Subtotal", money(t.subtotal, d.currency)]];
  if (d.discount > 0) rows.push(["Discount", money(-d.discount, d.currency)]);
  if (d.tax_percent > 0) rows.push([`Tax ${d.tax_percent}%`, money(t.tax, d.currency)]);
  if (d.shipping > 0) rows.push(["Shipping", money(d.shipping, d.currency)]);
  rows.push([`Total ${d.currency}`, money(t.total, d.currency), true]);
  let paid = 0;
  if (d.kind === "invoice" && d.payments?.length) {
    paid = r2(d.payments.reduce((a, p) => a + p.amount, 0));
    rows.push(["Paid", money(-paid, d.currency)]);
    rows.push(["Balance due", money(r2(t.total - paid), d.currency), true]);
  }
  if (y - rows.length * 18 < M + 40) await newPage(false);
  y -= 10;
  for (const [k, v, strong] of rows) {
    if (strong) page.drawLine({ start: { x: 330, y: y + 13 }, end: { x: W - M, y: y + 13 }, thickness: 1, color: dark });
    text(k, 340, y, strong ? 12 : 10, strong ? bold : font);
    right(v, W - M - 6, y, strong ? 12 : 10, strong ? bold : font);
    y -= strong ? 22 : 16;
  }
  if (d.kind === "invoice" && d.status !== "void" && paid > 0 && r2(t.total - paid) <= 0) {
    page.drawText("PAID", { x: M + 10, y: y + 30, size: 40, font: bold, color: rgb(0.12, 0.42, 0.17), opacity: 0.35 });
  }

  const block = async (label: string, body: string) => {
    if (!body.trim()) return;
    const lines = wrap(body, font, 9, W - 2 * M);
    if (y - 20 - lines.length * 12 < M) await newPage(false);
    y -= 16;
    text(label.toUpperCase(), M, y, 8, bold, grey);
    for (const l of lines) { y -= 12; text(l, M, y, 9); }
  };
  if (d.kind === "invoice" && d.payments?.length) {
    await block("Payments received", d.payments.map((p) => `${p.paid_on}  ${p.method.replace("_", " ")}  ${money(p.amount, d.currency)}${p.reference ? "  ref " + p.reference : ""}`).join("\n"));
  }
  await block("Notes", d.notes);
  await block("Payment information", c.payment_info);
  await block("Terms", d.terms);
  return await pdf.save();
}
