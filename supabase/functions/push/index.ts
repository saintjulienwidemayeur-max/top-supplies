// Browser side of push notifications. Admin only. Body: { action, ... }
//   key                                  the public VAPID key (created on first use)
//   subscribe   { subscription, userAgent? }   save this device
//   unsubscribe { endpoint }
//   status      { endpoint }             is this device subscribed?
//   test                                 send a test notification to this person's devices

import { createClient } from "npm:@supabase/supabase-js@2";
import { loadVapid, sendToAll } from "../_shared/notify.ts";
import { allowedEndpoint } from "../_shared/webpush.ts";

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

const reply = (status: number, body: Record<string, unknown>) =>
  new Response(JSON.stringify(body), { status, headers: { ...corsHeaders, "Content-Type": "application/json" } });

const B64U = /^[A-Za-z0-9_-]+$/;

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
  if ((await asUser.rpc("is_admin")).data !== true) return reply(403, { error: "This account is not allowed to use notifications" });
  const me = userData.user.id;

  let body: Record<string, unknown>;
  try {
    const parsed = await req.json();
    body = parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return reply(400, { error: "Invalid request" });
  }

  switch (body.action) {
    case "key": {
      const v = await loadVapid(supabase);
      return reply(200, { ok: true, publicKey: v.publicKey });
    }

    case "subscribe": {
      const sub = (body.subscription ?? {}) as { endpoint?: unknown; keys?: { p256dh?: unknown; auth?: unknown } };
      const endpoint = typeof sub.endpoint === "string" ? sub.endpoint : "";
      const p256dh = typeof sub.keys?.p256dh === "string" ? sub.keys.p256dh : "";
      const auth = typeof sub.keys?.auth === "string" ? sub.keys.auth : "";
      if (!allowedEndpoint(endpoint) || endpoint.length > 1000) return reply(400, { error: "This browser's push service is not supported" });
      if (!B64U.test(p256dh) || p256dh.length < 80 || p256dh.length > 120 || !B64U.test(auth) || auth.length < 16 || auth.length > 40) return reply(400, { error: "Invalid subscription" });
      const { count } = await supabase.from("push_subscriptions").select("id", { count: "exact", head: true }).eq("user_id", me);
      const already = await supabase.from("push_subscriptions").select("id").eq("endpoint", endpoint).maybeSingle();
      if (!already.data && (count ?? 0) >= 10) return reply(409, { error: "Too many devices. Turn notifications off on one you no longer use." });
      const ua = typeof body.userAgent === "string" ? body.userAgent.slice(0, 300) : "";
      const { error } = await supabase.from("push_subscriptions").upsert({ user_id: me, endpoint, p256dh, auth, user_agent: ua }, { onConflict: "endpoint" });
      if (error) {
        console.error("subscribe failed", error.message);
        return reply(500, { error: "Could not save this device" });
      }
      return reply(200, { ok: true });
    }

    case "unsubscribe": {
      if (typeof body.endpoint !== "string") return reply(400, { error: "Invalid request" });
      await supabase.from("push_subscriptions").delete().eq("endpoint", body.endpoint).eq("user_id", me);
      return reply(200, { ok: true });
    }

    case "status": {
      if (typeof body.endpoint !== "string") return reply(400, { error: "Invalid request" });
      const { data } = await supabase.from("push_subscriptions").select("id").eq("endpoint", body.endpoint).eq("user_id", me).maybeSingle();
      return reply(200, { ok: true, subscribed: !!data });
    }

    case "test": {
      const r = await sendToAll(supabase, { title: "TOP Mail", body: "Notifications work on this device.", unread: 0, url: "/mail.html", tag: "top-mail-test" }, me);
      return reply(200, { ok: true, ...r });
    }

    default:
      return reply(400, { error: "Invalid request" });
  }
});
