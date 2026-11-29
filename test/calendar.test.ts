import { beforeEach, describe, expect, it } from 'vitest';
import { desiredEvent, eventIdFor, GoogleCalendarClient, syncTicket, type CalendarClient, type CalendarEvent } from '../src/calendar/sync.js';
import type { Ticket } from '../src/domain/types.js';
import { col } from '../src/store/firestore.js';
import { base, db, makeService, reset } from './helpers.js';

/** An in-memory calendar that behaves like Google's for upsert/remove. */
function fakeCalendar() {
  const events = new Map<string, CalendarEvent>();
  const client: CalendarClient = {
    upsert: async (id, e) => void events.set(id, e),
    remove: async (id) => void events.delete(id),
  };
  return { events, client };
}
const raw = async (id: string) => (await col.tickets(db).doc(id).get()).data() as Ticket;
const APP = 'https://tickets.example';
const botName = async (b: string) => ({ dose: 'Dose', errol: 'Errol', kiddo: 'Kiddo' })[b] ?? b;

/** Run a service call and feed the before/after documents to the sync, like the Firestore trigger does. */
async function step(id: string | null, cal: ReturnType<typeof fakeCalendar>, op: () => Promise<{ id: string }>) {
  const before = id ? await raw(id) : undefined;
  const r = await op();
  const after = await raw(r.id);
  await syncTicket(before, after.deleted && before?.deleted ? after : after, { client: cal.client, botName, appUrl: APP });
  return r.id;
}

beforeEach(reset);

describe('Google Calendar one-way sync (§4.3, §8.7, §8.8)', () => {
  it('creates 10:00–10:45 Jerusalem, moves it, removes it when cleared, and prefixes ✓ when done', async () => {
    const { svc } = makeService();
    const cal = fakeCalendar();
    const id = await step(null, cal, () => svc.createTicket('dose', { ...base, board: 'dose', title: 'Pharmacy', do_at: '2026-12-01T10:00', duration_min: 45 }));
    const ev = () => cal.events.get(eventIdFor(id));
    expect(ev()).toMatchObject({
      summary: '[Dose] Pharmacy',
      start: { dateTime: '2026-12-01T08:00:00.000Z', timeZone: 'Asia/Jerusalem' }, // 10:00 local (UTC+2)
      end: { dateTime: '2026-12-01T08:45:00.000Z', timeZone: 'Asia/Jerusalem' },
    });
    expect(ev()!.description).toContain(`${APP}/#/t/${id}`);

    await step(id, cal, () => svc.updateTicket('dose', id, { do_at: '2026-12-01T11:00' }));
    expect(ev()!.start.dateTime).toBe('2026-12-01T09:00:00.000Z');

    await step(id, cal, () => svc.closeTicket('dose', id));
    expect(ev()).toMatchObject({ summary: '✓ [Dose] Pharmacy', transparency: 'transparent' });

    await step(id, cal, () => svc.reopenTicket('dose', id));
    await step(id, cal, () => svc.updateTicket('dose', id, { do_at: null, duration_min: null }));
    expect(ev()).toBeUndefined();
  });

  it('never syncs date-only tickets', async () => {
    const { svc } = makeService();
    const cal = fakeCalendar();
    await step(null, cal, () => svc.createTicket('errol', { ...base, board: 'errol', title: 'Groceries', do_at: '2026-12-01' }));
    expect(cal.events.size).toBe(0);
  });

  it('removes the event on cancel and on delete; defaults to 30 minutes; renames on handoff', async () => {
    const { svc } = makeService();
    const cal = fakeCalendar();
    const a = await step(null, cal, () => svc.createTicket('errol', { ...base, board: 'errol', title: 'Plumber', do_at: '2026-12-02T09:00' }));
    const e = cal.events.get(eventIdFor(a))!;
    expect(Date.parse(e.end.dateTime) - Date.parse(e.start.dateTime)).toBe(30 * 60000);

    await step(a, cal, () => svc.moveTicket('errol', a, { owner: 'kiddo' }, 'kids thing'));
    expect(cal.events.get(eventIdFor(a))!.summary).toBe('[Kiddo] Plumber');

    await step(a, cal, () => svc.setStatus('kiddo', a, 'cancelled'));
    expect(cal.events.has(eventIdFor(a))).toBe(false);

    const b = await step(null, cal, () => svc.createTicket('errol', { ...base, board: 'errol', title: 'Electrician', do_at: '2026-12-03T09:00' }));
    await step(b, cal, () => svc.deleteTicket('errol', b, 'Ido: duplicate'));
    expect(cal.events.has(eventIdFor(b))).toBe(false);
  });

  it('ignores changes that do not affect the event (comments, checklist)', async () => {
    const { svc } = makeService();
    const calls: string[] = [];
    const client: CalendarClient = { upsert: async (id) => void calls.push(`up ${id}`), remove: async (id) => void calls.push(`rm ${id}`) };
    const t = await svc.createTicket('dose', { ...base, board: 'dose', title: 'x', do_at: '2026-12-01T10:00' });
    const before = await raw(t.id);
    await svc.addComment('dose', t.id, 'hello');
    expect(await syncTicket(before, await raw(t.id), { client, botName, appUrl: APP })).toBe('skip');
    expect(calls).toEqual([]);
  });

  it('uses Google-valid event ids and never asks Google to send invites', async () => {
    expect(eventIdFor('ERR-42')).toMatch(/^[a-v0-9]{5,1024}$/);
    const seen: string[] = [];
    const fake = (async (url: string | URL | Request) => {
      const u = String(url);
      seen.push(u);
      if (u.includes('metadata')) return new Response(JSON.stringify({ access_token: 't', expires_in: 3600 }));
      return new Response('{}', { status: u.includes('POST') ? 200 : 404 });
    }) as typeof fetch;
    const g = new GoogleCalendarClient('cal@group.calendar.google.com', fake);
    await g.remove('tbabc');
    expect(seen.filter((u) => u.includes('/calendar/v3/')).every((u) => u.includes('sendUpdates=none'))).toBe(true);
    const t = { id: 'X-1', deleted: false, status: 'new', doAt: { kind: 'datetime', utc: '2026-12-01T08:00:00Z' }, durationMin: null, title: 't' } as Ticket;
    expect(desiredEvent(t, 'Errol', APP)).not.toHaveProperty('attendees');
  });
});

describe('Google rate limits', () => {
  it('backs off and retries a throttled write, then succeeds', async () => {
    let n = 0;
    const fake = (async (url: string | URL | Request) => {
      if (String(url).includes('metadata')) return new Response(JSON.stringify({ access_token: 't', expires_in: 3600 }));
      n++;
      if (n < 3) return new Response(JSON.stringify({ error: { errors: [{ domain: 'usageLimits', reason: 'rateLimitExceeded' }] } }), { status: 403 });
      return new Response('{}', { status: 200 });
    }) as typeof fetch;
    const g = new GoogleCalendarClient('cal', fake, 4, 1);
    const t = { id: 'X-1', deleted: false, status: 'new', doAt: { kind: 'datetime', utc: '2026-12-01T08:00:00Z' }, durationMin: null, title: 't' } as Ticket;
    await g.upsert('tbx', desiredEvent(t, 'Errol', APP)!);
    expect(n).toBe(3);
  });

  it('marks a lasting rate limit as retryable and a permission error as not', async () => {
    const { CalendarError } = await import('../src/calendar/sync.js');
    const mk = (status: number, body: string) =>
      new GoogleCalendarClient('cal', (async (url: string | URL | Request) =>
        String(url).includes('metadata') ? new Response(JSON.stringify({ access_token: 't', expires_in: 3600 })) : new Response(body, { status })) as typeof fetch, 1, 1);
    const t = { id: 'X-1', deleted: false, status: 'new', doAt: { kind: 'datetime', utc: '2026-12-01T08:00:00Z' }, durationMin: null, title: 't' } as Ticket;
    const e1 = await mk(403, '{"error":{"errors":[{"domain":"usageLimits"}]}}').upsert('a', desiredEvent(t, 'E', APP)!).catch((e) => e);
    expect(e1).toBeInstanceOf(CalendarError);
    expect(e1.retryable).toBe(true);
    const e2 = await mk(403, '{"error":{"errors":[{"domain":"global","reason":"forbidden"}]}}').upsert('a', desiredEvent(t, 'E', APP)!).catch((e) => e);
    expect(e2.retryable).toBe(false);
  });
});
