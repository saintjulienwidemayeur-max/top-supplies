import { assert, assertEquals } from "jsr:@std/assert@1";
import { allowedEndpoint, b64u, encryptPayload, generateVapid, vapidHeader } from "./webpush.ts";

const dec = new TextDecoder();

// What a browser does with a push message (RFC 8291 section 3), so the sender is proven by a round trip.
type B = Uint8Array<ArrayBuffer>;
async function decrypt(body: B, uaPrivate: CryptoKey, uaPublic: B, authSecret: B): Promise<string> {
  const salt = body.slice(0, 16);
  const rs = new DataView(body.buffer, body.byteOffset + 16, 4).getUint32(0);
  const idlen = body[20];
  const asPublic = body.slice(21, 21 + idlen);
  const cipher = body.slice(21 + idlen);
  assertEquals(rs, 4096);
  assertEquals(idlen, 65);
  const asKey = await crypto.subtle.importKey("raw", asPublic, { name: "ECDH", namedCurve: "P-256" }, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: asKey }, uaPrivate, 256)) as B;
  const enc = new TextEncoder();
  const cat = (...p: Uint8Array[]): B => { const o: B = new Uint8Array(p.reduce((n, x) => n + x.length, 0)); let i = 0; for (const x of p) { o.set(x, i); i += x.length; } return o; };
  const hk = async (ikm: B, s: B, info: B, n: number): Promise<B> =>
    new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt: s, info }, await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]), n * 8)) as B;
  const ikm = await hk(shared, authSecret, cat(enc.encode("WebPush: info\0"), uaPublic, asPublic), 32);
  const cek = await hk(ikm, salt, enc.encode("Content-Encoding: aes128gcm\0"), 16);
  const nonce = await hk(ikm, salt, enc.encode("Content-Encoding: nonce\0"), 12);
  const plain = new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: nonce }, await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["decrypt"]), cipher));
  assertEquals(plain[plain.length - 1], 2); // last-record delimiter
  return dec.decode(plain.slice(0, -1));
}

async function subscriber() {
  const kp = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
  const pub = new Uint8Array(await crypto.subtle.exportKey("raw", kp.publicKey)) as B;
  const auth = crypto.getRandomValues(new Uint8Array(16));
  return { kp, pub, auth, sub: { p256dh: b64u.encode(pub), auth: b64u.encode(auth) } };
}

Deno.test("an encrypted push can be decrypted by the subscriber", async () => {
  const s = await subscriber();
  const message = JSON.stringify({ title: "Jean Pierre", body: "Quote for Perkins filters éè 日本", url: "/mail.html" });
  const body = await encryptPayload(new TextEncoder().encode(message), s.sub);
  assertEquals(await decrypt(body, s.kp.privateKey, s.pub, s.auth), message);
});

Deno.test("each message uses a fresh salt and key", async () => {
  const s = await subscriber();
  const a = await encryptPayload(new TextEncoder().encode("x"), s.sub);
  const b = await encryptPayload(new TextEncoder().encode("x"), s.sub);
  assert(a.some((v, i) => v !== b[i]));
});

Deno.test("bad subscription keys and oversized payloads are refused", async () => {
  const s = await subscriber();
  let failed = 0;
  for (const run of [
    () => encryptPayload(new TextEncoder().encode("x"), { p256dh: "AAAA", auth: s.sub.auth }),
    () => encryptPayload(new TextEncoder().encode("x"), { p256dh: s.sub.p256dh, auth: "AA" }),
    () => encryptPayload(new Uint8Array(4000), s.sub),
  ]) { try { await run(); } catch { failed++; } }
  assertEquals(failed, 3);
});

Deno.test("the VAPID header carries a valid ES256 signature for the push service's origin", async () => {
  const v = await generateVapid();
  assertEquals(b64u.decode(v.publicKey).length, 65);
  const h = await vapidHeader("https://fcm.googleapis.com/fcm/send/abc", "https://example.com", v, 1_800_000_000);
  const m = h.match(/^vapid t=([\w-]+)\.([\w-]+)\.([\w-]+), k=([\w-]+)$/);
  assert(m, h);
  assertEquals(m![4], v.publicKey);
  const claims = JSON.parse(dec.decode(b64u.decode(m![2])));
  assertEquals(claims, { aud: "https://fcm.googleapis.com", exp: 1_800_043_200, sub: "https://example.com" });
  const pub = await crypto.subtle.importKey("raw", b64u.decode(v.publicKey), { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
  assert(await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, pub, b64u.decode(m![3]), new TextEncoder().encode(`${m![1]}.${m![2]}`)));
  assertEquals(b64u.decode(m![3]).length, 64);
});

Deno.test("only real push services are called", () => {
  for (const ok of ["https://fcm.googleapis.com/fcm/send/x", "https://updates.push.services.mozilla.com/wpush/v2/x", "https://web.push.apple.com/x", "https://wns2-par02p.notify.windows.com/w/?token=x"]) assert(allowedEndpoint(ok), ok);
  for (const bad of ["http://fcm.googleapis.com/x", "https://evil.com/x", "https://fcm.googleapis.com.evil.com/x", "https://127.0.0.1/x", "https://user@fcm.googleapis.com/x", "https://fcm.googleapis.com:8443/x", "not a url", "https://evilpush.apple.com.attacker.net/"]) assert(!allowedEndpoint(bad), bad);
});
