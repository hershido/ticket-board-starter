import { createHash } from 'node:crypto';
import type { Firestore } from 'firebase-admin/firestore';
import { invalid } from '../domain/errors.js';
import { isClosedStatus, type Reminder, type Ticket } from '../domain/types.js';
import { col } from '../store/firestore.js';
import { sendPush, type PushSubscriptionJSON, type SendResult, type VapidKeys } from './webpush.js';

export interface PushPayload {
  title: string;
  body: string;
  /** Path inside the app to open when tapped, e.g. "/#/t/DOS-3". */
  url: string;
  tag?: string;
}

type Sender = (sub: PushSubscriptionJSON, payload: PushPayload) => Promise<SendResult>;

/**
 * Push to the owner's installed PWA(s). The only outbound channel in the system
 *: it can reach nobody but the devices the owner subscribed.
 */
export class PushService {
  readonly publicKey: string;
  private readonly send: Sender;

  constructor(
    private readonly db: Firestore,
    keys: VapidKeys,
    opts: { subject: string; sender?: Sender; now?: () => Date },
  ) {
    this.publicKey = keys.publicKey;
    this.send = opts.sender ?? ((sub, payload) => sendPush(sub, payload, keys, { subject: opts.subject }));
    this.now = opts.now ?? (() => new Date());
  }
  private readonly now: () => Date;

  async subscribe(sub: unknown, userAgent: string) {
    const s = sub as PushSubscriptionJSON;
    if (!s || typeof s.endpoint !== 'string' || !s.keys?.p256dh || !s.keys?.auth) throw invalid('subscription must have endpoint and keys');
    const host = new URL(s.endpoint).hostname;
    // Only real browser push services, so this can never be pointed at an arbitrary URL.
    if (!/(^|\.)push\.apple\.com$|(^|\.)googleapis\.com$|(^|\.)mozilla\.com$|(^|\.)notify\.windows\.com$/.test(host)) {
      throw invalid(`unsupported push service ${host}`);
    }
    const id = createHash('sha256').update(s.endpoint).digest('hex').slice(0, 32);
    await col.pushSubs(this.db).doc(id).set({ id, endpoint: s.endpoint, keys: s.keys, userAgent: userAgent.slice(0, 300), createdAt: this.now().toISOString() });
    return { ok: true, id };
  }

  async sendToAll(payload: PushPayload) {
    const subs = (await col.pushSubs(this.db).get()).docs;
    let sent = 0;
    for (const d of subs) {
      const s = d.data() as PushSubscriptionJSON;
      try {
        const r = await this.send(s, payload);
        if (r.gone) await d.ref.delete();
        else if (r.status < 300) sent++;
        else console.warn('push rejected', { status: r.status, host: new URL(s.endpoint).hostname });
      } catch (e) {
        console.warn('push failed', (e as Error).message);
      }
    }
    return { devices: subs.length, sent };
  }

  /**
   * Send every reminder that is due. Run every minute by the scheduler.
   * Reminders on closed or deleted tickets are marked skipped, not sent.
   */
  async dispatchDue() {
    const now = this.now();
    const pending = await this.db.collectionGroup('reminders').where('pending', '==', true).get();
    const due = pending.docs.filter((d) => {
      const r = d.data() as Reminder;
      return r.dueAt && Date.parse(r.dueAt) <= now.getTime();
    });
    let sent = 0;
    for (const d of due) {
      const r = d.data() as Reminder;
      const t = (await col.tickets(this.db).doc(r.ticketId).get()).data() as Ticket | undefined;
      if (!t || t.deleted || isClosedStatus(t.status)) {
        await d.ref.update({ pending: false, sentAt: now.toISOString(), skipped: true });
        continue;
      }
      // Mark first, so a slow send can't make the next tick send it twice.
      await d.ref.update({ pending: false, sentAt: now.toISOString() });
      const res = await this.sendToAll({ title: t.title, body: `${t.id} · p${t.priority}${t.status === 'wait-ido' ? ' · waiting on you' : ''}`, url: `/#/t/${t.id}`, tag: `rem-${r.id}` });
      sent += res.sent;
    }
    return { due: due.length, sent };
  }
}
