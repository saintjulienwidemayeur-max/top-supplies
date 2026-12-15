// Emails a proforma or an invoice to the customer with the PDF attached, and keeps a copy in the inbox.
//   { type: "proforma" | "invoice", id: "<uuid>", to, subject, message, mailbox_id?: "<uuid>" }
// Proformas: owner and sales. Invoices: owner, sales and accounting (an invoice must be issued first).
// A draft proforma becomes "sent". Secrets: BREVO_API_KEY (and the optional ones of send-reply).

import { createClient } from "npm:@supabase/supabase-js@2";
import { isEmail, type Mailbox, normalizeSubject, normId, senderFor, textToHtml } from "../_shared/mail.ts";
import { buildPdf, type Company, type DocData, money, totals } from "../_shared/pdf.ts";

const corsHeaders: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function secretKey(): string {
  const json = Deno.env.get("SUPABASE_SECRET_KEYS");
  if (json) {
    try {
      const key = JSON.parse(json).default;
      if (key) return key;
    } catch { /* fall through */ }
  }
  return Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
}

const url = Deno.env.get("SUPABASE_URL")!;
const supabase = createClient(url, secretKey(), { auth: { persistSession: false, autoRefreshToken: false } });
const PUBLISHABLE = Deno.env.get("SUPABASE_ANON_KEY") || "sb_publishable_l6MOrELJgKvjxJJEpuLzLA_XBnDP-wD";
const SITE = (Deno.env.get("SITE_URL") || "https://top-supplies-99e3.onrender.com").replace(/\/$/, "");

const reply = (status: number, body: Record<string, unknown>) =>
  new Response(JSON.stringify(body), { status, headers: { ...corsHeaders, "Content-Type": "application/json" } });

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function toBase64(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

async function fetchLogo(): Promise<Uint8Array | null> {
  try {
    const res = await fetch(`${SITE}/assets/img/logo.png`, { signal: AbortSignal.timeout(5000) });
    if (!res.ok) return null;
    return new Uint8Array(await res.arrayBuffer());
  } catch {
    return null;
  }
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return reply(405, { error: "Method not allowed" });

  const jwt = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "");
  const { data: userData, error: userError } = await supabase.auth.getUser(jwt);
  if (userError || !userData?.user) return reply(401, { error: "Please sign in again" });
  const asUser = createClient(url, PUBLISHABLE, {
    global: { headers: { Authorization: `Bearer ${jwt}` } },
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const role = String((await asUser.rpc("my_role")).data ?? "");

  let body: Record<string, unknown>;
  try {
    const parsed = await req.json();
    body = parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return reply(400, { error: "Invalid request" });
  }

  const kind = body.type === "invoice" ? "invoice" : body.type === "proforma" ? "proforma" : null;
  if (!kind) return reply(400, { error: "Invalid request" });
  const allowed = kind === "invoice" ? ["owner", "sales", "accounting"] : ["owner", "sales"];
  if (!allowed.includes(role)) return reply(403, { error: "You are not allowed to send this document" });

  const id = typeof body.id === "string" && UUID_RE.test(body.id) ? body.id : "";
  const to = typeof body.to === "string" ? body.to.trim().toLowerCase() : "";
  const subject = typeof body.subject === "string" ? body.subject.replace(/[\r\n\u0000]+/g, " ").trim() : "";
  const message = typeof body.message === "string" ? body.message.replaceAll("\u0000", "").trim() : "";
  const mailboxId = typeof body.mailbox_id === "string" && UUID_RE.test(body.mailbox_id) ? body.mailbox_id : null;
  if (!id) return reply(400, { error: "Unknown document" });
  if (!isEmail(to) || /[,;]/.test(to)) return reply(400, { error: "Enter one valid email address" });
  if (!subject || subject.length > 200) return reply(400, { error: "Add a subject (200 characters at most)" });
  if (!message) return reply(400, { error: "Write a short message" });
  if (message.length > 5000) return reply(400, { error: "The message is too long (max 5000 characters)" });

  const apiKey = Deno.env.get("BREVO_API_KEY") ?? "";
  const senderEmail = (Deno.env.get("SENDER_EMAIL") || "info@topsuppliesonline.com").trim().toLowerCase();
  if (!apiKey || !isEmail(senderEmail)) return reply(500, { error: "Email sending is not set up yet (BREVO_API_KEY is missing)" });
  const replyTo = (Deno.env.get("REPLY_TO_EMAIL") || "inbox@reply.topsuppliesonline.com").trim().toLowerCase();
  let from = {
    senderName: Deno.env.get("SENDER_NAME") || "TOP Supplies & Infrastructures",
    senderEmail,
    replyToEmail: isEmail(replyTo) ? replyTo : senderEmail,
  };
  let box: Mailbox | null = null;
  if (mailboxId) {
    const r = await supabase.from("mailboxes").select("id, name, address, inbound_local").eq("id", mailboxId).eq("active", true).maybeSingle();
    box = (r.data as Mailbox | null) ?? null;
    if (!box) return reply(400, { error: "That mailbox does not exist or is switched off" });
    from = senderFor(box, from);
  }

  // ---- load the document -------------------------------------------------
  const table = kind === "invoice" ? "invoices" : "proformas";
  const itemsTable = kind === "invoice" ? "invoice_items" : "proforma_items";
  const fk = kind === "invoice" ? "invoice_id" : "proforma_id";
  const docRes = await supabase.from(table).select("*").eq("id", id).maybeSingle();
  if (docRes.error || !docRes.data) return reply(404, { error: "Document not found" });
  const doc = docRes.data as Record<string, unknown>;
  if (kind === "invoice" && doc.status !== "issued") return reply(409, { error: doc.status === "draft" ? "Issue the invoice before sending it" : "A void invoice cannot be sent" });
  if (kind === "proforma" && doc.status === "declined") return reply(409, { error: "This proforma was declined" });

  const [itemsRes, settingsRes, payRes] = await Promise.all([
    supabase.from(itemsTable).select("description, unit, qty, unit_price").eq(fk, id).order("position"),
    supabase.from("company_settings").select("*").eq("id", 1).maybeSingle(),
    kind === "invoice" ? supabase.from("payments").select("paid_on, method, amount, reference").eq("invoice_id", id).order("paid_on") : Promise.resolve({ data: [], error: null }),
  ]);
  if (itemsRes.error || !itemsRes.data?.length) return reply(500, { error: "Could not read the lines of this document" });
  const company = (settingsRes.data ?? {}) as Company;

  const data: DocData = {
    kind,
    number: String(doc.number),
    status: String(doc.status),
    currency: doc.currency === "HTG" ? "HTG" : "USD",
    issue_date: String(doc.issue_date),
    second_date: (kind === "invoice" ? doc.due_date : doc.valid_until) as string | null,
    customer_name: String(doc.customer_name),
    customer_contact: String(doc.customer_contact ?? ""),
    customer_email: String(doc.customer_email ?? ""),
    customer_address: String(doc.customer_address ?? ""),
    discount: Number(doc.discount), tax_percent: Number(doc.tax_percent), shipping: Number(doc.shipping),
    notes: String(doc.notes ?? ""), terms: String(doc.terms ?? ""),
    items: itemsRes.data.map((i) => ({ description: String(i.description), unit: String(i.unit), qty: Number(i.qty), unit_price: Number(i.unit_price) })),
    payments: (payRes.data ?? []).map((p: Record<string, unknown>) => ({ paid_on: String(p.paid_on), method: String(p.method), amount: Number(p.amount), reference: String(p.reference ?? "") })),
  };

  let pdf: Uint8Array;
  try {
    pdf = await buildPdf(data, {
      legal_name: company.legal_name ?? "", address: company.address ?? "", email: company.email ?? "", phone: company.phone ?? "",
      website: company.website ?? "", tax_id: company.tax_id ?? "", payment_info: company.payment_info ?? "",
    }, await fetchLogo());
  } catch (e) {
    console.error("pdf failed", e);
    return reply(500, { error: "Could not build the PDF" });
  }
  const fileName = `${data.number}.pdf`;

  const t = totals(data);
  const paid = data.payments?.reduce((a, p) => a + p.amount, 0) ?? 0;
  const summary = `${kind === "invoice" ? "Invoice" : "Proforma"} ${data.number}: total ${money(t.total, data.currency)}` +
    (kind === "invoice" && paid > 0 ? `, balance ${money(t.total - paid, data.currency)}` : "") + `. The PDF is attached.`;

  const payload = {
    sender: { name: from.senderName, email: from.senderEmail },
    to: [{ email: to, ...(data.customer_name ? { name: data.customer_name.slice(0, 100) } : {}) }],
    replyTo: { email: from.replyToEmail, name: from.senderName },
    subject,
    textContent: `${message}\n\n${summary}`,
    htmlContent: `${textToHtml(message)}<p style="font-family:Arial,Helvetica,sans-serif;font-size:13px;color:#555;margin-top:18px">${summary.replaceAll("&", "&amp;").replaceAll("<", "&lt;")}</p>`,
    attachment: [{ name: fileName, content: toBase64(pdf) }],
    tags: [kind === "invoice" ? "invoice" : "proforma"],
  };

  let res: Response;
  try {
    res = await fetch("https://api.brevo.com/v3/smtp/email", {
      method: "POST",
      headers: { "api-key": apiKey, "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(25_000),
    });
  } catch (e) {
    console.error("brevo request failed", e);
    return reply(502, { error: "Could not reach Brevo, nothing was sent. Try again." });
  }
  const out = await res.json().catch(() => ({}));
  if (!res.ok) {
    console.error("brevo error", res.status, JSON.stringify(out));
    return reply(502, { error: `Brevo refused the message${typeof out?.message === "string" ? ": " + out.message : ""}` });
  }

  // The mail is sent. From here on, problems are reported as warnings (a retry would send it twice).
  const threadKey = crypto.randomUUID();
  const saved = await supabase.from("emails").insert({
    direction: "out", thread_key: threadKey, message_id: normId(out?.messageId), mailbox_id: box?.id ?? null,
    from_name: from.senderName, from_email: from.senderEmail, to_email: to, subject, subject_norm: normalizeSubject(subject),
    body_text: `${message}\n\n[Attached: ${fileName}]`, is_read: true, received_at: new Date().toISOString(),
  });
  let warning: string | undefined;
  if (saved.error) {
    console.error("saving the sent copy failed", saved.error.message);
    warning = "Sent, but the copy could not be saved in the inbox";
  }
  if (kind === "proforma" && doc.status === "draft") {
    const u = await supabase.from("proformas").update({ status: "sent" }).eq("id", id);
    if (u.error) console.error("status update failed", u.error.message);
  }
  return reply(200, { ok: true, thread_key: saved.error ? null : threadKey, warning });
});
