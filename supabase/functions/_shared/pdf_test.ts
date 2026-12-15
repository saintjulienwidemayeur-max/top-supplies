import { assert } from "jsr:@std/assert@1";
import { buildPdf, type DocData, money, pdfSafe, r2, totals } from "./pdf.ts";

const base: DocData = {
  kind: "proforma", number: "PF-2026-0001", status: "draft", currency: "USD", issue_date: "2026-12-15", second_date: null,
  customer_name: "Acme", customer_contact: "", customer_email: "", customer_address: "", discount: 0, tax_percent: 0, shipping: 0,
  notes: "", terms: "", items: [{ description: "x", unit: "pcs", qty: 1, unit_price: 1 }],
};
const co = { legal_name: "Co", address: "", email: "", phone: "", website: "", tax_id: "", payment_info: "" };

Deno.test("totals follow the same rules as the admin", () => {
  const t = totals({ items: [{ description: "", unit: "", qty: 10, unit_price: 12.5 }, { description: "", unit: "", qty: 2, unit_price: 3.333 }], discount: 10, tax_percent: 10, shipping: 5 });
  assert(t.subtotal === 131.67 && t.net === 121.67 && t.tax === 12.17 && t.total === 138.84, JSON.stringify(t));
  assert(r2(0.1 + 0.2) === 0.3);
});

Deno.test("money formatting", () => {
  assert(money(1234.5, "USD") === "$1,234.50");
  assert(money(-10, "USD") === "-$10.00");
  assert(money(1650, "HTG") === "G 1,650.00");
});

Deno.test("text the standard font cannot draw is replaced, not fatal", () => {
  assert(pdfSafe("é è ò ñ") === "é è ò ñ");
  assert(pdfSafe("日本\u0007") === "?? ");
});

Deno.test("builds a valid PDF, including odd text, long words and many lines", async () => {
  const bytes = await buildPdf({ ...base, notes: "日本 " + "x".repeat(400), customer_name: "Zoë <b>& Co</b>", items: Array.from({ length: 70 }, (_, i) => ({ description: "Line " + i + " " + "w".repeat(i % 3 === 0 ? 200 : 5), unit: "pcs", qty: 1.5, unit_price: 2 })) }, co, null);
  assert(new TextDecoder().decode(bytes.slice(0, 5)) === "%PDF-");
  assert(bytes.length > 1000);
});

Deno.test("an invoice with payments and a void one build too", async () => {
  const inv: DocData = { ...base, kind: "invoice", number: "INV-2026-0001", status: "issued", payments: [{ paid_on: "2026-12-16", method: "bank_transfer", amount: 1, reference: "R" }] };
  assert((await buildPdf(inv, co, null)).length > 1000);
  assert((await buildPdf({ ...inv, status: "void", payments: [] }, co, null)).length > 1000);
});
