// Team management, owner only. Body: { action, ... }
//   list
//   create  { email, name, role, password }   creates the sign-in and gives access
//   update  { user_id, role?, name? }
//   reset   { user_id, password }             sets a new password
//   remove  { user_id }                       removes access and the sign-in
// The caller is checked through their own session (my_role() must be "owner").

import { createClient } from "npm:@supabase/supabase-js@2";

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

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ROLES = ["owner", "sales", "accounting"];
const EMAIL_RE = /^[^\s@<>",;]+@[^\s@<>",;]+\.[^\s@<>",;]+$/;

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return reply(405, { error: "Method not allowed" });

  const jwt = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "");
  const asUser = createClient(url, PUBLISHABLE, {
    global: { headers: { Authorization: `Bearer ${jwt}` } },
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const { data: userData, error: userError } = await supabase.auth.getUser(jwt);
  if (userError || !userData?.user) return reply(401, { error: "Please sign in again" });
  const me = userData.user.id;
  const role = await asUser.rpc("my_role");
  if (role.data !== "owner") return reply(403, { error: "Only an owner can manage the team" });

  let body: Record<string, unknown>;
  try {
    const parsed = await req.json();
    body = parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return reply(400, { error: "Invalid request" });
  }
  const str = (v: unknown, max: number) => (typeof v === "string" ? v.replace(/[\u0000-\u001f]+/g, " ").trim().slice(0, max) : "");
  const owners = async () => (await supabase.from("admins").select("user_id", { count: "exact", head: true }).eq("role", "owner")).count ?? 0;

  switch (body.action) {
    case "list": {
      const { data, error } = await supabase.from("admins").select("user_id, name, email, role, created_at").order("created_at");
      if (error) {
        console.error("list failed", error.message);
        return reply(500, { error: "Could not load the team" });
      }
      return reply(200, { ok: true, members: data, me });
    }

    case "create": {
      const email = str(body.email, 254).toLowerCase();
      const name = str(body.name, 80);
      const password = typeof body.password === "string" ? body.password : "";
      if (!EMAIL_RE.test(email)) return reply(400, { error: "Enter a valid email address" });
      if (!name) return reply(400, { error: "Enter a name" });
      if (!ROLES.includes(String(body.role))) return reply(400, { error: "Choose a role" });
      if (password.length < 10 || password.length > 72) return reply(400, { error: "The password must be 10 to 72 characters" });
      const created = await supabase.auth.admin.createUser({ email, password, email_confirm: true });
      if (created.error || !created.data.user) {
        console.error("createUser failed", created.error?.message);
        const exists = /already|registered|exists/i.test(created.error?.message ?? "");
        return reply(exists ? 409 : 500, { error: exists ? "This email already has an account" : "Could not create the account" });
      }
      const { error } = await supabase.from("admins").insert({ user_id: created.data.user.id, name, email, role: body.role });
      if (error) {
        console.error("insert admin failed", error.message);
        await supabase.auth.admin.deleteUser(created.data.user.id);
        return reply(500, { error: "Could not save the member" });
      }
      return reply(200, { ok: true, user_id: created.data.user.id });
    }

    case "update": {
      if (typeof body.user_id !== "string" || !UUID_RE.test(body.user_id)) return reply(400, { error: "Unknown member" });
      const patch: Record<string, unknown> = {};
      if (body.role !== undefined) {
        if (!ROLES.includes(String(body.role))) return reply(400, { error: "Choose a role" });
        patch.role = body.role;
      }
      if (body.name !== undefined) {
        const name = str(body.name, 80);
        if (!name) return reply(400, { error: "Enter a name" });
        patch.name = name;
      }
      if (!Object.keys(patch).length) return reply(400, { error: "Nothing to change" });
      if (patch.role && patch.role !== "owner" && body.user_id === me && (await owners()) <= 1) {
        return reply(409, { error: "There must always be one owner" });
      }
      const { error } = await supabase.from("admins").update(patch).eq("user_id", body.user_id);
      if (error) return reply(500, { error: "Could not save the change" });
      return reply(200, { ok: true });
    }

    case "reset": {
      if (typeof body.user_id !== "string" || !UUID_RE.test(body.user_id)) return reply(400, { error: "Unknown member" });
      const password = typeof body.password === "string" ? body.password : "";
      if (password.length < 10 || password.length > 72) return reply(400, { error: "The password must be 10 to 72 characters" });
      const { error } = await supabase.auth.admin.updateUserById(body.user_id, { password });
      if (error) return reply(500, { error: "Could not change the password" });
      return reply(200, { ok: true });
    }

    case "remove": {
      if (typeof body.user_id !== "string" || !UUID_RE.test(body.user_id)) return reply(400, { error: "Unknown member" });
      if (body.user_id === me) return reply(409, { error: "You cannot remove yourself" });
      const { error } = await supabase.from("admins").delete().eq("user_id", body.user_id);
      if (error) return reply(500, { error: "Could not remove the member" });
      await supabase.auth.admin.deleteUser(body.user_id);
      return reply(200, { ok: true });
    }

    default:
      return reply(400, { error: "Invalid request" });
  }
});
