// After switching the calendar sync on: give every existing timed ticket a
// calendar event by touching it (the syncCalendar trigger does the rest).
// Usage: npm run calendar:backfill -- --live   (needs Google credentials, see DEPLOY.md)
import type { Ticket } from '../src/domain/types.js';
import { col, openFirestore } from '../src/store/firestore.js';
import { liveProject } from './project.js';

const live = process.argv.includes('--live');
if (!live && !process.env.FIRESTORE_EMULATOR_HOST) throw new Error('Not on the emulator. Pass --live for the real board.');
const db = openFirestore(live ? liveProject() : 'demo-ticket-board');
const tickets = (await col.tickets(db).where('deleted', '==', false).get()).docs.map((d) => d.data() as Ticket);
const timed = tickets.filter((t) => t.doAt?.kind === 'datetime' && t.status !== 'cancelled');
// Slowly: Google Calendar rejects bursts of writes to one calendar.
const delayMs = Number(process.argv.find((a) => a.startsWith('--delay='))?.slice(8) ?? 2000);
for (const [i, t] of timed.entries()) {
  await col.tickets(db).doc(t.id).update({ calTouchedAt: new Date().toISOString() });
  process.stdout.write(`\r${i + 1}/${timed.length} ${t.id}   `);
  await new Promise((ok) => setTimeout(ok, delayMs));
}
console.log(`\nTouched ${timed.length} timed ticket(s) of ${tickets.length}; the calendar trigger creates their events.`);
