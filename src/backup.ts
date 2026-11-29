import type { Firestore } from 'firebase-admin/firestore';
import type { TicketService } from './service/tickets.js';
import { col, encodeKey } from './store/firestore.js';

export type Dump = Awaited<ReturnType<TicketService['exportAll']>>;

/**
 * Restore a nightly backup into an EMPTY database (acceptance test 14).
 * Rebuilds the source index from the tickets. Refuses if tickets already exist.
 */
export async function restoreDump(db: Firestore, dump: Dump) {
  const existing = await col.tickets(db).limit(1).get();
  if (!existing.empty) throw new Error('refusing to restore: the database already has tickets');

  const writer = db.bulkWriter();
  for (const a of dump.actors) writer.set(col.actors(db).doc(String(a.id)), a);
  for (const b of dump.boards) writer.set(col.boards(db).doc(String(b.id)), b);
  for (const a of dump.areas) writer.set(col.areas(db).doc(String(a.id)), a);
  for (const p of dump.avatars ?? []) writer.set(col.avatars(db).doc(String(p.key)), p);
  for (const row of dump.tickets) {
    const { comments, events, reminders, ...t } = row;
    writer.set(col.tickets(db).doc(t.id), t);
    for (const c of comments) writer.set(col.comments(db, t.id).doc(String(c.id)), c);
    for (const e of events) writer.set(col.events(db, t.id).doc(String(e.id)), e);
    for (const r of reminders) writer.set(col.reminders(db, t.id).doc(String(r.id)), r);
    if (!t.deleted) for (const k of t.sourceKeys) writer.set(col.sourceIndex(db).doc(encodeKey(k)), { ticketId: t.id });
  }
  await writer.close();
  return { tickets: dump.tickets.length };
}
