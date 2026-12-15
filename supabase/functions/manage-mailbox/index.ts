// Creates, renames or switches off a mailbox (an address such as sales@topsuppliesonline.com). Admin only.
//   { action: "create", name: "Sales", local: "sales" }
//   { action: "update", id: "<uuid>", name?: "...", active?: boolean }
// "create" also registers the address as a sender in Brevo (the domain is already authenticated there).
// Secret: BREVO_API_KEY. The domain defaults to topsuppliesonline.com (MAILBOX_DOMAIN to change it).

import { createClient } from "npm:@supabase/supabase-js@2";
import { DEFAULT_INBOUND_DOMAIN, validateMailboxInput } from "../_shared/mail.ts";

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

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return reply(405, { error: "Method not allowed" });

  const jwt = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "");
  const { data: userData, error: userError } = await supabase.auth.getUser(jwt);
  if (userError || !userData?.user) return reply(401, { error: "Please sign in again" });
  if (!(await callerIsAdmin(jwt, userData.user.id))) return reply(403, { error: "This account is not allowed to manage mailboxes" });

  let body: Record<string, unknown>;
  try {
    const parsed = await req.json();
    body = parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return reply(400, { error: "Invalid request" });
  }

  const domain = (Deno.env.get("MAILBOX_DOMAIN") || "topsuppliesonline.com").trim().toLowerCase();
  const inboundDomain = (Deno.env.get("REPLY_TO_EMAIL") || "").split("@")[1] || DEFAULT_INBOUND_DOMAIN;

  if (body.action === "update") {
    if (typeof body.id !== "string" || !UUID_RE.test(body.id)) return reply(400, { error: "Unknown mailbox" });
    const patch: Record<string, unknown> = {};
    if (typeof body.name === "string") {
      const name = body.name.trim();
      if (!name || name.length > 60) return reply(400, { error: "The name must be 1 to 60 characters" });
      patch.name = name;
    }
    if (typeof body.signature === "string") {
      const sig = body.signature.replaceAll("\u0000", "").trim();
      if (sig.length > 1000) return reply(400, { error: "The signature is too long (1000 characters at most)" });
      patch.signature = sig;
    }
    if (typeof body.active === "boolean") patch.active = body.active;
    if (!Object.keys(patch).length) return reply(400, { error: "Nothing to change" });
    const { error } = await supabase.from("mailboxes").update(patch).eq("id", body.id);
    if (error) return reply(500, { error: "Could not save the change" });
    return reply(200, { ok: true });
  }

  if (body.action !== "create") return reply(400, { error: "Invalid request" });

  const input = validateMailboxInput(body, domain);
  if (!input.ok) return reply(400, { error: input.error });

  const { data: taken } = await supabase.from("mailboxes").select("id").or(`address.eq.${input.address},inbound_local.eq.${input.local}`).limit(1);
  if (taken?.length) return reply(409, { error: "That address already exists" });

  // Register the sender in Brevo so mail can go out from it. An address that already exists there is fine.
  const apiKey = Deno.env.get("BREVO_API_KEY") ?? "";
  if (!apiKey) return reply(500, { error: "Email sending is not set up yet (BREVO_API_KEY is missing)" });
  let senderId: number | null = null;
  try {
    const headers = { "api-key": apiKey, "content-type": "application/json", accept: "application/json" };
    const res = await fetch("https://api.brevo.com/v3/senders", {
      method: "POST",
      headers,
      body: JSON.stringify({ name: input.name, email: input.address }),
      signal: AbortSignal.timeout(20_000),
    });
    const data = await res.json().catch(() => ({}));
    if (res.ok) senderId = typeof data?.id === "number" ? data.id : null;
    else if (res.status === 400 && /exist|already/i.test(String(data?.message ?? ""))) {
      const list = await fetch("https://api.brevo.com/v3/senders", { headers, signal: AbortSignal.timeout(20_000) }).then((r) => r.json()).catch(() => ({}));
      senderId = (list?.senders ?? []).find((s: { email?: string; id?: number }) => s.email?.toLowerCase() === input.address)?.id ?? null;
    } else {
      console.error("brevo sender error", res.status, JSON.stringify(data));
      return reply(502, { error: `Brevo refused the address${data?.message ? `: ${data.message}` : ""}` });
    }
  } catch (e) {
    console.error("brevo request failed", e);
    return reply(502, { error: "Could not reach Brevo, nothing was created. Try again." });
  }

  const { data: row, error } = await supabase
    .from("mailboxes")
    .insert({ name: input.name, address: input.address, inbound_local: input.local, brevo_sender_id: senderId })
    .select("id, name, address, inbound_local, active")
    .single();
  if (error) {
    console.error("saving the mailbox failed", error);
    return reply(error.code === "23505" ? 409 : 500, { error: error.code === "23505" ? "That address already exists" : "Could not save the mailbox" });
  }
  return reply(200, { ok: true, mailbox: row, inbound_address: `${input.local}@${inboundDomain}` });
});
