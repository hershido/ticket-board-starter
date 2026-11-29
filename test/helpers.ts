import { seedFleet } from '../src/fleet.js';
import { TicketService } from '../src/service/tickets.js';
import { openFirestore } from '../src/store/firestore.js';

export const db = openFirestore('demo-ticket-board');

/** Wipe the emulator and reseed the fleet. */
export async function reset() {
  const host = process.env.FIRESTORE_EMULATOR_HOST;
  if (!host) throw new Error('Run tests through `npm test` so the Firestore emulator is up');
  const r = await fetch(`http://${host}/emulator/v1/projects/demo-ticket-board/databases/(default)/documents`, { method: 'DELETE' });
  if (!r.ok) throw new Error(`emulator wipe failed: ${r.status}`);
  await seedFleet(db);
}

/** A service with a controllable clock. */
export function makeService(start = '2026-11-23T08:00:00Z') {
  let now = new Date(start);
  const svc = new TicketService(db, { now: () => now, publicUrl: 'https://tickets.example' });
  return {
    svc,
    setNow: (iso: string) => (now = new Date(iso)),
    advance: (ms: number) => (now = new Date(now.getTime() + ms)),
  };
}

export const base = { type: 'task', status: 'new', priority: 'p3' } as const;
