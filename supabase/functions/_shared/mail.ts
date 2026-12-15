// Shared logic for the inbox Edge Functions.
// Pure functions only (no Supabase client, no network), so it can be unit tested with `deno test`.

export type Addr = { name: string; email: string };
export type Attachment = { name: string; type: string; size: number; token: string | null };

export type InboundMail = {
  brevoUuid: string | null;
  messageId: string | null;
  inReplyTo: string | null;
  references: string[];
  from: Addr;
  replyTo: Addr | null;
  to: Addr[];
  cc: Addr[];
  recipients: string[]; // every address it was sent to (To, Cc and forwarding headers), lower case
  subject: string;
  bodyText: string;
  bodyHtml: string | null;
  spamScore: number | null;
  attachments: Attachment[];
  sentAt: string | null;
};

const MAX_BODY = 200_000;

/** Removes NUL characters (Postgres rejects them) and caps the length. */
export function clean(value: unknown, max = MAX_BODY): string {
  if (typeof value !== "string") return "";
  return value.replaceAll("\u0000", "").slice(0, max);
}

export function isEmail(value: string): boolean {
  return value.length <= 254 && /^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/.test(value);
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

/** Case-insensitive lookup of the first present key. */
function pick(o: Obj, ...names: string[]): unknown {
  const keys = new Map(Object.keys(o).map((k) => [k.toLowerCase(), k]));
  for (const n of names) {
    const k = keys.get(n.toLowerCase());
    if (k !== undefined && o[k] !== null && o[k] !== undefined && o[k] !== "") return o[k];
  }
  return undefined;
}

export function parseAddress(v: unknown): Addr | null {
  let name = "";
  let email = "";
  if (isObj(v)) {
    name = clean(pick(v, "Name", "DisplayName"), 200);
    email = clean(pick(v, "Address", "Email"), 300);
  } else if (typeof v === "string") {
    const m = v.match(/^\s*"?([^"<]*?)"?\s*<([^>]+)>\s*$/);
    if (m) {
      name = m[1].trim();
      email = m[2];
    } else {
      email = v;
    }
  }
  email = email.trim().toLowerCase();
  return isEmail(email) ? { name: name.trim(), email } : null;
}

function parseAddressList(v: unknown): Addr[] {
  const list = Array.isArray(v) ? v : v === undefined ? [] : [v];
  return list.map(parseAddress).filter((a): a is Addr => a !== null);
}

/** Message-IDs are compared without the angle brackets. */
export function normId(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const id = v.trim().replace(/^<|>$/g, "").trim();
  return id ? id.slice(0, 500) : null;
}

function headerValue(headers: unknown, name: string): string | null {
  if (!isObj(headers)) return null;
  const v = pick(headers, name);
  if (Array.isArray(v)) return typeof v[0] === "string" ? v[0] : null;
  return typeof v === "string" ? v : null;
}

export function htmlToText(html: string): string {
  return html
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|li|tr|h[1-6])>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** "Re: Hello", "RE: FW: hello" and "hello" all give "hello". */
export function normalizeSubject(subject: string): string {
  let s = subject.trim();
  for (;;) {
    const next = s.replace(/^\s*(re|fw|fwd|tr|rv|aw|sv)\s*(\[\d+\])?\s*[:：]\s*/i, "");
    if (next === s) break;
    s = next;
  }
  return s.toLowerCase().replace(/\s+/g, " ").trim().slice(0, 300);
}

/**
 * Reads the JSON Brevo posts for an inbound email: { items: [ {...}, ... ] }.
 * Brevo does not guarantee the exact field names in every case, so lookups are case-insensitive
 * and several spellings are accepted. Items without a valid sender are skipped.
 */
export function parseBrevoPayload(body: unknown): InboundMail[] {
  let items: unknown[] = [];
  if (Array.isArray(body)) items = body;
  else if (isObj(body)) {
    const inner = pick(body, "items");
    items = Array.isArray(inner) ? inner : [body];
  }

  const out: InboundMail[] = [];
  for (const raw of items) {
    if (!isObj(raw)) continue;
    const from = parseAddress(pick(raw, "From", "Sender"));
    if (!from) continue;

    const headers = pick(raw, "Headers");
    const uuidRaw = pick(raw, "Uuid", "UUID", "Id");
    const brevoUuid = Array.isArray(uuidRaw) ? String(uuidRaw[0] ?? "") : typeof uuidRaw === "string" ? uuidRaw : "";

    const html = clean(pick(raw, "RawHtmlBody", "HtmlBody", "Html"));
    let text = clean(pick(raw, "RawTextBody", "TextBody", "Text"));
    if (!text) text = clean(pick(raw, "ExtractedMarkdownMessage"));
    if (!text && html) text = clean(htmlToText(html));

    const refsRaw = headerValue(headers, "References") ?? "";
    const toList = parseAddressList(pick(raw, "To"));
    const ccList = parseAddressList(pick(raw, "Cc"));
    const recipients = [
      ...toList.map((a) => a.email),
      ...ccList.map((a) => a.email),
      ...["Delivered-To", "X-Original-To", "X-Forwarded-To", "X-Envelope-To"]
        .map((h) => parseAddress(headerValue(headers, h))?.email)
        .filter((x): x is string => !!x),
    ].filter((x, i, all) => all.indexOf(x) === i);
    const atts = pick(raw, "Attachments");
    const spam = Number(pick(raw, "SpamScore"));
    const sent = new Date(String(pick(raw, "SentAtDate", "Date") ?? ""));

    out.push({
      brevoUuid: brevoUuid || null,
      messageId: normId(pick(raw, "MessageId", "MessageID", "Message-Id")) ?? normId(headerValue(headers, "Message-ID")),
      inReplyTo: normId(pick(raw, "InReplyTo", "In-Reply-To")) ?? normId(headerValue(headers, "In-Reply-To")),
      references: refsRaw.split(/\s+/).map(normId).filter((x): x is string => x !== null).slice(0, 20),
      from,
      replyTo: parseAddress(pick(raw, "ReplyTo", "Reply-To")),
      to: toList,
      cc: ccList,
      recipients,
      subject: clean(pick(raw, "Subject"), 500),
      bodyText: text,
      bodyHtml: html || null,
      spamScore: Number.isFinite(spam) ? spam : null,
      attachments: (Array.isArray(atts) ? atts : []).filter(isObj).slice(0, 50).map((a) => ({
        name: clean(pick(a, "Name", "Filename"), 300),
        type: clean(pick(a, "ContentType"), 100),
        size: Number(pick(a, "ContentLength", "Size")) || 0,
        token: typeof pick(a, "DownloadToken") === "string" ? String(pick(a, "DownloadToken")) : null,
      })),
      sentAt: Number.isNaN(sent.getTime()) ? null : sent.toISOString(),
    });
  }
  return out;
}

/** Constant-time comparison for the secret token in the webhook URL. */
export function tokenMatches(given: string, expected: string): boolean {
  if (!given || !expected) return false;
  const enc = new TextEncoder();
  const a = enc.encode(given);
  const b = enc.encode(expected);
  let diff = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i++) diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
  return diff === 0;
}

// ---------------------------------------------------------------------------
// Mailboxes (addresses such as contact@ and sales@)

export type Mailbox = { id: string; name?: string; address: string; inbound_local: string };

export const DEFAULT_INBOUND_DOMAIN = "reply.topsuppliesonline.com";
export const DEFAULT_MAILBOX_DOMAIN = "topsuppliesonline.com";

/**
 * Which mailbox a received mail belongs to. A mail is matched by the public address (sales@topsuppliesonline.com,
 * when it was forwarded) or by the address on the inbound subdomain (sales@reply.topsuppliesonline.com).
 * An exact public address wins over an alias match.
 */
export function matchMailbox(
  recipients: string[],
  boxes: Mailbox[],
  domains: string[] = [DEFAULT_INBOUND_DOMAIN, DEFAULT_MAILBOX_DOMAIN],
): string | null {
  const list = recipients.map((r) => r.trim().toLowerCase());
  for (const r of list) {
    const exact = boxes.find((b) => b.address === r);
    if (exact) return exact.id;
  }
  for (const r of list) {
    const at = r.lastIndexOf("@");
    if (at < 1 || !domains.includes(r.slice(at + 1))) continue;
    const alias = boxes.find((b) => b.inbound_local === r.slice(0, at));
    if (alias) return alias.id;
  }
  return null;
}

/** Sender settings for one mailbox: mail goes out from its address and answers come back to its inbound address. */
export function senderFor(box: Mailbox, base: SenderConfig): SenderConfig {
  const domain = base.replyToEmail.split("@")[1] || DEFAULT_INBOUND_DOMAIN;
  return { senderName: base.senderName, senderEmail: box.address, replyToEmail: `${box.inbound_local}@${domain}` };
}

const LOCAL_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;

export function validateMailboxInput(
  body: unknown,
  domain: string = DEFAULT_MAILBOX_DOMAIN,
): { ok: true; name: string; local: string; address: string } | { ok: false; error: string } {
  if (!isObj(body)) return { ok: false, error: "Invalid request" };
  // deno-lint-ignore no-control-regex
  const name = typeof body.name === "string" ? body.name.replace(/[\u0000-\u001f]+/g, " ").trim() : "";
  const local = typeof body.local === "string" ? body.local.trim().toLowerCase() : "";
  if (!name) return { ok: false, error: "Give the mailbox a name" };
  if (name.length > 60) return { ok: false, error: "The name is too long (max 60 characters)" };
  if (!LOCAL_RE.test(local) || local.endsWith(".") || local.includes("..")) {
    return { ok: false, error: "The address can only use letters, digits, dot, dash and underscore (for example: sales)" };
  }
  return { ok: true, name, local, address: `${local}@${domain}` };
}

// ---------------------------------------------------------------------------
// Storing inbound mail

export type EmailRow = {
  direction: "in" | "out";
  thread_key: string;
  message_id: string | null;
  in_reply_to: string | null;
  brevo_uuid: string | null;
  from_name: string;
  from_email: string;
  reply_to: string | null;
  to_email: string;
  subject: string;
  subject_norm: string;
  body_text: string;
  body_html: string | null;
  attachments: Attachment[];
  spam_score: number | null;
  is_read: boolean;
  received_at: string;
  mailbox_id: string | null;
  cc_list: string;
};

/** The few database operations the inbox needs. The Edge Functions implement it with supabase-js. */
export interface InboxDb {
  threadByMessageIds(ids: string[]): Promise<string | null>;
  threadBySubject(counterpart: string, subjectNorm: string, sinceIso: string): Promise<string | null>;
  insert(row: EmailRow): Promise<"inserted" | "duplicate">;
  unarchive(threadKey: string): Promise<void>;
  mailboxes(): Promise<Mailbox[]>;
}

const THREAD_WINDOW_DAYS = 60;

export async function processInbound(
  mails: InboundMail[],
  db: InboxDb,
  now: Date = new Date(),
): Promise<{ inserted: number; duplicates: number }> {
  let inserted = 0;
  let duplicates = 0;
  const boxes = await db.mailboxes();
  const since = new Date(now.getTime() - THREAD_WINDOW_DAYS * 86_400_000).toISOString();

  for (const m of mails) {
    const subjectNorm = normalizeSubject(m.subject);
    const ids = [m.inReplyTo, ...m.references].filter((x): x is string => x !== null);

    let threadKey = ids.length ? await db.threadByMessageIds(ids) : null;
    // No usable Message-ID chain: same sender and same subject (without Re:) in the last 60 days.
    if (!threadKey && subjectNorm) threadKey = await db.threadBySubject(m.from.email, subjectNorm, since);
    const isNewThread = !threadKey;
    threadKey = threadKey ?? crypto.randomUUID();

    const result = await db.insert({
      direction: "in",
      thread_key: threadKey,
      message_id: m.messageId,
      in_reply_to: m.inReplyTo,
      brevo_uuid: m.brevoUuid,
      from_name: m.from.name,
      from_email: m.from.email,
      reply_to: m.replyTo && m.replyTo.email !== m.from.email ? m.replyTo.email : null,
      to_email: m.to[0]?.email ?? "",
      subject: m.subject,
      subject_norm: subjectNorm,
      body_text: m.bodyText,
      body_html: m.bodyHtml,
      attachments: m.attachments,
      spam_score: m.spamScore,
      is_read: false,
      received_at: m.sentAt && new Date(m.sentAt) <= now ? m.sentAt : now.toISOString(),
      mailbox_id: matchMailbox(m.recipients, boxes),
      cc_list: m.cc.map((a) => a.email).join(", "),
    });

    if (result === "duplicate") {
      duplicates++;
      continue;
    }
    inserted++;
    // A new message in an archived conversation brings it back to the inbox.
    if (!isNewThread) await db.unarchive(threadKey);
  }
  return { inserted, duplicates };
}

// ---------------------------------------------------------------------------
// Replying

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const MAX_REPLY_CHARS = 20_000;

export type Extras = { cc: string[]; bcc: string[]; attachments: { name: string; content: string }[] };
export const MAX_ATTACH_BYTES = 3_000_000;

function addressList(v: unknown): string[] | null {
  const parts = Array.isArray(v) ? v : typeof v === "string" ? v.split(/[,;\s]+/) : v === undefined || v === null ? [] : null;
  if (parts === null) return null;
  const out: string[] = [];
  for (const p of parts) {
    if (typeof p !== "string") return null;
    const e = p.trim().toLowerCase();
    if (!e) continue;
    if (!isEmail(e)) return null;
    if (!out.includes(e)) out.push(e);
  }
  return out.length > 10 ? null : out;
}

/** Cc, Bcc and attached files of an outgoing message (all optional). */
export function validateExtras(body: Obj): { ok: true; extras: Extras } | { ok: false; error: string } {
  const cc = addressList(body.cc);
  const bcc = addressList(body.bcc);
  if (cc === null) return { ok: false, error: "Check the Cc addresses (valid emails, 10 at most)" };
  if (bcc === null) return { ok: false, error: "Check the Bcc addresses (valid emails, 10 at most)" };
  const attachments: { name: string; content: string }[] = [];
  const raw = body.attachments;
  if (raw !== undefined && raw !== null) {
    if (!Array.isArray(raw) || raw.length > 5) return { ok: false, error: "You can attach 5 files at most" };
    let bytes = 0;
    for (const a of raw) {
      if (!isObj(a) || typeof a.content !== "string" || !/^[A-Za-z0-9+/]+={0,2}$/.test(a.content)) return { ok: false, error: "An attached file could not be read" };
      bytes += Math.floor(a.content.length * 3 / 4);
      attachments.push({ name: safeFilename(a.name), content: a.content });
    }
    if (bytes > MAX_ATTACH_BYTES) return { ok: false, error: "The attached files are too big (3 MB in total at most)" };
  }
  return { ok: true, extras: { cc: cc.filter((x) => !bcc.includes(x)), bcc, attachments } };
}

/** Adds Cc, Bcc and attachments to a Brevo message. */
export function applyExtras(payload: Record<string, unknown>, e: Extras): Record<string, unknown> {
  if (e.cc.length) payload.cc = e.cc.map((email) => ({ email }));
  if (e.bcc.length) payload.bcc = e.bcc.map((email) => ({ email }));
  if (e.attachments.length) payload.attachment = e.attachments;
  return payload;
}

export function validateReplyInput(
  body: unknown,
): { ok: true; replyToId: string; text: string; extras: Extras } | { ok: false; error: string } {
  if (!isObj(body)) return { ok: false, error: "Invalid request" };
  const id = body.reply_to_id;
  const text = typeof body.text === "string" ? body.text.replaceAll("\u0000", "").trim() : "";
  if (typeof id !== "string" || !UUID_RE.test(id)) return { ok: false, error: "Missing message to reply to" };
  if (!text) return { ok: false, error: "The reply is empty" };
  if (text.length > MAX_REPLY_CHARS) return { ok: false, error: `The reply is too long (max ${MAX_REPLY_CHARS} characters)` };
  const x = validateExtras(body);
  if (!x.ok) return x;
  return { ok: true, replyToId: id, text, extras: x.extras };
}

export function replySubject(subject: string): string {
  const s = subject.trim();
  if (/^(re|aw|sv|rv)\s*:/i.test(s)) return s;
  return `Re: ${s || "(no subject)"}`;
}

export function escapeHtml(s: string): string {
  return s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#39;");
}

export function textToHtml(text: string): string {
  return `<div style="white-space:pre-wrap;font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.5">${escapeHtml(text)}</div>`;
}

export type OriginalEmail = {
  direction: "in" | "out";
  from_name: string | null;
  from_email: string;
  reply_to: string | null;
  to_email: string;
  subject: string;
  message_id: string | null;
  thread_key: string;
};

export type SenderConfig = { senderName: string; senderEmail: string; replyToEmail: string };

/** Body for Brevo's POST /v3/smtp/email, plus the recipient for our own records. */
export function buildReply(orig: OriginalEmail, text: string, cfg: SenderConfig, extraRefs: string[] = []) {
  const toEmail = orig.direction === "in" ? orig.reply_to || orig.from_email : orig.to_email;
  const toName = orig.direction === "in" ? orig.from_name || "" : "";
  const subject = replySubject(orig.subject);
  const refs = [...extraRefs, ...(orig.message_id ? [orig.message_id] : [])];

  const payload: Record<string, unknown> = {
    sender: { name: cfg.senderName, email: cfg.senderEmail },
    to: [toName ? { email: toEmail, name: toName } : { email: toEmail }],
    replyTo: { email: cfg.replyToEmail, name: cfg.senderName },
    subject,
    textContent: text,
    htmlContent: textToHtml(text),
    tags: ["admin-reply"],
  };
  if (orig.message_id) {
    payload.headers = {
      "In-Reply-To": `<${orig.message_id}>`,
      "References": refs.map((r) => `<${r}>`).join(" "),
    };
  }
  return { payload, toEmail, subject };
}

// ---------------------------------------------------------------------------
// Writing a new email (not a reply)

export function validateComposeInput(
  body: unknown,
): { ok: true; to: string; subject: string; text: string; mailboxId: string | null; extras: Extras } | { ok: false; error: string } {
  if (!isObj(body)) return { ok: false, error: "Invalid request" };
  const to = typeof body.to === "string" ? body.to.trim().toLowerCase() : "";
  // Line breaks are removed so a subject can never smuggle in extra mail headers.
  const subject = typeof body.subject === "string" ? body.subject.replace(/[\r\n\u0000]+/g, " ").trim() : "";
  const text = typeof body.text === "string" ? body.text.replaceAll("\u0000", "").trim() : "";
  if (!isEmail(to) || /[,;]/.test(to)) return { ok: false, error: "Enter one valid email address" };
  if (!subject) return { ok: false, error: "Add a subject" };
  if (subject.length > 200) return { ok: false, error: "The subject is too long (max 200 characters)" };
  if (!text) return { ok: false, error: "The message is empty" };
  if (text.length > MAX_REPLY_CHARS) return { ok: false, error: `The message is too long (max ${MAX_REPLY_CHARS} characters)` };
  const mailboxId = body.mailbox_id === undefined || body.mailbox_id === null || body.mailbox_id === "" ? null : body.mailbox_id;
  if (mailboxId !== null && (typeof mailboxId !== "string" || !UUID_RE.test(mailboxId))) return { ok: false, error: "Unknown mailbox" };
  const x = validateExtras(body);
  if (!x.ok) return x;
  return { ok: true, to, subject, text, mailboxId, extras: x.extras };
}

/** Body for Brevo's POST /v3/smtp/email for a brand new message. */
export function buildNewMessage(to: string, subject: string, text: string, cfg: SenderConfig): Record<string, unknown> {
  return {
    sender: { name: cfg.senderName, email: cfg.senderEmail },
    to: [{ email: to }],
    replyTo: { email: cfg.replyToEmail, name: cfg.senderName },
    subject,
    textContent: text,
    htmlContent: textToHtml(text),
    tags: ["admin-new"],
  };
}

// ---------------------------------------------------------------------------
// Attachments

/** A file name that is safe to offer for download. */
export function safeFilename(name: unknown): string {
  const base = typeof name === "string" ? name : "";
  // deno-lint-ignore no-control-regex
  const cleaned = base.replace(/[\\/:*?"<>|\u0000-\u001f]/g, "_").replace(/^\.+/, "").trim().slice(0, 120);
  return cleaned || "attachment";
}

/** The stored attachment at `index`, if it has a download token. */
export function pickAttachment(attachments: unknown, index: unknown): Attachment | null {
  if (!Array.isArray(attachments) || typeof index !== "number" || !Number.isInteger(index)) return null;
  const a = attachments[index];
  if (!isObj(a) || typeof a.token !== "string" || !a.token) return null;
  return {
    name: safeFilename(a.name),
    type: typeof a.type === "string" ? a.type : "application/octet-stream",
    size: Number(a.size) || 0,
    token: a.token,
  };
}
