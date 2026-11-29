import { createECDH, createCipheriv, createHmac, createPrivateKey, randomBytes, sign } from 'node:crypto';

/**
 * Standard Web Push, no third-party library:
 *  - RFC 8291 message encryption (aes128gcm)
 *  - RFC 8292 VAPID (ES256 JWT)
 * Works with Apple (web.push.apple.com), Google (FCM) and Mozilla endpoints.
 */

export interface PushSubscriptionJSON {
  endpoint: string;
  keys: { p256dh: string; auth: string };
}

export interface VapidKeys {
  /** Uncompressed P-256 public key, base64url (65 bytes). Given to the browser. */
  publicKey: string;
  /** Raw 32-byte private scalar, base64url. Kept in Secret Manager. */
  privateKey: string;
}

const b64u = (b: Buffer) => b.toString('base64url');
const fromB64u = (s: string) => Buffer.from(s, 'base64url');
const hmac = (key: Buffer, data: Buffer) => createHmac('sha256', key).update(data).digest();

export function generateVapidKeys(): VapidKeys {
  const ecdh = createECDH('prime256v1');
  ecdh.generateKeys();
  return { publicKey: b64u(ecdh.getPublicKey()), privateKey: b64u(ecdh.getPrivateKey()) };
}

/** Build a JWK so node:crypto can sign with the raw VAPID key. */
function vapidPrivateKeyObject(keys: VapidKeys) {
  const pub = fromB64u(keys.publicKey);
  if (pub.length !== 65 || pub[0] !== 4) throw new Error('VAPID public key must be 65-byte uncompressed P-256');
  return createPrivateKey({
    key: { kty: 'EC', crv: 'P-256', d: keys.privateKey, x: b64u(pub.subarray(1, 33)), y: b64u(pub.subarray(33, 65)) },
    format: 'jwk',
  });
}

export function vapidAuthHeader(endpoint: string, keys: VapidKeys, subject: string, now = Date.now()): string {
  const aud = new URL(endpoint).origin;
  const header = b64u(Buffer.from(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const claims = b64u(Buffer.from(JSON.stringify({ aud, exp: Math.floor(now / 1000) + 12 * 3600, sub: subject })));
  const input = `${header}.${claims}`;
  const sig = sign('sha256', Buffer.from(input), { key: vapidPrivateKeyObject(keys), dsaEncoding: 'ieee-p1363' });
  return `vapid t=${input}.${b64u(sig)}, k=${keys.publicKey}`;
}

/** RFC 8291 encryption. Returns the full aes128gcm body (header + one record). */
export function encryptPayload(sub: PushSubscriptionJSON, plaintext: Buffer, opts: { salt?: Buffer; asKeys?: ReturnType<typeof createECDH> } = {}): Buffer {
  const uaPublic = fromB64u(sub.keys.p256dh);
  const authSecret = fromB64u(sub.keys.auth);
  if (uaPublic.length !== 65) throw new Error('bad p256dh key');
  if (authSecret.length !== 16) throw new Error('bad auth secret');

  const as = opts.asKeys ?? createECDH('prime256v1');
  if (!opts.asKeys) as.generateKeys();
  const asPublic = as.getPublicKey();
  const shared = as.computeSecret(uaPublic);
  const salt = opts.salt ?? randomBytes(16);

  const prkKey = hmac(authSecret, shared);
  const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0'), uaPublic, asPublic, Buffer.from([1])]);
  const ikm = hmac(prkKey, keyInfo);
  const prk = hmac(salt, ikm);
  const cek = hmac(prk, Buffer.from('Content-Encoding: aes128gcm\0\x01', 'binary')).subarray(0, 16);
  const nonce = hmac(prk, Buffer.from('Content-Encoding: nonce\0\x01', 'binary')).subarray(0, 12);

  const cipher = createCipheriv('aes-128-gcm', cek, nonce);
  const body = Buffer.concat([cipher.update(Buffer.concat([plaintext, Buffer.from([2])])), cipher.final(), cipher.getAuthTag()]);

  const rs = Buffer.alloc(4);
  rs.writeUInt32BE(4096);
  return Buffer.concat([salt, rs, Buffer.from([asPublic.length]), asPublic, body]);
}

export interface SendResult {
  status: number;
  /** The subscription is dead (unsubscribed or expired) and should be deleted. */
  gone: boolean;
}

export async function sendPush(
  sub: PushSubscriptionJSON,
  payload: unknown,
  keys: VapidKeys,
  opts: { subject: string; ttlSeconds?: number; urgency?: 'normal' | 'high'; fetchImpl?: typeof fetch },
): Promise<SendResult> {
  const body = encryptPayload(sub, Buffer.from(JSON.stringify(payload)));
  const res = await (opts.fetchImpl ?? fetch)(sub.endpoint, {
    method: 'POST',
    headers: {
      Authorization: vapidAuthHeader(sub.endpoint, keys, opts.subject),
      'Content-Encoding': 'aes128gcm',
      'Content-Type': 'application/octet-stream',
      TTL: String(opts.ttlSeconds ?? 3600),
      Urgency: opts.urgency ?? 'high',
    },
    body: new Uint8Array(body),
  });
  return { status: res.status, gone: res.status === 404 || res.status === 410 };
}
