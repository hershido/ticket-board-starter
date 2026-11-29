import { createDecipheriv, createECDH, createHmac, createPublicKey, randomBytes, verify } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import { PushService, type PushPayload } from '../src/push/service.js';
import { encryptPayload, generateVapidKeys, vapidAuthHeader, type PushSubscriptionJSON } from '../src/push/webpush.js';
import { base, db, makeService, reset } from './helpers.js';

const hmac = (k: Buffer, d: Buffer) => createHmac('sha256', k).update(d).digest();

/** The browser's side of RFC 8291, to prove our encryption decrypts. */
function decrypt(body: Buffer, ua: ReturnType<typeof createECDH>, auth: Buffer): string {
  const salt = body.subarray(0, 16);
  const idlen = body[20]!;
  const asPublic = body.subarray(21, 21 + idlen);
  const ct = body.subarray(21 + idlen);
  const shared = ua.computeSecret(asPublic);
  const ikm = hmac(hmac(auth, shared), Buffer.concat([Buffer.from('WebPush: info\0'), ua.getPublicKey(), asPublic, Buffer.from([1])]));
  const prk = hmac(salt, ikm);
  const cek = hmac(prk, Buffer.from('Content-Encoding: aes128gcm\0\x01', 'binary')).subarray(0, 16);
  const nonce = hmac(prk, Buffer.from('Content-Encoding: nonce\0\x01', 'binary')).subarray(0, 12);
  const d = createDecipheriv('aes-128-gcm', cek, nonce);
  d.setAuthTag(ct.subarray(ct.length - 16));
  const plain = Buffer.concat([d.update(ct.subarray(0, ct.length - 16)), d.final()]);
  expect(plain[plain.length - 1]).toBe(2); // last-record delimiter
  return plain.subarray(0, plain.length - 1).toString();
}

function fakeBrowser() {
  const ua = createECDH('prime256v1');
  ua.generateKeys();
  const auth = randomBytes(16);
  const sub: PushSubscriptionJSON = { endpoint: 'https://web.push.apple.com/QAbc123', keys: { p256dh: ua.getPublicKey().toString('base64url'), auth: auth.toString('base64url') } };
  return { ua, auth, sub };
}

describe('Web Push crypto (RFC 8291 / 8292)', () => {
  it('encrypts so the browser can decrypt, Hebrew included', () => {
    const { ua, auth, sub } = fakeBrowser();
    const msg = JSON.stringify({ title: 'לקחת תרופה', body: 'DOS-3' });
    expect(decrypt(encryptPayload(sub, Buffer.from(msg)), ua, auth)).toBe(msg);
  });

  it('signs a VAPID JWT that verifies with the public key', () => {
    const keys = generateVapidKeys();
    const hdr = vapidAuthHeader('https://web.push.apple.com/QAbc', keys, 'https://tickets.example', Date.parse('2026-11-23T08:00:00Z'));
    const m = /^vapid t=([^.]+)\.([^.]+)\.([^,]+), k=(.+)$/.exec(hdr)!;
    const claims = JSON.parse(Buffer.from(m[2]!, 'base64url').toString());
    expect(claims).toMatchObject({ aud: 'https://web.push.apple.com', sub: 'https://tickets.example' });
    const pub = Buffer.from(keys.publicKey, 'base64url');
    const key = createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: pub.subarray(1, 33).toString('base64url'), y: pub.subarray(33).toString('base64url') }, format: 'jwk' });
    expect(verify('sha256', Buffer.from(`${m[1]}.${m[2]}`), { key, dsaEncoding: 'ieee-p1363' }, Buffer.from(m[3]!, 'base64url'))).toBe(true);
    expect(m[4]).toBe(keys.publicKey);
  });
});

describe('reminders (§8.12)', () => {
  beforeEach(reset);

  function setup(start: string) {
    const s = makeService(start);
    const sent: PushPayload[] = [];
    let now = new Date(start);
    const push = new PushService(db, generateVapidKeys(), {
      subject: 'https://tickets.example',
      sender: async (_sub, p) => (sent.push(p), { status: 201, gone: false }),
      now: () => now,
    });
    const at = (iso: string) => {
      now = new Date(iso);
      s.setNow(iso);
    };
    return { ...s, push, sent, at };
  }

  it('fires once at the due minute, follows do_at when it moves, skips closed tickets', async () => {
    const { svc, push, sent, at } = setup('2026-11-23T08:00:00Z');
    await push.subscribe(fakeBrowser().sub, 'test');
    const t = await svc.createTicket('dose', { ...base, board: 'dose', title: 'לקחת תרופה', do_at: '2026-11-23T12:00' }); // 10:00Z
    await svc.addReminder('dose', t.id, { offset_min: 15 }); // due 09:45Z

    at('2026-11-23T09:44:00Z');
    expect((await push.dispatchDue()).due).toBe(0);

    // Rescheduled by an hour: the reminder follows.
    await svc.updateTicket('dose', t.id, { do_at: '2026-11-23T13:00' }); // 11:00Z → due 10:45Z
    at('2026-11-23T09:46:00Z');
    expect((await push.dispatchDue()).due).toBe(0);

    at('2026-11-23T10:45:30Z');
    expect(await push.dispatchDue()).toEqual({ due: 1, sent: 1 });
    expect(sent[0]).toMatchObject({ title: 'לקחת תרופה', url: `/#/t/${t.id}` });
    expect((await push.dispatchDue()).due).toBe(0); // not twice

    const u = await svc.createTicket('dose', { ...base, board: 'dose', title: 'closed one' });
    await svc.addReminder('dose', u.id, { at: '2026-11-23T13:00' }); // 11:00Z
    await svc.closeTicket('dose', u.id);
    at('2026-11-23T11:01:00Z');
    expect(await push.dispatchDue()).toEqual({ due: 1, sent: 0 });
    expect(sent).toHaveLength(1);
  });

  it('only accepts real browser push services as endpoints', async () => {
    const { push } = setup('2026-11-23T08:00:00Z');
    const bad = { ...fakeBrowser().sub, endpoint: 'https://evil.example/collect' };
    await expect(push.subscribe(bad, 'x')).rejects.toThrow(/unsupported push service/);
  });
});
