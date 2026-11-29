import { OWNER_NAME } from '../instance.js';
import type { Firestore } from 'firebase-admin/firestore';
import type { Ticket } from '../domain/types.js';
import { col } from '../store/firestore.js';

/**
 * Doorbells: when someone other than a board's owner changes a ticket on it,
 * ring the owner's "Ticket board doorbell" routine in the bot tool (a webhook).
 * The ring carries NO ticket content; the bot calls what_changed_for_me.
 * Only bots with a configured doorbell (DOORBELLS secret) are rung.
 *.
 */

export interface Doorbell {
  url: string;
  /** Header that carries the routine's key, e.g. "Authorization". */
  header: string;
  /** Full header value, e.g. "Bearer crsr_…". */
  value: string;
}
export type Doorbells = Record<string, Doorbell>;

/** At most one ring per bot per window; later changes in the window ring once at its end. */
export const RING_WINDOW_MS = 2 * 60 * 1000;

export function parseDoorbells(json: string): Doorbells {
  if (!json.trim()) return {};
  const raw = JSON.parse(json) as Record<string, Doorbell>;
  const out: Doorbells = {};
  for (const [bot, d] of Object.entries(raw)) {
    const u = new URL(d.url);
    if (u.protocol !== 'https:') throw new Error(`doorbell for ${bot} must be https`);
    if (!d.header || !d.value) throw new Error(`doorbell for ${bot} needs header and value`);
    out[bot] = d;
  }
  return out;
}

/**
 * Whose doorbell (if anyone's) this ticket write should ring, and why.
 * Rings only when someone OTHER than the board's owner made a change the bot
 * should act on :
 *   new ticket · handoff in · comment · answered (out of wait-ido) · reopened · do-date/deadline/priority changed
 * Stays quiet for: done/cancelled, checklist ticks, title/description/label/area edits,
 * deletes, the bot's own changes, the migration, and the calendar backfill touch.
 */
export function whoToRing(
  before: Ticket | undefined,
  after: Ticket | undefined,
  ownerOf: (boardId: string) => string | undefined,
): { bot: string; reasons: string[] } | null {
  if (!after || after.deleted) return null;
  // Only real changes: every service write bumps updatedAt; the calendar backfill's touch doesn't.
  if (before && before.updatedAt === after.updatedAt) return null;
  const actor = after.lastActorId;
  if (!actor || actor === 'migration') return null;
  const owner = ownerOf(after.boardId);
  if (!owner || owner === actor) return null;

  const closed = (t: Ticket) => t.status === 'done' || t.status === 'cancelled';
  const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
  const reasons: string[] = [];
  if (!before) reasons.push('new ticket');
  else {
    if (before.boardId !== after.boardId) reasons.push('handed to you');
    if ((after.lastCommentAt ?? '') !== (before.lastCommentAt ?? '')) reasons.push('new comment');
    if (before.status === 'wait-ido' && after.status !== 'wait-ido' && !closed(after)) reasons.push(`${OWNER_NAME} answered`);
    if (closed(before) && !closed(after)) reasons.push('reopened');
    if (!same(before.doAt, after.doAt)) reasons.push('do-date changed');
    if (!same(before.deadline, after.deadline)) reasons.push('deadline changed');
    if (before.priority !== after.priority) reasons.push('priority changed');
  }
  return reasons.length ? { bot: owner, reasons } : null;
}

type Send = (bot: string, d: Doorbell) => Promise<number>;

export const httpSend: Send = async (bot, d) => {
  const r = await fetch(d.url, {
    method: 'POST',
    headers: { [d.header]: d.value, 'content-type': 'application/json' },
    // No ticket data on purpose: the bot fetches details through the connector.
    body: JSON.stringify({ source: 'ticket-board', bot, note: 'Something changed on your ticket board. Call what_changed_for_me.' }),
    signal: AbortSignal.timeout(10000),
  });
  return r.status;
};

/**
 * Ring now, or defer if this bot was rung within the window (the scheduler
 * flushes deferred rings). Returns what happened.
 */
export async function ring(db: Firestore, bot: string, bells: Doorbells, opts: { send?: Send; now?: Date } = {}): Promise<'no-doorbell' | 'rung' | 'deferred' | 'failed'> {
  const bell = bells[bot];
  if (!bell) return 'no-doorbell';
  const now = opts.now ?? new Date();
  const ref = col.doorbells(db).doc(bot);
  const go = await db.runTransaction(async (tx) => {
    const s = (await tx.get(ref)).data() as { lastRungAt?: string; pendingSince?: string | null } | undefined;
    if (s?.lastRungAt && now.getTime() - Date.parse(s.lastRungAt) < RING_WINDOW_MS) {
      if (!s.pendingSince) tx.set(ref, { pendingSince: now.toISOString() }, { merge: true });
      return false;
    }
    tx.set(ref, { lastRungAt: now.toISOString(), pendingSince: null }, { merge: true });
    return true;
  });
  if (!go) return 'deferred';
  try {
    const status = await (opts.send ?? httpSend)(bot, bell);
    await ref.set({ lastStatus: status }, { merge: true });
    return status >= 200 && status < 300 ? 'rung' : 'failed';
  } catch (e) {
    await ref.set({ lastStatus: 0, lastError: String((e as Error).message).slice(0, 200) }, { merge: true });
    return 'failed';
  }
}

/** Ring deferred doorbells whose window has passed. Run every minute. */
export async function flushDeferred(db: Firestore, bells: Doorbells, opts: { send?: Send; now?: Date } = {}) {
  const now = opts.now ?? new Date();
  const pending = (await col.doorbells(db).get()).docs.filter((d) => d.get('pendingSince'));
  const out: Record<string, string> = {};
  for (const d of pending) {
    const last = d.get('lastRungAt') as string | undefined;
    if (last && now.getTime() - Date.parse(last) < RING_WINDOW_MS) continue;
    out[d.id] = await ring(db, d.id, bells, { ...opts, now });
  }
  return out;
}
