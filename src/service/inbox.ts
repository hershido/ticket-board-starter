import type { Firestore } from 'firebase-admin/firestore';
import { renderWhen } from '../domain/time.js';
import type { Board, Comment, Ticket, TicketEvent, When } from '../domain/types.js';
import { col } from '../store/firestore.js';

/**
 * What others did on a bot's boards since it last looked (the doorbell's other half).
 * "Others" = anyone but the bot itself and the migration. Covers changes to
 * tickets now on the bot's boards (so a handoff shows up for the new owner)
 * and comments on them. Each bot has its own cursor; reading moves it.
 */
export interface InboxItem {
  ticket: { id: string; title: string; status: string; priority: string; board: string };
  changes: { at: string; by: string; what: string }[];
  comments: { at: string; by: string; body: string }[];
}

const short = (v: unknown): string => {
  if (v === null || v === undefined) return '—';
  if (typeof v === 'object' && v && 'kind' in v) return renderWhen(v as When) ?? '—';
  const s = typeof v === 'string' ? v : JSON.stringify(v);
  return s.length > 80 ? s.slice(0, 80) + '…' : s;
};

function describe(e: TicketEvent): string {
  if (e.field === 'created') return 'created this ticket';
  if (e.field === 'boardId') return `handed it from ${short(e.old)} to ${short(e.new)}`;
  if (e.field === 'status') return `set status ${short(e.old)} → ${short(e.new)}`;
  if (e.field === 'checklist') return 'changed the checklist';
  if (e.field === 'deleted') return e.new ? 'deleted it' : 'restored it';
  if (e.field === 'doAt') return `moved the do-date ${short(e.old)} → ${short(e.new)}`;
  if (e.field === 'priority') return `changed priority p${e.old} → p${e.new}`;
  return `changed ${e.field}${e.field === 'descriptionMd' ? '' : `: ${short(e.old)} → ${short(e.new)}`}`;
}

export async function whatChangedFor(db: Firestore, actorId: string, opts: { since?: string; markSeen?: boolean; now?: () => Date } = {}) {
  const now = (opts.now ?? (() => new Date()))().toISOString();
  const cursorRef = col.inbox(db).doc(actorId);
  const cursor = (await cursorRef.get()).get('lastSeenAt') as string | undefined;
  // First call ever: look back a day rather than dumping all history.
  const since = opts.since ?? cursor ?? new Date(Date.parse(now) - 86400000).toISOString();

  const myBoards = new Set((await col.boards(db).where('ownerActorId', '==', actorId).get()).docs.map((d) => (d.data() as Board).id));
  const others = (who: string) => who !== actorId && who !== 'migration';

  const [evs, cms] = await Promise.all([
    db.collectionGroup('events').where('at', '>', since).where('at', '<=', now).get(),
    db.collectionGroup('comments').where('createdAt', '>', since).where('createdAt', '<=', now).get(),
  ]);
  const events = evs.docs.map((d) => d.data() as TicketEvent).filter((e) => others(e.actorId));
  const comments = cms.docs.map((d) => d.data() as Comment).filter((c) => others(c.authorActorId));

  const ids = [...new Set([...events.map((e) => e.ticketId), ...comments.map((c) => c.ticketId)])];
  const tickets = new Map<string, Ticket>();
  for (const id of ids) {
    const t = (await col.tickets(db).doc(id).get()).data() as Ticket | undefined;
    if (t && myBoards.has(t.boardId)) tickets.set(id, t);
  }

  const items: InboxItem[] = [...tickets.values()].map((t) => ({
    ticket: { id: t.id, title: t.title, status: t.status, priority: `p${t.priority}`, board: t.boardId },
    changes: events.filter((e) => e.ticketId === t.id).sort((a, b) => a.seq - b.seq).map((e) => ({ at: e.at, by: e.actorId, what: describe(e) })),
    comments: comments.filter((c) => c.ticketId === t.id).sort((a, b) => a.seq - b.seq).map((c) => ({ at: c.createdAt, by: c.authorActorId, body: c.bodyMd })),
  }));
  items.sort((a, b) => (a.changes[0]?.at ?? a.comments[0]?.at ?? '').localeCompare(b.changes[0]?.at ?? b.comments[0]?.at ?? ''));

  if (opts.markSeen !== false) await cursorRef.set({ lastSeenAt: now }, { merge: true });
  return { since, until: now, count: items.length, items };
}
