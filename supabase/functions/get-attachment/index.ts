// Lets a signed-in admin download an attachment of a received email.
// Brevo keeps inbound attachments and gives a download token per file; the token is stored with the email
// and the file is fetched from Brevo here, so the Brevo API key never reaches the browser.
//
// Request: { email_id: "<uuid>", index: 0 }   Secret: BREVO_API_KEY

import { createClient } from "npm:@supabase/supabase-js@2";
import { pickAttachment } from "../_shared/mail.ts";

let corsHeaders: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};
try {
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

const fail = (status: number, error: string) =>
  new Response(JSON.stringify({ error }), { status, headers: { ...corsHeaders, "Content-Type": "application/json" } });

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return fail(405, "Method not allowed");

  const jwt = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "");
  const { data: userData, error: userError } = await supabase.auth.getUser(jwt);
  if (userError || !userData?.user) return fail(401, "Please sign in again");
  const { data: adminRow } = await supabase.from("admins").select("user_id").eq("user_id", userData.user.id).maybeSingle();
  if (!adminRow) return fail(403, "Not allowed");

  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch {
    return fail(400, "Invalid request");
  }
  if (typeof body?.email_id !== "string") return fail(400, "Invalid request");

  const { data: email, error } = await supabase.from("emails").select("attachments").eq("id", body.email_id).maybeSingle();
  if (error) return fail(500, "Could not read the message");
  const attachment = pickAttachment(email?.attachments, body.index);
  if (!attachment) return fail(404, "Attachment not found");

  const apiKey = Deno.env.get("BREVO_API_KEY") ?? "";
  if (!apiKey) return fail(500, "BREVO_API_KEY is not set");

  let res: Response;
  try {
    res = await fetch(`https://api.brevo.com/v3/inbound/attachments/${encodeURIComponent(attachment.token!)}`, {
      headers: { "api-key": apiKey, accept: "*/*" },
      signal: AbortSignal.timeout(25_000),
    });
  } catch {
    return fail(502, "Could not reach Brevo");
  }
  if (!res.ok) {
    console.error("brevo attachment error", res.status);
    return fail(502, res.status === 404 ? "Brevo no longer has this file" : "Brevo refused the download");
  }

  // Always sent as a generic binary so the browser library hands back a Blob, whatever the file type is.
  return new Response(res.body, {
    headers: { ...corsHeaders, "Content-Type": "application/octet-stream", "Cache-Control": "no-store" },
  });
});
