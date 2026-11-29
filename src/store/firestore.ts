import { initializeApp, getApps, type App } from 'firebase-admin/app';
import { getFirestore, type Firestore, type Transaction } from 'firebase-admin/firestore';
import type { Actor, Area, Board, Comment, Reminder, Ticket, TicketEvent } from '../domain/types.js';

/**
 * Firestore layout:
 *   actors/{actorId}
 *   boards/{boardId}                 (counter for short ids lives here)
 *   areas/{areaId}
 *   avatars/{board:<id> | area:<id>}  (avatar pictures, as small data URLs)
 *   tickets/{ticketId}               (checklist and sources inline)
 *   tickets/{id}/comments/{id}
 *   tickets/{id}/events/{id}         (append-only)
 *   tickets/{id}/reminders/{id}
 *   sourceIndex/{encoded source key} (one ticket per source ref; makes find_or_create idempotent)
 *
 * Clients never touch Firestore directly; firestore.rules denies everything.
 * All rules are enforced in the service layer, which runs with admin access.
 */
export function openFirestore(projectId = process.env.GCLOUD_PROJECT ?? 'demo-ticket-board'): Firestore {
  const app: App = getApps()[0] ?? initializeApp({ projectId });
  const db = getFirestore(app);
  return db;
}

export const col = {
  actors: (db: Firestore) => db.collection('actors'),
  boards: (db: Firestore) => db.collection('boards'),
  areas: (db: Firestore) => db.collection('areas'),
  avatars: (db: Firestore) => db.collection('avatars'),
  tickets: (db: Firestore) => db.collection('tickets'),
  comments: (db: Firestore, ticketId: string) => db.collection('tickets').doc(ticketId).collection('comments'),
  events: (db: Firestore, ticketId: string) => db.collection('tickets').doc(ticketId).collection('events'),
  reminders: (db: Firestore, ticketId: string) => db.collection('tickets').doc(ticketId).collection('reminders'),
  sourceIndex: (db: Firestore) => db.collection('sourceIndex'),
  /** Refused write attempts (permission tier violations). */
  denied: (db: Firestore) => db.collection('denied'),
  /** The owner's devices subscribed to Web Push. */
  pushSubs: (db: Firestore) => db.collection('pushSubs'),
  /** Todoist task id → ticket id, so the migration never imports a task twice. */
  legacyIndex: (db: Firestore) => db.collection('legacyIndex'),
  /** Per-bot cursor for what_changed_for_me. */
  inbox: (db: Firestore) => db.collection('inbox'),
  /** Per-bot doorbell state (last ring, pending ring). */
  doorbells: (db: Firestore) => db.collection('doorbells'),
};

/** Document ids can't contain "/". Source keys like "url:https://…" do. */
export const encodeKey = (k: string) => encodeURIComponent(k);

export async function getActor(db: Firestore, id: string): Promise<Actor | null> {
  const s = await col.actors(db).doc(id).get();
  return s.exists ? (s.data() as Actor) : null;
}

export async function listActors(db: Firestore): Promise<Actor[]> {
  return (await col.actors(db).get()).docs.map((d) => d.data() as Actor);
}

export async function listBoards(db: Firestore): Promise<Board[]> {
  return (await col.boards(db).get()).docs.map((d) => d.data() as Board);
}

export async function listAreas(db: Firestore, boardId?: string): Promise<Area[]> {
  const q = boardId ? col.areas(db).where('boardId', '==', boardId) : col.areas(db);
  return (await q.get()).docs.map((d) => d.data() as Area);
}

/** All non-deleted tickets. Fine at this scale (hundreds). */
export async function loadTickets(db: Firestore, opts: { openOnly: boolean }): Promise<Ticket[]> {
  // One equality filter only, so no composite index is needed; open/closed is filtered in memory.
  const all = (await col.tickets(db).where('deleted', '==', false).get()).docs.map((d) => d.data() as Ticket);
  return opts.openOnly ? all.filter((t) => t.status !== 'done' && t.status !== 'cancelled') : all;
}

export async function loadComments(db: Firestore, ticketId: string): Promise<Comment[]> {
  return (await col.comments(db, ticketId).orderBy('seq').get()).docs.map((d) => d.data() as Comment);
}

export async function loadEvents(db: Firestore, ticketId: string, limit: number): Promise<TicketEvent[]> {
  const s = await col.events(db, ticketId).orderBy('seq', 'desc').limit(limit).get();
  return s.docs.map((d) => d.data() as TicketEvent).reverse();
}

export async function loadReminders(db: Firestore, ticketId: string): Promise<Reminder[]> {
  return (await col.reminders(db, ticketId).get()).docs.map((d) => d.data() as Reminder);
}

export type Tx = Transaction;
