// Receives emails from Brevo "inbound parsing" and stores them in public.emails.
//
// Brevo posts JSON to this function's URL. Brevo cannot send a login, so this function is deployed with
// verify_jwt = false and is protected by a secret token in the URL instead:
//   https://<project-ref>.supabase.co/functions/v1/inbound-email?token=<INBOUND_TOKEN>
//
// Secret to set: INBOUND_TOKEN (a long random string). See supabase/README.md.

import { createClient } from "npm:@supabase/supabase-js@2";
import { type EmailRow, type InboxDb, type Mailbox, parseBrevoPayload, processInbound, tokenMatches } from "../_shared/mail.ts";
import { notifyNewMail } from "../_shared/notify.ts";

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

const db: InboxDb = {
  async threadByMessageIds(ids: string[]) {
    const { data, error } = await supabase
      .from("emails")
      .select("thread_key")
      .in("message_id", ids)
      .order("received_at", { ascending: false })
      .limit(1);
    if (error) throw error;
    return data?.[0]?.thread_key ?? null;
  },

  async threadBySubject(counterpart: string, subjectNorm: string, sinceIso: string) {
    // Two simple queries (instead of an .or() filter) so an unusual address cannot alter the query.
    for (const column of ["from_email", "to_email"]) {
      const { data, error } = await supabase
        .from("emails")
        .select("thread_key")
        .eq("subject_norm", subjectNorm)
        .eq(column, counterpart)
        .gte("received_at", sinceIso)
        .order("received_at", { ascending: false })
        .limit(1);
      if (error) throw error;
      if (data?.[0]) return data[0].thread_key as string;
    }
    return null;
  },

  async insert(row: EmailRow) {
    const { error } = await supabase.from("emails").insert(row);
    if (error?.code === "23505") return "duplicate"; // Brevo retried a message we already have
    if (error) throw error;
    return "inserted";
  },

  async mailboxes() {
    const { data, error } = await supabase.from("mailboxes").select("id, name, address, inbound_local").eq("active", true);
    if (error) throw error;
    return (data ?? []) as Mailbox[];
  },

  async unarchive(threadKey: string) {
    const { error } = await supabase.from("emails").update({ archived: false, trashed: false }).eq("thread_key", threadKey).or("archived.eq.true,trashed.eq.true");
    if (error) throw error;
  },
};

Deno.serve(async (req: Request) => {
  if (req.method !== "POST") return new Response("Method not allowed", { status: 405 });

  const given = new URL(req.url).searchParams.get("token") ?? "";
  if (!tokenMatches(given, Deno.env.get("INBOUND_TOKEN") ?? "")) {
    return new Response("Unauthorized", { status: 401 });
  }

  const raw = await req.text();
  if (raw.length > 5_000_000) return new Response("Payload too large", { status: 413 });

  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return new Response("Bad request", { status: 400 });
  }

  try {
    const mails = parseBrevoPayload(body);
    const result = await processInbound(mails, db);
    if (result.inserted > 0) {
      // Tell the phones, without making Brevo wait for it (and never fail the delivery because of it).
      const job = notifyNewMail(supabase, mails.map((m) => ({ from: m.from, subject: m.subject }))).catch((e) => console.error("notify failed", e));
      // deno-lint-ignore no-explicit-any
      const rt = (globalThis as any).EdgeRuntime;
      if (rt?.waitUntil) rt.waitUntil(job); else await job;
    }
    return Response.json({ ok: true, received: mails.length, ...result });
  } catch (e) {
    console.error("inbound-email failed", e);
    return new Response("Server error", { status: 500 }); // Brevo will retry
  }
});
