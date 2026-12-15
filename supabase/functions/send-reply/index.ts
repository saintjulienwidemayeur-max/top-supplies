// Sends an email from the admin inbox through Brevo and saves a copy in public.emails.
// Two kinds of request (both need a signed-in admin):
//   reply:  { reply_to_id: "<uuid of a message>", text: "..." }
//   new:    { to: "someone@example.com", subject: "...", text: "...", mailbox_id: "<uuid, optional>" }
// Mail goes out from the chosen mailbox (public.mailboxes, e.g. sales@topsuppliesonline.com). A reply uses the
// mailbox the original message came to.
//
// Called from admin.html with the signed-in admin's session (verify_jwt stays on). The function also
// checks that the user is listed in public.admins.
//
// Secrets to set (see supabase/README.md):
//   BREVO_API_KEY   Brevo API key (never put it in the website)
// Optional (the defaults below are the ones for this site):
//   SENDER_EMAIL    address mail is sent from, a sender verified in Brevo.
//                   Default: info@topsuppliesonline.com
//   SENDER_NAME     default "TOP Supplies & Infrastructures"
//   REPLY_TO_EMAIL  address on the Brevo inbound subdomain, so the customer's answer comes back
//                   into the inbox. Default: inbox@reply.topsuppliesonline.com

import { createClient } from "npm:@supabase/supabase-js@2";
import {
  applyExtras,
  buildNewMessage,
  buildReply,
  isEmail,
  normalizeSubject,
  normId,
  type Mailbox,
  type OriginalEmail,
  senderFor,
  validateComposeInput,
  validateReplyInput,
} from "../_shared/mail.ts";

let corsHeaders: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};
try {
  // Keeps the allowed headers in step with the version of supabase-js the website uses.
  const mod = await import("npm:@supabase/supabase-js@2/cors");
  corsHeaders = { ...mod.corsHeaders };
} catch { /* the fallback above is enough */ }
corsHeaders["Access-Control-Allow-Methods"] = "POST, OPTIONS";

function secretKey(): string {
  const json = Deno.env.get("SUPABASE_SECRET_KEYS");
  if (json) {
    try {
      const key = JSON.parse(json).default;
      if (key) return key;
    } catch { /* fall through to the legacy key */ }
  }
  return Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
}

const supabase = createClient(Deno.env.get("SUPABASE_URL")!, secretKey(), {
  auth: { persistSession: false, autoRefreshToken: false },
});

const PUBLISHABLE = Deno.env.get("SUPABASE_ANON_KEY") || "sb_publishable_l6MOrELJgKvjxJJEpuLzLA_XBnDP-wD";

/** Is this caller an admin? Uses the caller's own session (is_admin()), so it does not depend on the server key. */
async function callerIsAdmin(jwt: string, userId: string): Promise<boolean> {
  const asUser = createClient(Deno.env.get("SUPABASE_URL")!, PUBLISHABLE, {
    global: { headers: { Authorization: `Bearer ${jwt}` } },
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const viaUser = await asUser.rpc("is_admin");
  if (viaUser.error) console.error("is_admin rpc failed", viaUser.error.message);
  if (viaUser.data === true) return true;
  const { data, error } = await supabase.from("admins").select("user_id").eq("user_id", userId).maybeSingle();
  if (error) console.error("admins lookup failed", error.message, "key kind:", secretKey().slice(0, 9));
  return !!data;
}

const reply = (status: number, body: Record<string, unknown>) =>
  new Response(JSON.stringify(body), { status, headers: { ...corsHeaders, "Content-Type": "application/json" } });

/** Sends one message through Brevo. */
async function sendViaBrevo(apiKey: string, payload: Record<string, unknown>): Promise<{ ok: true; messageId: string | null } | { ok: false; status: number; error: string }> {
  let res: Response;
  try {
    res = await fetch("https://api.brevo.com/v3/smtp/email", {
      method: "POST",
      headers: { "api-key": apiKey, "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(20_000),
    });
  } catch (e) {
    console.error("brevo request failed", e);
    return { ok: false, status: 502, error: "Could not reach Brevo, nothing was sent. Try again." };
  }
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    console.error("brevo error", res.status, JSON.stringify(body));
    const hint = typeof body?.message === "string" ? `: ${body.message}` : "";
    return { ok: false, status: 502, error: `Brevo refused the message${hint}` };
  }
  return { ok: true, messageId: normId(body?.messageId) };
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return reply(405, { error: "Method not allowed" });

  // Who is calling, and are they an admin?
  const jwt = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "");
  const { data: userData, error: userError } = await supabase.auth.getUser(jwt);
  if (userError || !userData?.user) return reply(401, { error: "Please sign in again" });
  if (!(await callerIsAdmin(jwt, userData.user.id))) return reply(403, { error: "This account is not allowed to send mail" });

  // What are they sending?
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return reply(400, { error: "Invalid request" });
  }

  const apiKey = Deno.env.get("BREVO_API_KEY") ?? "";
  const senderEmail = (Deno.env.get("SENDER_EMAIL") || "info@topsuppliesonline.com").trim().toLowerCase();
  if (!apiKey || !isEmail(senderEmail)) {
    return reply(500, { error: "Email sending is not set up yet (BREVO_API_KEY is missing)" });
  }
  const replyToEmail = (Deno.env.get("REPLY_TO_EMAIL") || "inbox@reply.topsuppliesonline.com").trim().toLowerCase();
  const cfg = {
    senderName: Deno.env.get("SENDER_NAME") || "TOP Supplies & Infrastructures",
    senderEmail,
    replyToEmail: isEmail(replyToEmail) ? replyToEmail : senderEmail,
  };

  async function mailboxById(id: string | null | undefined): Promise<Mailbox | null> {
    if (!id) return null;
    const { data } = await supabase.from("mailboxes").select("id, name, address, inbound_local").eq("id", id).eq("active", true).maybeSingle();
    return (data as Mailbox | null) ?? null;
  }

  const asObject = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
  const isNewMessage = asObject.reply_to_id === undefined && asObject.to !== undefined;

  // ---- A new email -------------------------------------------------------
  if (isNewMessage) {
    const input = validateComposeInput(body);
    if (!input.ok) return reply(400, { error: input.error });

    const box = await mailboxById(input.mailboxId);
    if (input.mailboxId && !box) return reply(400, { error: "That mailbox does not exist or is switched off" });
    const from = box ? senderFor(box, cfg) : cfg;

    const sent = await sendViaBrevo(apiKey, applyExtras(buildNewMessage(input.to, input.subject, input.text, from), input.extras));
    if (!sent.ok) return reply(sent.status, { error: sent.error });

    const threadKey = crypto.randomUUID();
    const { data: saved, error: saveError } = await supabase
      .from("emails")
      .insert({
        direction: "out",
        thread_key: threadKey,
        message_id: sent.messageId,
        mailbox_id: box?.id ?? null,
        from_name: from.senderName,
        from_email: from.senderEmail,
        to_email: input.to,
        cc_list: input.extras.cc.join(", "),
        attachments: input.extras.attachments.map((a) => ({ name: a.name, type: "", size: Math.floor(a.content.length * 3 / 4), token: null })),
        subject: input.subject,
        subject_norm: normalizeSubject(input.subject),
        body_text: input.text,
        is_read: true,
        received_at: new Date().toISOString(),
      })
      .select("id")
      .maybeSingle();
    if (saveError) console.error("saving the sent copy failed", saveError);

    return reply(200, {
      ok: true,
      id: saved?.id ?? null,
      thread_key: saveError ? null : threadKey,
      warning: saveError ? "Sent, but the copy could not be saved" : undefined,
    });
  }

  // ---- A reply -----------------------------------------------------------
  const input = validateReplyInput(body);
  if (!input.ok) return reply(400, { error: input.error });

  const { data: orig, error: origError } = await supabase
    .from("emails")
    .select("direction, from_name, from_email, reply_to, to_email, subject, message_id, thread_key, mailbox_id")
    .eq("id", input.replyToId)
    .maybeSingle();
  if (origError) return reply(500, { error: "Could not read the original message" });
  if (!orig) return reply(404, { error: "Message not found" });

  const origBox = await mailboxById((orig as { mailbox_id?: string | null }).mailbox_id);
  const from = origBox ? senderFor(origBox, cfg) : cfg;
  const { payload, toEmail, subject } = buildReply(orig as OriginalEmail, input.text, from);
  if (!isEmail(toEmail)) return reply(422, { error: "This message has no valid address to reply to" });

  const sent = await sendViaBrevo(apiKey, applyExtras(payload, input.extras));
  if (!sent.ok) return reply(sent.status, { error: sent.error });

  // Keep a copy. If this fails the mail was still sent, so do not return an error (a retry would send it twice).
  const { data: saved, error: saveError } = await supabase
    .from("emails")
    .insert({
      direction: "out",
      thread_key: (orig as OriginalEmail).thread_key,
      message_id: sent.messageId,
      in_reply_to: (orig as OriginalEmail).message_id,
      mailbox_id: origBox?.id ?? null,
      from_name: from.senderName,
      from_email: from.senderEmail,
      to_email: toEmail,
      cc_list: input.extras.cc.join(", "),
      attachments: input.extras.attachments.map((a) => ({ name: a.name, type: "", size: Math.floor(a.content.length * 3 / 4), token: null })),
      subject,
      subject_norm: normalizeSubject(subject),
      body_text: input.text,
      is_read: true,
      received_at: new Date().toISOString(),
    })
    .select("id")
    .maybeSingle();
  if (saveError) console.error("saving the sent copy failed", saveError);

  await supabase.from("emails").update({ is_read: true }).eq("thread_key", (orig as OriginalEmail).thread_key).eq("is_read", false);

  return reply(200, { ok: true, id: saved?.id ?? null, warning: saveError ? "Sent, but the copy could not be saved" : undefined });
});
