// Tells every subscribed device about new mail (called by inbound-email after it saved something).
import { generateVapid, type PushSub, sendPush, type VapidKeys } from "./webpush.ts";

// deno-lint-ignore no-explicit-any
type Db = any; // a supabase-js client (service role)

export const VAPID_SUBJECT = "https://top-supplies-99e3.onrender.com";

/** The VAPID keys, created the first time they are needed. */
export async function loadVapid(db: Db): Promise<VapidKeys> {
  const read = async () => {
    const { data } = await db.from("push_config").select("public_key, private_jwk").eq("id", 1).maybeSingle();
    return data ? { publicKey: data.public_key as string, privateJwk: data.private_jwk as JsonWebKey } : null;
  };
  const existing = await read();
  if (existing) return existing;
  const fresh = await generateVapid();
  await db.from("push_config").upsert({ id: 1, public_key: fresh.publicKey, private_jwk: fresh.privateJwk }, { onConflict: "id", ignoreDuplicates: true });
  return (await read()) ?? fresh;   // if two requests raced, everyone uses the stored pair
}

export type MailSummary = { from: { name: string; email: string }; subject: string };

export function buildPayload(mails: MailSummary[], unread: number): Record<string, unknown> {
  const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + "…" : s);
  const one = mails.length === 1 ? mails[0] : null;
  return {
    title: one ? clip(one.from.name || one.from.email, 60) : `${mails.length} new emails`,
    body: one ? clip(one.subject || "(no subject)", 120) : "Open TOP Mail to read them",
    unread,
    url: "/mail.html",
    tag: "top-mail-new",
  };
}

/** Sends to everyone; removes subscriptions the push service says are gone. Never throws. */
export async function sendToAll(db: Db, payload: Record<string, unknown>, userId?: string): Promise<{ sent: number; failed: number; removed: number }> {
  const out = { sent: 0, failed: 0, removed: 0 };
  try {
    const vapid = await loadVapid(db);
    let q = db.from("push_subscriptions").select("id, endpoint, p256dh, auth");
    if (userId) q = q.eq("user_id", userId);
    const { data: subs } = await q;
    await Promise.all((subs ?? []).map(async (s: PushSub & { id: string }) => {
      const r = await sendPush(s, payload, vapid, VAPID_SUBJECT);
      if (r.ok) { out.sent++; await db.from("push_subscriptions").update({ last_ok_at: new Date().toISOString() }).eq("id", s.id); }
      else if (r.gone) { out.removed++; await db.from("push_subscriptions").delete().eq("id", s.id); }
      else out.failed++;
    }));
  } catch (e) {
    console.error("push failed", e);
  }
  return out;
}

export async function notifyNewMail(db: Db, mails: MailSummary[]): Promise<void> {
  if (!mails.length) return;
  const { count } = await db.from("emails").select("id", { count: "exact", head: true }).eq("direction", "in").eq("is_read", false).eq("trashed", false);
  await sendToAll(db, buildPayload(mails, count ?? 0));
}
