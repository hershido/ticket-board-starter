// Local preview of the web app against the emulators, with sample tickets.
// Run via: npm run dev:ui  (starts Firestore + Auth emulators, then this script)
import { seedFleet } from '../src/fleet.js';
import { buildApp } from '../src/http.js';
import { TicketService } from '../src/service/tickets.js';
import { openFirestore } from '../src/store/firestore.js';

const port = Number(process.env.PORT ?? 5055);
const db = openFirestore('demo-ticket-board');
const svc = new TicketService(db);
await seedFleet(db);

if ((await svc.findTickets({ include_closed: true })).total === 0) {
  const b = { type: 'task', status: 'new', priority: 'p3' } as const;
  const today = new Date().toISOString().slice(0, 10);
  await svc.createTicket('dose', { ...b, board: 'dose', title: 'לבחור מרפאה לבדיקת דם', status: 'wait-ido', priority: 'p2', description: 'שתי אפשרויות: מכבי רמת אביב (יום א׳ 8:00) או כללית צפון (יום ב׳ 7:30). איזו?' });
  const home = await svc.createArea('ido', { board: 'errol', name: 'Home' });
  const repairs = await svc.createArea('ido', { board: 'errol', name: 'Repairs', parent: home.id });
  const groceries = await svc.createArea('ido', { board: 'errol', name: 'קניות', parent: home.id });
  await svc.createArea('ido', { board: 'errol', name: 'Car' });
  const school = await svc.createArea('ido', { board: 'kiddo', name: 'School' });
  await svc.createTicket('errol', { ...b, board: 'errol', area: groceries.id, title: 'קניות לשבת', checklist: ['חלב', 'לחם', 'ביצים', 'עגבניות'], do_at: `${today}T18:00` });
  await svc.createTicket('errol', { ...b, board: 'errol', area: repairs.id, title: 'Call the plumber about the leak', priority: 'p1', deadline: today });
  await svc.createTicket('errol', { ...b, board: 'errol', area: repairs.id, title: 'Quotes for balcony paint', status: 'doing', priority: 'p2', checklist: ['Avi', 'Moshe', 'Dana'] });
  await svc.createTicket('errol', { ...b, board: 'errol', area: home.id, title: 'Which day suits the electrician?', status: 'wait-ido', description: 'Sun or Tue?' });
  await svc.createTicket('kiddo', { ...b, board: 'kiddo', area: school.id, title: 'Parent meeting', do_at: `${today}T16:00` });
  await svc.createTicket('billy', { ...b, board: 'billy', title: 'Invoice for October gigs', priority: 'p1', deadline: today });
  await svc.createTicket('fader', { ...b, board: 'fader', title: 'Confirm load-in time with the venue', status: 'wait-ext' });
  await svc.createTicket('peter', { ...b, board: 'peter', title: 'Mix notes for the new single', status: 'doing' });
  await svc.createTicket('kiddo', { ...b, board: 'kiddo', title: 'הרשמה לחוג שחייה', deadline: '2026-11-20', priority: 'p3' });
  await svc.createTicket('odi', { ...b, board: 'triage', title: 'Unsorted: email from the bank', type: 'ask', sources: [{ ref: 'gmail:demo123', note: 'The bank' }] });
  const day = (n: number) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);
  await svc.createTicket('dose', { ...b, board: 'dose', title: 'Morning meds', priority: 'p1', do_at: `${day(1)}T08:00`, duration_min: 15 });
  await svc.createTicket('peter', { ...b, board: 'peter', title: 'Call bank about the loan', priority: 'p2', do_at: `${day(1)}T10:00`, duration_min: 60 });
  await svc.createTicket('fader', { ...b, board: 'fader', title: 'Soundcheck plan', do_at: `${day(1)}T10:30`, duration_min: 45 });
  await svc.createTicket('kiddo', { ...b, board: 'kiddo', title: 'טופס טיול שנתי', priority: 'p2', do_at: day(2) });
  await svc.createTicket('billy', { ...b, board: 'billy', title: 'Tax form', priority: 'p1', deadline: day(3) });
  await svc.createTicket('pasha', { ...b, board: 'pasha', title: 'Renew passport', do_at: day(-2) });
  await svc.createTicket('errol', { ...b, board: 'errol', title: 'Sort old photos', priority: 'p4' });
  await svc.createTicket('errol', { ...b, board: 'errol', title: 'Gift ideas for a birthday', priority: 'p3' });
  const done = await svc.createTicket('pasha', { ...b, board: 'pasha', title: 'Upload passport scan' });
  await svc.closeTicket('pasha', done.id, 'Uploaded to the portal');
  console.log('seeded sample tickets');
}

const app = buildApp(svc, {
  fleetKey: 'dev-fleet-key-0123456789abcdef',
  ui: { allowedEmails: ['ido@example.com'] },
  staticDir: 'web/public',
});
app.get('/local-config.json', (_req, res) => {
  res.json({ apiKey: 'demo-key', authDomain: 'localhost', projectId: 'demo-ticket-board', authEmulator: `http://${process.env.FIREBASE_AUTH_EMULATOR_HOST}` });
});
app.listen(port, () => console.log(`web app on http://localhost:${port}`));
