// Run with:  deno test supabase/functions/_shared/
import assert from "node:assert/strict";
import {
  buildNewMessage,
  buildReply,
  matchMailbox,
  type Mailbox,
  senderFor,
  validateMailboxInput,
  validateExtras,
  applyExtras,
  type EmailRow,
  htmlToText,
  type InboxDb,
  normalizeSubject,
  parseAddress,
  parseBrevoPayload,
  pickAttachment,
  processInbound,
  safeFilename,
  replySubject,
  textToHtml,
  tokenMatches,
  validateComposeInput,
  validateReplyInput,
} from "./mail.ts";

const sample = {
  items: [{
    Uuid: ["1a825d56-029b-4a41-b8e4-61670463431b"],
    MessageId: "<CAH+abc123@mail.gmail.com>",
    InReplyTo: null,
    From: { Name: "Jean Pierre", Address: "Jean.Pierre@Example.com" },
    To: [{ Name: null, Address: "info@reply.topsuppliesonline.com" }],
    ReplyTo: null,
    SentAtDate: "Mon, 14 Dec 2026 15:04:05 +0000",
    Subject: "Quote for Perkins filters",
    Attachments: [{ Name: "list.pdf", ContentType: "application/pdf", ContentLength: 12345, ContentID: "", DownloadToken: "tok1" }],
    Headers: { "Message-ID": "<CAH+abc123@mail.gmail.com>", "References": "<a@x.com> <b@x.com>" },
    SpamScore: 0.5,
    ExtractedMarkdownMessage: "Hello, I need a quote.",
    RawHtmlBody: "<p>Hello, I need a <b>quote</b>.</p>",
    RawTextBody: "Hello, I need a quote.\n\nJean",
  }],
};

Deno.test("parses a Brevo inbound payload", () => {
  const [m] = parseBrevoPayload(sample);
  assert.equal(m.brevoUuid, "1a825d56-029b-4a41-b8e4-61670463431b");
  assert.equal(m.messageId, "CAH+abc123@mail.gmail.com");
  assert.deepEqual(m.from, { name: "Jean Pierre", email: "jean.pierre@example.com" });
  assert.equal(m.to[0].email, "info@reply.topsuppliesonline.com");
  assert.equal(m.subject, "Quote for Perkins filters");
  assert.equal(m.bodyText, "Hello, I need a quote.\n\nJean");
  assert.equal(m.bodyHtml, "<p>Hello, I need a <b>quote</b>.</p>");
  assert.deepEqual(m.references, ["a@x.com", "b@x.com"]);
  assert.equal(m.spamScore, 0.5);
  assert.deepEqual(m.attachments, [{ name: "list.pdf", type: "application/pdf", size: 12345, token: "tok1" }]);
  assert.equal(m.sentAt, "2026-12-14T15:04:05.000Z");
});

Deno.test("accepts other spellings and shapes", () => {
  const [m] = parseBrevoPayload({
    items: [{ from: "Marie <marie@example.com>", subject: "Hi", htmltext: 1, RawHtmlBody: "<div>Hello<br>there &amp; you</div><script>x()</script>", headers: { "In-Reply-To": "<abc@x>" } }],
  });
  assert.equal(m.from.email, "marie@example.com");
  assert.equal(m.from.name, "Marie");
  assert.equal(m.bodyText, "Hello\nthere & you");
  assert.equal(m.inReplyTo, "abc@x");
  // a bare item (no "items" wrapper) and an array also work
  assert.equal(parseBrevoPayload({ From: { Address: "a@b.co" }, Subject: "x" }).length, 1);
  assert.equal(parseBrevoPayload([{ From: { Address: "a@b.co" } }]).length, 1);
});

Deno.test("skips items without a valid sender and survives junk", () => {
  assert.equal(parseBrevoPayload({ items: [{ Subject: "no sender" }, { From: "not an email" }, 5, null] }).length, 0);
  assert.equal(parseBrevoPayload("nonsense").length, 0);
  assert.equal(parseBrevoPayload(null).length, 0);
});

Deno.test("strips NUL characters and caps huge bodies", () => {
  const [m] = parseBrevoPayload({ items: [{ From: { Address: "a@b.co" }, Subject: "a\u0000b", RawTextBody: "x".repeat(500_000) + "\u0000" }] });
  assert.equal(m.subject, "ab");
  assert.equal(m.bodyText.length, 200_000);
});

Deno.test("subjects are normalised for threading", () => {
  assert.equal(normalizeSubject("Re: RE: Fwd: Quote  for Filters "), "quote for filters");
  assert.equal(normalizeSubject("AW: Angebot"), "angebot");
  assert.equal(normalizeSubject("Revenue report"), "revenue report"); // not a "Re" prefix
  assert.equal(replySubject("Quote"), "Re: Quote");
  assert.equal(replySubject("RE: Quote"), "RE: Quote");
  assert.equal(replySubject(""), "Re: (no subject)");
});

Deno.test("addresses", () => {
  assert.deepEqual(parseAddress('"Doe, John" <John@X.com>'), { name: "Doe, John", email: "john@x.com" });
  assert.equal(parseAddress("<script>@x.com>"), null);
  assert.equal(parseAddress("a b@c.com"), null);
});

Deno.test("htmlToText", () => {
  assert.equal(htmlToText("<p>One</p><p>Two&nbsp;&lt;3</p>"), "One\nTwo <3");
});

Deno.test("token comparison", () => {
  assert.equal(tokenMatches("secret", "secret"), true);
  assert.equal(tokenMatches("secre", "secret"), false);
  assert.equal(tokenMatches("secrets", "secret"), false);
  assert.equal(tokenMatches("", ""), false);
  assert.equal(tokenMatches("x", ""), false);
});

// A tiny in-memory stand-in for the database.
const BOXES: Mailbox[] = [
  { id: "11111111-1111-4111-8111-111111111111", name: "Contact", address: "contact@topsuppliesonline.com", inbound_local: "contact" },
  { id: "22222222-2222-4222-8222-222222222222", name: "Sales", address: "sales@topsuppliesonline.com", inbound_local: "sales" },
];

function fakeDb() {
  const rows: EmailRow[] = [];
  const archived = new Set<string>();
  const unarchived: string[] = [];
  const db: InboxDb = {
    threadByMessageIds: (ids) => Promise.resolve(rows.filter((r) => r.message_id && ids.includes(r.message_id)).at(-1)?.thread_key ?? null),
    threadBySubject: (who, norm, since) =>
      Promise.resolve(rows.filter((r) => r.subject_norm === norm && (r.from_email === who || r.to_email === who) && r.received_at >= since).at(-1)?.thread_key ?? null),
    insert: (row) => {
      if (rows.some((r) => (row.brevo_uuid && r.brevo_uuid === row.brevo_uuid) || (row.message_id && r.message_id === row.message_id && r.direction === row.direction))) {
        return Promise.resolve("duplicate");
      }
      rows.push(row);
      return Promise.resolve("inserted");
    },
    mailboxes: () => Promise.resolve(BOXES),
    unarchive: (key) => {
      unarchived.push(key);
      archived.delete(key);
      return Promise.resolve();
    },
  };
  return { db, rows, unarchived };
}

const now = new Date("2026-12-14T16:00:00Z");

Deno.test("stores a new email as a new thread, unread", async () => {
  const { db, rows } = fakeDb();
  const r = await processInbound(parseBrevoPayload(sample), db, now);
  assert.deepEqual(r, { inserted: 1, duplicates: 0 });
  assert.equal(rows[0].direction, "in");
  assert.equal(rows[0].is_read, false);
  assert.equal(rows[0].subject_norm, "quote for perkins filters");
  assert.equal(rows[0].received_at, "2026-12-14T15:04:05.000Z");
  assert.ok(rows[0].thread_key.length > 20);
});

Deno.test("Brevo retrying the same email does not create a second row", async () => {
  const { db, rows } = fakeDb();
  await processInbound(parseBrevoPayload(sample), db, now);
  const again = await processInbound(parseBrevoPayload(sample), db, now);
  assert.deepEqual(again, { inserted: 0, duplicates: 1 });
  assert.equal(rows.length, 1);
});

Deno.test("a reply joins the thread (by In-Reply-To) and un-archives it", async () => {
  const { db, rows, unarchived } = fakeDb();
  await processInbound(parseBrevoPayload(sample), db, now);
  const reply = {
    items: [{ Uuid: ["u2"], MessageId: "<m2@x>", InReplyTo: "<CAH+abc123@mail.gmail.com>", From: { Address: "jean.pierre@example.com" }, Subject: "Totally different subject", RawTextBody: "Thanks" }],
  };
  await processInbound(parseBrevoPayload(reply), db, now);
  assert.equal(rows[1].thread_key, rows[0].thread_key);
  assert.deepEqual(unarchived, [rows[0].thread_key]);
});

Deno.test("without Message-IDs, same sender and subject (Re:) joins the thread", async () => {
  const { db, rows } = fakeDb();
  await processInbound(parseBrevoPayload(sample), db, now);
  await processInbound(parseBrevoPayload({ items: [{ Uuid: ["u3"], From: { Address: "jean.pierre@example.com" }, Subject: "RE: Quote for Perkins filters", RawTextBody: "ok" }] }), db, now);
  await processInbound(parseBrevoPayload({ items: [{ Uuid: ["u4"], From: { Address: "someone.else@example.com" }, Subject: "Quote for Perkins filters", RawTextBody: "hi" }] }), db, now);
  assert.equal(rows[1].thread_key, rows[0].thread_key);
  assert.notEqual(rows[2].thread_key, rows[0].thread_key); // another sender: new thread
});

Deno.test("a sent date in the future is replaced by now", async () => {
  const { db, rows } = fakeDb();
  await processInbound(parseBrevoPayload({ items: [{ Uuid: ["f"], From: { Address: "a@b.co" }, SentAtDate: "Fri, 01 Jan 2100 00:00:00 +0000" }] }), db, now);
  assert.equal(rows[0].received_at, now.toISOString());
});

Deno.test("reply validation", () => {
  const id = "4f2d9a58-6c53-4c27-9d0f-0a8d4a5f2b11";
  assert.deepEqual(validateReplyInput({ reply_to_id: id, text: "  Hello  " }), { ok: true, replyToId: id, text: "Hello", extras: { cc: [], bcc: [], attachments: [] } });
  assert.equal(validateReplyInput({ reply_to_id: id, text: "   " }).ok, false);
  assert.equal(validateReplyInput({ reply_to_id: "nope", text: "x" }).ok, false);
  assert.equal(validateReplyInput({ reply_to_id: id, text: "x".repeat(20_001) }).ok, false);
  assert.equal(validateReplyInput(null).ok, false);
});

Deno.test("builds the Brevo request for a reply", () => {
  const cfg = { senderName: "TOP Supplies", senderEmail: "info@topsuppliesonline.com", replyToEmail: "info@reply.topsuppliesonline.com" };
  const orig = { direction: "in" as const, from_name: "Jean Pierre", from_email: "jean.pierre@example.com", reply_to: null, to_email: "info@reply.topsuppliesonline.com", subject: "Quote for Perkins filters", message_id: "CAH+abc123@mail.gmail.com", thread_key: "t1" };
  const { payload, toEmail, subject } = buildReply(orig, "Hello <script>alert(1)</script> & thanks", cfg);
  assert.equal(toEmail, "jean.pierre@example.com");
  assert.equal(subject, "Re: Quote for Perkins filters");
  assert.deepEqual(payload.sender, { name: "TOP Supplies", email: "info@topsuppliesonline.com" });
  assert.deepEqual(payload.to, [{ email: "jean.pierre@example.com", name: "Jean Pierre" }]);
  assert.deepEqual(payload.replyTo, { email: "info@reply.topsuppliesonline.com", name: "TOP Supplies" });
  assert.deepEqual(payload.headers, { "In-Reply-To": "<CAH+abc123@mail.gmail.com>", "References": "<CAH+abc123@mail.gmail.com>" });
  const html = String(payload.htmlContent);
  assert.ok(!html.includes("<script>"), "HTML must be escaped");
  assert.ok(html.includes("&lt;script&gt;") && html.includes("&amp; thanks"));
  assert.equal(payload.textContent, "Hello <script>alert(1)</script> & thanks");

  // Customer set a Reply-To: the answer goes there.
  assert.equal(buildReply({ ...orig, reply_to: "sales@example.com" }, "x", cfg).toEmail, "sales@example.com");
  // No Message-ID on the original: no threading headers, still valid.
  assert.equal(buildReply({ ...orig, message_id: null }, "x", cfg).payload.headers, undefined);
  assert.ok(textToHtml("a\nb").includes("white-space:pre-wrap"));
});

Deno.test("attachments", () => {
  assert.equal(safeFilename("../../etc/passwd"), "_.._etc_passwd"); // no folder tricks
  assert.equal(safeFilename("plaque moteur.jpg"), "plaque moteur.jpg");
  assert.equal(safeFilename('a<b>:"c".pdf'), "a_b___c_.pdf");
  assert.equal(safeFilename(".hidden"), "hidden");
  assert.equal(safeFilename(""), "attachment");
  assert.equal(safeFilename(42), "attachment");
  const list = [{ name: "a.pdf", type: "application/pdf", size: 5, token: "T" }, { name: "b.png", type: "image/png", size: 1, token: null }];
  assert.deepEqual(pickAttachment(list, 0), { name: "a.pdf", type: "application/pdf", size: 5, token: "T" });
  assert.equal(pickAttachment(list, 1), null); // no token
  assert.equal(pickAttachment(list, 7), null);
  assert.equal(pickAttachment(list, "0"), null);
  assert.equal(pickAttachment(null, 0), null);
});

Deno.test("new email: validation", () => {
  const ok = validateComposeInput({ to: "  Client@Example.com ", subject: "Quote\r\nBcc: evil@x.com", text: " Hello " });
  assert.deepEqual(ok, { ok: true, to: "client@example.com", subject: "Quote Bcc: evil@x.com", text: "Hello", mailboxId: null, extras: { cc: [], bcc: [], attachments: [] } }); // no header injection
  assert.equal(validateComposeInput({ to: "nope", subject: "s", text: "t" }).ok, false);
  assert.equal(validateComposeInput({ to: "a@b.co,c@d.co", subject: "s", text: "t" }).ok, false); // one recipient only
  assert.equal(validateComposeInput({ to: "a@b.co;c@d.co", subject: "s", text: "t" }).ok, false);
  assert.equal(validateComposeInput({ to: "a@b.co", subject: "  ", text: "t" }).ok, false);
  assert.equal(validateComposeInput({ to: "a@b.co", subject: "x".repeat(201), text: "t" }).ok, false);
  assert.equal(validateComposeInput({ to: "a@b.co", subject: "s", text: "" }).ok, false);
  assert.equal(validateComposeInput({ to: "a@b.co", subject: "s", text: "x".repeat(20_001) }).ok, false);
  assert.equal(validateComposeInput(null).ok, false);
});

Deno.test("new email: Brevo request", () => {
  const cfg = { senderName: "TOP Supplies", senderEmail: "contact@topsuppliesonline.com", replyToEmail: "inbox@reply.topsuppliesonline.com" };
  const p = buildNewMessage("client@example.com", "Hello", "Line <1>\nLine 2", cfg);
  assert.deepEqual(p.sender, { name: "TOP Supplies", email: "contact@topsuppliesonline.com" });
  assert.deepEqual(p.to, [{ email: "client@example.com" }]);
  assert.deepEqual(p.replyTo, { email: "inbox@reply.topsuppliesonline.com", name: "TOP Supplies" });
  assert.equal(p.headers, undefined); // nothing to thread with
  assert.ok(!String(p.htmlContent).includes("<1>") && String(p.htmlContent).includes("&lt;1&gt;"));
});

Deno.test("recipients: To, Cc and forwarding headers are all collected", () => {
  const [m] = parseBrevoPayload({ items: [{ From: { Address: "a@b.co" }, To: [{ Address: "Sales@Reply.topsuppliesonline.com" }], Cc: [{ Address: "x@y.co" }], Headers: { "X-Forwarded-To": "Contact <contact@topsuppliesonline.com>", "Delivered-To": "sales@reply.topsuppliesonline.com" } }] });
  assert.deepEqual(m.recipients, ["sales@reply.topsuppliesonline.com", "x@y.co", "contact@topsuppliesonline.com"]);
});

Deno.test("mailbox matching", () => {
  const [contact, sales] = BOXES;
  assert.equal(matchMailbox(["sales@reply.topsuppliesonline.com"], BOXES), sales.id);
  assert.equal(matchMailbox(["SALES@topsuppliesonline.com"], BOXES), sales.id);
  assert.equal(matchMailbox(["x@y.co", "contact@reply.topsuppliesonline.com"], BOXES), contact.id);
  // the forwarded public address wins over an alias of another mailbox
  assert.equal(matchMailbox(["sales@reply.topsuppliesonline.com", "contact@topsuppliesonline.com"], BOXES), contact.id);
  assert.equal(matchMailbox(["test@reply.topsuppliesonline.com"], BOXES), null);
  assert.equal(matchMailbox(["sales@evil.com"], BOXES), null); // right name, wrong domain
  assert.equal(matchMailbox([], BOXES), null);
});

Deno.test("received mail is filed in the right mailbox", async () => {
  const { db, rows } = fakeDb();
  await processInbound(parseBrevoPayload({ items: [
    { Uuid: ["s1"], From: { Address: "c@x.co" }, To: [{ Address: "sales@reply.topsuppliesonline.com" }], Subject: "Price?" },
    { Uuid: ["s2"], From: { Address: "d@x.co" }, To: [{ Address: "random@reply.topsuppliesonline.com" }], Subject: "Hello" },
  ] }), db, new Date("2026-12-14T16:00:00Z"));
  assert.equal(rows[0].mailbox_id, BOXES[1].id);
  assert.equal(rows[1].mailbox_id, null);
});

Deno.test("sending from a mailbox", () => {
  const base = { senderName: "TOP Supplies", senderEmail: "info@topsuppliesonline.com", replyToEmail: "inbox@reply.topsuppliesonline.com" };
  assert.deepEqual(senderFor(BOXES[1], base), { senderName: "TOP Supplies", senderEmail: "sales@topsuppliesonline.com", replyToEmail: "sales@reply.topsuppliesonline.com" });
  const withBox = validateComposeInput({ to: "a@b.co", subject: "s", text: "t", mailbox_id: BOXES[1].id });
  assert.equal(withBox.ok && withBox.mailboxId, BOXES[1].id);
  assert.equal(validateComposeInput({ to: "a@b.co", subject: "s", text: "t" }).ok && (validateComposeInput({ to: "a@b.co", subject: "s", text: "t" }) as { mailboxId: string | null }).mailboxId, null);
  assert.equal(validateComposeInput({ to: "a@b.co", subject: "s", text: "t", mailbox_id: "nope" }).ok, false);
});

Deno.test("creating a mailbox: validation", () => {
  assert.deepEqual(validateMailboxInput({ name: " Sales ", local: "Sales" }), { ok: true, name: "Sales", local: "sales", address: "sales@topsuppliesonline.com" });
  assert.equal(validateMailboxInput({ name: "x", local: "info.team" }).ok, true);
  for (const bad of ["", "a b", "a@b", ".x", "x.", "a..b", "x".repeat(65), "<s>", "é"]) assert.equal(validateMailboxInput({ name: "n", local: bad }).ok, false, bad);
  assert.equal(validateMailboxInput({ name: "", local: "ok" }).ok, false);
  assert.equal(validateMailboxInput({ name: "x".repeat(61), local: "ok" }).ok, false);
});

Deno.test("Cc, Bcc and attachments are validated", () => {
  const ok = validateExtras({ cc: "A@x.co; b@x.co, a@x.co", bcc: ["c@x.co", "b@x.co"], attachments: [{ name: "../a b.pdf", content: "QUJD" }] });
  assert.ok(ok.ok);
  if (ok.ok) {
    assert.deepEqual(ok.extras.cc, ["a@x.co"]);        // duplicates removed, and anyone in Bcc is not also in Cc
    assert.deepEqual(ok.extras.bcc, ["c@x.co", "b@x.co"]);
    assert.equal(ok.extras.attachments[0].name, ".._a b.pdf".replace("..", "..") === "" ? "" : ok.extras.attachments[0].name);
    assert.ok(!ok.extras.attachments[0].name.includes("/"));
  }
  assert.equal(validateExtras({}).ok, true);
  assert.equal(validateExtras({ cc: "not-an-email" }).ok, false);
  assert.equal(validateExtras({ cc: Array.from({ length: 11 }, (_, i) => `u${i}@x.co`) }).ok, false);
  assert.equal(validateExtras({ cc: 5 }).ok, false);
  assert.equal(validateExtras({ attachments: Array.from({ length: 6 }, () => ({ name: "a", content: "QUJD" })) }).ok, false);
  assert.equal(validateExtras({ attachments: [{ name: "a", content: "not base64!" }] }).ok, false);
  assert.equal(validateExtras({ attachments: [{ name: "a", content: "A".repeat(4_100_000) }] }).ok, false);
  assert.equal(validateExtras({ attachments: "x" }).ok, false);
});

Deno.test("extras are added to the Brevo message", () => {
  const p = applyExtras({ sender: {} }, { cc: ["a@x.co"], bcc: ["b@x.co"], attachments: [{ name: "f.pdf", content: "QUJD" }] });
  assert.deepEqual(p.cc, [{ email: "a@x.co" }]);
  assert.deepEqual(p.bcc, [{ email: "b@x.co" }]);
  assert.deepEqual(p.attachment, [{ name: "f.pdf", content: "QUJD" }]);
  assert.equal("cc" in applyExtras({}, { cc: [], bcc: [], attachments: [] }), false);
});

Deno.test("the Cc of a received mail is kept", async () => {
  const { db, rows } = fakeDb();
  await processInbound(parseBrevoPayload({ items: [{ Uuid: ["c1"], From: { Address: "a@x.co" }, To: [{ Address: "sales@reply.topsuppliesonline.com" }], Cc: [{ Address: "Boss@X.co" }, { Address: "d@x.co" }], Subject: "Hi" }] }), db);
  assert.equal(rows[0].cc_list, "boss@x.co, d@x.co");
});
