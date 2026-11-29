import { beforeEach, describe, expect, it } from 'vitest';
import { flushDeferred, parseDoorbells, ring, RING_WINDOW_MS, whoToRing } from '../src/doorbell/doorbell.js';
import type { Ticket } from '../src/domain/types.js';
import { whatChangedFor } from '../src/service/inbox.js';
import { col } from '../src/store/firestore.js';
import { base, db, makeService, reset } from './helpers.js';

beforeEach(reset);
const raw = async (id: string) => (await col.tickets(db).doc(id).get()).data() as Ticket;
const owners: Record<string, string> = { errol: 'errol', kiddo: 'kiddo', peter: 'peter', triage: 'odi', odi: 'odi' };
const ownerOf = (b: string) => owners[b];

describe('who gets rung (only changes the bot should act on)', () => {
  const H = { allowHuman: true };
  /** Run a change and return what the doorbell decides for it. */
  async function decide(svc: ReturnType<typeof makeService>['svc'], advance: (ms: number) => void, id: string, change: () => Promise<unknown>) {
    const before = await raw(id);
    advance(1000);
    await change();
    const hit = whoToRing(before, await raw(id), ownerOf);
    return hit ? `${hit.bot}: ${hit.reasons.join(', ')}` : 'quiet';
  }

  it('taps for: new ticket, handoff, comment, answer, reopen, date/deadline/priority changes', async () => {
    const { svc, advance } = makeService();
    const created = await svc.createTicket('ido', { ...base, board: 'errol', title: 'Plumber' }, H);
    expect(whoToRing(undefined, await raw(created.id), ownerOf)).toEqual({ bot: 'errol', reasons: ['new ticket'] });
    const id = created.id;
    expect(await decide(svc, advance, id, () => svc.addComment('ido', id, 'call him first', H))).toBe('errol: new comment');
    expect(await decide(svc, advance, id, () => svc.updateTicket('ido', id, { do_at: '2026-12-01T10:00' }, undefined, H))).toBe('errol: do-date changed');
    expect(await decide(svc, advance, id, () => svc.updateTicket('ido', id, { deadline: '2026-12-02' }, undefined, H))).toBe('errol: deadline changed');
    expect(await decide(svc, advance, id, () => svc.updateTicket('ido', id, { priority: 'p1' }, undefined, H))).toBe('errol: priority changed');

    await svc.updateTicket('errol', id, { description: 'Which day suits you?' });
    await svc.setStatus('errol', id, 'wait-ido');
    expect(await decide(svc, advance, id, () => svc.setStatus('ido', id, 'assigned', undefined, undefined, H))).toBe('errol: Ido answered');

    await svc.closeTicket('errol', id);
    expect(await decide(svc, advance, id, () => svc.reopenTicket('ido', id, undefined, undefined, H))).toBe('errol: reopened');
    expect(await decide(svc, advance, id, () => svc.moveTicket('errol', id, { owner: 'kiddo' }, 'kids thing'))).toBe('kiddo: handed to you, new comment');
  });

  it('stays quiet for: done, cancelled, checklist ticks, small edits, own changes', async () => {
    const { svc, advance } = makeService();
    const t = await svc.createTicket('errol', { ...base, board: 'errol', title: 'Groceries', checklist: ['חלב'] });
    expect(whoToRing(undefined, await raw(t.id), ownerOf)).toBeNull(); // own new ticket
    expect(await decide(svc, advance, t.id, () => svc.checklistSet('ido', t.id, 'חלב', true, undefined, H))).toBe('quiet');
    expect(await decide(svc, advance, t.id, () => svc.updateTicket('ido', t.id, { title: 'Groceries for Shabbat' }, undefined, H))).toBe('quiet');
    expect(await decide(svc, advance, t.id, () => svc.updateTicket('errol', t.id, { priority: 'p1' }))).toBe('quiet'); // own change
    expect(await decide(svc, advance, t.id, () => svc.closeTicket('ido', t.id, undefined, undefined, H))).toBe('quiet');
    const u = await svc.createTicket('errol', { ...base, board: 'errol', title: 'x' });
    expect(await decide(svc, advance, u.id, () => svc.setStatus('ido', u.id, 'cancelled', undefined, undefined, H))).toBe('quiet');
  });

  it('stays quiet for the migration and the calendar backfill touch', async () => {
    const { svc } = makeService();
    const t = await svc.createTicket('errol', { ...base, board: 'errol', title: 'x' });
    const r = await raw(t.id);
    expect(whoToRing(r, { ...r, lastActorId: 'migration', updatedAt: 'later', priority: 1 }, ownerOf)).toBeNull();
    expect(whoToRing({ ...r, lastActorId: 'ido' }, { ...r, lastActorId: 'ido', calTouchedAt: 'now' } as Ticket, ownerOf)).toBeNull();
  });
});

describe('ringing', () => {
  const bells = parseDoorbells(JSON.stringify({ errol: { url: 'https://grok.example/hook/abc', header: 'Authorization', value: 'Bearer k' } }));

  it('rings once per window, defers the rest, and flushes one ring after the window', async () => {
    const sent: string[] = [];
    const send = async (bot: string) => (sent.push(bot), 200);
    const t0 = new Date('2026-11-23T10:00:00Z');
    expect(await ring(db, 'errol', bells, { send, now: t0 })).toBe('rung');
    expect(await ring(db, 'errol', bells, { send, now: new Date(t0.getTime() + 10000) })).toBe('deferred');
    expect(await ring(db, 'errol', bells, { send, now: new Date(t0.getTime() + 20000) })).toBe('deferred');
    expect(await flushDeferred(db, bells, { send, now: new Date(t0.getTime() + 60000) })).toEqual({}); // window not over
    expect(await flushDeferred(db, bells, { send, now: new Date(t0.getTime() + RING_WINDOW_MS + 1000) })).toEqual({ errol: 'rung' });
    expect(sent).toEqual(['errol', 'errol']);
    expect(await flushDeferred(db, bells, { send, now: new Date(t0.getTime() + RING_WINDOW_MS * 3) })).toEqual({});
  });

  it('skips bots without a doorbell and refuses non-https addresses', async () => {
    expect(await ring(db, 'kiddo', bells, { send: async () => 200 })).toBe('no-doorbell');
    expect(() => parseDoorbells(JSON.stringify({ x: { url: 'http://insecure', header: 'A', value: 'b' } }))).toThrow(/https/);
  });
});

describe('what_changed_for_me', () => {
  it('lists what others did on my boards since I last looked, then nothing', async () => {
    const { svc, setNow } = makeService('2026-11-23T10:00:00Z');
    const t = await svc.createTicket('errol', { ...base, board: 'errol', title: 'Groceries', checklist: ['חלב'] });
    await whatChangedFor(db, 'errol', { now: () => new Date('2026-11-23T10:00:30Z') }); // start the cursor

    setNow('2026-11-23T10:01:00Z');
    await svc.checklistSet('ido', t.id, 'חלב', true, undefined, { allowHuman: true });
    setNow('2026-11-23T10:02:00Z');
    await svc.addComment('peter', t.id, 'got milk too');
    setNow('2026-11-23T10:03:00Z');
    await svc.updateTicket('errol', t.id, { priority: 'p1' }); // own change: not listed

    const r = await whatChangedFor(db, 'errol', { now: () => new Date('2026-11-23T10:04:00Z') });
    expect(r.count).toBe(1);
    expect(r.items[0]!.changes).toEqual([{ at: '2026-11-23T10:01:00.000Z', by: 'ido', what: 'changed the checklist' }]);
    expect(r.items[0]!.comments).toEqual([{ at: '2026-11-23T10:02:00.000Z', by: 'peter', body: 'got milk too' }]);
    expect((await whatChangedFor(db, 'errol', { now: () => new Date('2026-11-23T10:05:00Z') })).count).toBe(0);
  });

  it('shows a handed-in ticket to its new owner, and Odi sees both its boards', async () => {
    const { svc, setNow } = makeService('2026-11-23T10:00:00Z');
    await whatChangedFor(db, 'kiddo', { now: () => new Date('2026-11-23T10:00:30Z') });
    await whatChangedFor(db, 'odi', { now: () => new Date('2026-11-23T10:00:30Z') });
    setNow('2026-11-23T10:01:00Z');
    const t = await svc.createTicket('errol', { ...base, board: 'errol', title: 'Swim class' });
    await svc.moveTicket('errol', t.id, { owner: 'kiddo' }, 'kids thing');
    const u = await svc.createTicket('ido', { ...base, board: 'triage', title: 'Unsorted' }, { allowHuman: true });

    const k = await whatChangedFor(db, 'kiddo', { now: () => new Date('2026-11-23T10:02:00Z') });
    expect(k.items.map((i) => i.ticket.id)).toEqual([t.id]);
    expect(k.items[0]!.changes.map((c) => c.what)).toContain('handed it from errol to kiddo');
    const o = await whatChangedFor(db, 'odi', { now: () => new Date('2026-11-23T10:02:00Z') });
    expect(o.items.map((i) => i.ticket.id)).toEqual([u.id]);
  });
});
