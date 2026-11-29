import type { Firestore } from 'firebase-admin/firestore';
import type { Actor, Board } from './domain/types.js';
import { col } from './store/firestore.js';
import { INSTANCE, OWNER_ID, OWNER_NAME } from './instance.js';

/** Actors and boards, built from instance.json. Areas come from the bots (or a migration). */
export const FLEET_ACTORS: Actor[] = [
  { id: OWNER_ID, kind: 'human', name: OWNER_NAME, active: true },
  ...(INSTANCE.migrationActor ? [{ id: 'migration', kind: 'system' as const, name: 'migrated (bot unknown)', active: true }] : []),
  ...INSTANCE.bots.map((b): Actor => ({ id: b.id, kind: 'bot', name: b.name, active: true, ...(b.readOnly ? { readOnly: true } : {}), ...(b.grokAgentId ? { grokAgentId: b.grokAgentId } : {}) })),
];

export const FLEET_BOARDS: Board[] = [
  ...(INSTANCE.triage ? [{ id: 'triage', ownerActorId: INSTANCE.triage.owner, name: INSTANCE.triage.name, prefix: INSTANCE.triage.prefix, counter: 0, isTriage: true }] : []),
  ...INSTANCE.bots.filter((b) => b.prefix && !b.readOnly).map((b): Board => ({ id: b.id, ownerActorId: b.id, name: b.name, prefix: b.prefix!, counter: 0 })),
];

/**
 * Create missing actors and boards. Never touches existing ones, so edits made
 * later (deactivating a bot, a board's counter) survive. Safe to run on every cold start.
 */
export async function seedFleet(db: Firestore) {
  const [actors, boards] = await Promise.all([col.actors(db).get(), col.boards(db).get()]);
  const haveA = new Set(actors.docs.map((d) => d.id));
  const haveB = new Set(boards.docs.map((d) => d.id));
  const missingA = FLEET_ACTORS.filter((a) => !haveA.has(a.id));
  const missingB = FLEET_BOARDS.filter((b) => !haveB.has(b.id));
  if (!missingA.length && !missingB.length) return { added: 0 };
  const batch = db.batch();
  for (const a of missingA) batch.set(col.actors(db).doc(a.id), a);
  for (const b of missingB) batch.set(col.boards(db).doc(b.id), b);
  await batch.commit();
  return { added: missingA.length + missingB.length };
}
