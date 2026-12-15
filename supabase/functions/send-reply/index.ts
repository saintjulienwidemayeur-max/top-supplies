// Sends a reply to an email in the admin inbox, through Brevo, and saves it in public.emails.
//
// Called from admin.html with the signed-in admin's session (verify_jwt stays on). The function also
// checks that the user is listed in public.admins.
//
// Secrets to set (see supabase/README.md):
//   BREVO_API_KEY   Brevo API key (never put it in the website)
// Optional (the defaults below are the ones for this site):
//   SENDER_EMAIL    address replies are sent from, on a domain verified in Brevo.
//                   Default: info@topsuppliesonline.com
//   SENDER_NAME     default "TOP Supplies & Infrastructures"
//   REPLY_TO_EMAIL  address on the Brevo inbound subdomain, so the customer's answer comes back
//                   into the inbox. Default: inbox@reply.topsuppliesonline.com

import { createClient } from "npm:@supabase/supabase-js@2";
import { buildReply, isEmail, normalizeSubject, normId, type OriginalEmail, validateReplyInput } from "../_shared/mail.ts";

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

const reply = (status: number, body: Record<string, unknown>) =>
  new Response(JSON.stringify(body), { status, headers: { ...corsHeaders, "Content-Type": "application/json" } });

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return reply(405, { error: "Method not allowed" });

  // Who is calling, and are they an admin?
  const jwt = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "");
  const { data: userData, error: userError } = await supabase.auth.getUser(jwt);
  if (userError || !userData?.user) return reply(401, { error: "Please sign in again" });
  const { data: adminRow } = await supabase.from("admins").select("user_id").eq("user_id", userData.user.id).maybeSingle();
  if (!adminRow) return reply(403, { error: "This account is not allowed to send mail" });

  // What are they sending?
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return reply(400, { error: "Invalid request" });
  }
  const input = validateReplyInput(body);
  if (!input.ok) return reply(400, { error: input.error });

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

  const { data: orig, error: origError } = await supabase
    .from("emails")
    .select("direction, from_name, from_email, reply_to, to_email, subject, message_id, thread_key")
    .eq("id", input.replyToId)
    .maybeSingle();
  if (origError) return reply(500, { error: "Could not read the original message" });
  if (!orig) return reply(404, { error: "Message not found" });

  const { payload, toEmail, subject } = buildReply(orig as OriginalEmail, input.text, cfg);
  if (!isEmail(toEmail)) return reply(422, { error: "This message has no valid address to reply to" });

  // Send through Brevo.
  let brevoRes: Response;
  try {
    brevoRes = await fetch("https://api.brevo.com/v3/smtp/email", {
      method: "POST",
      headers: { "api-key": apiKey, "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(20_000),
    });
  } catch (e) {
    console.error("brevo request failed", e);
    return reply(502, { error: "Could not reach Brevo, nothing was sent. Try again." });
  }
  const brevoBody = await brevoRes.json().catch(() => ({}));
  if (!brevoRes.ok) {
    console.error("brevo error", brevoRes.status, JSON.stringify(brevoBody));
    const hint = typeof brevoBody?.message === "string" ? `: ${brevoBody.message}` : "";
    return reply(502, { error: `Brevo refused the message${hint}` });
  }

  // Keep a copy. If this fails the mail was still sent, so do not return an error (a retry would send it twice).
  const now = new Date().toISOString();
  const { data: saved, error: saveError } = await supabase
    .from("emails")
    .insert({
      direction: "out",
      thread_key: (orig as OriginalEmail).thread_key,
      message_id: normId(brevoBody?.messageId),
      in_reply_to: (orig as OriginalEmail).message_id,
      from_name: cfg.senderName,
      from_email: cfg.senderEmail,
      to_email: toEmail,
      subject,
      subject_norm: normalizeSubject(subject),
      body_text: input.text,
      is_read: true,
      received_at: now,
    })
    .select("id")
    .maybeSingle();
  if (saveError) console.error("saving the sent copy failed", saveError);

  await supabase.from("emails").update({ is_read: true }).eq("thread_key", (orig as OriginalEmail).thread_key).eq("is_read", false);

  return reply(200, { ok: true, id: saved?.id ?? null, warning: saveError ? "Sent, but the copy could not be saved" : undefined });
});
