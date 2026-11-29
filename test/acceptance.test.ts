import { beforeEach, describe, expect, it } from 'vitest';
import { base, db, makeService, reset } from './helpers.js';

// Acceptance tests for the board's rules.

beforeEach(reset);

describe('§8.1 required fields and vocabulary', () => {
  it('rejects a ticket without type, status or priority', async () => {
    const { svc } = makeService();
    await expect(svc.createTicket('errol', { board: 'errol', title: 'x' } as never)).rejects.toThrow(/type must be one of/);
    await expect(svc.createTicket('errol', { board: 'errol', title: 'x', type: 'task', priority: 'p3' } as never)).rejects.toThrow(/status must be one of/);
    await expect(svc.createTicket('errol', { board: 'errol', title: 'x', type: 'task', status: 'new' } as never)).rejects.toThrow(/priority/);
  });
  it('rejects an out-of-vocabulary status, on create and later', async () => {
    const { svc } = makeService();
    await expect(svc.createTicket('errol', { ...base, board: 'errol', title: 'x', status: 'errand' as never })).rejects.toThrow(/status must be one of: new, assigned, doing, wait-ido, wait-ext, done, cancelled/);
    const t = await svc.createTicket('errol', { ...base, board: 'errol', title: 'x' });
    await expect(svc.setStatus('errol', t.id, 'waiting' as never)).rejects.toThrow(/status must be one of/);
  });
  it('issues short ids per board', async () => {
    const { svc } = makeService();
    const a = await svc.createTicket('errol', { ...base, board: 'errol', title: 'a' });
    const b = await svc.createTicket('errol', { ...base, board: 'errol', title: 'b' });
    const c = await svc.createTicket('kiddo', { ...base, board: 'kiddo', title: 'c' });
    expect([a.id, b.id, c.id]).toEqual(['ERR-1', 'ERR-2', 'KID-1']);
  });
  it('rejects an unknown actor and a human actor over the bot path', async () => {
    const { svc } = makeService();
    await expect(svc.createTicket('mallory', { ...base, board: 'errol', title: 'x' })).rejects.toThrow(/unknown actor "mallory"/);
    await expect(svc.createTicket('ido', { ...base, board: 'errol', title: 'x' })).rejects.toThrow(/human account/);
  });
});

describe('§8.2 permission tiers are enforced and logged', () => {
  it('blocks Errol on Peter\'s board without approval_ref, logs the attempt, then allows it with one', async () => {
    const { svc } = makeService();
    const t = await svc.createTicket('peter', { ...base, board: 'peter', title: 'Mix the single' });
    await expect(svc.updateTicket('errol', t.id, { priority: 'p1' })).rejects.toThrow(/Errol may not edit tickets on board Peter without approval_ref/);

    const denied = await svc.listDenied();
    expect(denied).toHaveLength(1);
    expect(denied[0]).toMatchObject({ actorId: 'errol', action: 'edit', boardId: 'peter', ticketId: t.id });

    const ok = await svc.updateTicket('errol', t.id, { priority: 'p1' }, 'Ido on WhatsApp 2026-11-23 10:14');
    expect(ok.priority).toBe('p1');
    const full = await svc.getTicket(t.id);
    const ev = full.history.find((e) => e.field === 'priority');
    expect(ev).toMatchObject({ actor: 'errol', old: 3, new: 1, approval_ref: 'Ido on WhatsApp 2026-11-23 10:14' });
  });
  it('lets another bot comment but not close', async () => {
    const { svc } = makeService();
    const t = await svc.createTicket('peter', { ...base, board: 'peter', title: 'x' });
    await svc.addComment('errol', t.id, 'FYI the studio called');
    await expect(svc.closeTicket('errol', t.id)).rejects.toThrow(/approval_ref/);
  });
  it('lets Odi create in Triage and move out of it; other bots cannot create there', async () => {
    const { svc } = makeService();
    const t = await svc.createTicket('odi', { ...base, board: 'triage', title: 'Unsorted thing' });
    expect(t.id).toBe('TRI-1');
    await expect(svc.createTicket('errol', { ...base, board: 'triage', title: 'y' })).rejects.toThrow(/approval_ref/);
    const moved = await svc.moveTicket('odi', t.id, { owner: 'errol' }, 'Household errand');
    expect(moved.owner).toBe('errol');
  });
  it('keeps Sorter read-only but lets it look up sources', async () => {
    const { svc } = makeService();
    await svc.createTicket('errol', { ...base, board: 'errol', title: 'x', sources: [{ ref: 'gmail:m1' }] });
    await expect(svc.createTicket('sorter', { ...base, board: 'errol', title: 'y' })).rejects.toThrow(/read-only/);
    expect((await svc.findBySource('gmail:m1'))?.id).toBe('ERR-1');
  });
});

describe('§8.3 handoff keeps everything', () => {
  it('moves Errol → Kiddo with the same id, comments, history and sources', async () => {
    const { svc } = makeService();
    const t = await svc.createTicket('errol', { ...base, board: 'errol', title: 'Sign up for swim class', sources: [{ ref: 'wa:XYZ' }] });
    await svc.addComment('errol', t.id, 'Found the form');
    const moved = await svc.moveTicket('errol', t.id, { owner: 'kiddo' }, 'Kids activity, belongs to Kiddo');
    expect(moved.id).toBe(t.id);
    expect(moved.status).toBe('assigned');

    const full = await svc.getTicket(t.id);
    expect(full.comments.map((c) => c.body)).toEqual(['Found the form', 'Handed to Kiddo: Kids activity, belongs to Kiddo']);
    expect(full.sources.map((s) => s.ref)).toEqual(['wa:XYZ']);
    expect(full.history.some((e) => e.field === 'boardId' && e.old === 'errol' && e.new === 'kiddo')).toBe(true);

    const kiddo = await svc.findTickets({ owner: 'kiddo' });
    expect(kiddo.tickets.map((x) => x.id)).toEqual([t.id]);
    expect((await svc.findTickets({ owner: 'errol' })).total).toBe(0);
  });
  it('stops a bot from moving a ticket it does not own', async () => {
    const { svc } = makeService();
    const t = await svc.createTicket('peter', { ...base, board: 'peter', title: 'x' });
    await expect(svc.moveTicket('errol', t.id, { owner: 'errol' }, 'mine now')).rejects.toThrow(/only that board's owner/);
  });
});

describe('§8.4 idempotent create', () => {
  it('returns one ticket when find_or_create is called twice with the same source', async () => {
    const { svc } = makeService();
    const input = { ...base, board: 'errol', title: 'Fix the boiler', sources: [{ ref: 'wa:ABC' }] };
    const a = await svc.findOrCreateTicket('errol', 'source_ref', input);
    const b = await svc.findOrCreateTicket('errol', 'source_ref', input);
    expect(a.created).toBe(true);
    expect(b.created).toBe(false);
    expect(b.ticket.id).toBe(a.ticket.id);
    expect((await svc.findTickets({})).total).toBe(1);
  });
  it('survives two concurrent calls', async () => {
    const { svc } = makeService();
    const input = { ...base, board: 'errol', title: 'Race', sources: [{ ref: 'gmail:RACE' }] };
    const [a, b] = await Promise.all([svc.findOrCreateTicket('errol', 'source_ref', input), svc.findOrCreateTicket('errol', 'source_ref', input)]);
    expect(a.ticket.id).toBe(b.ticket.id);
    expect((await svc.findTickets({})).total).toBe(1);
  });
  it('matches by normalized title among open tickets on the same board', async () => {
    const { svc } = makeService();
    const a = await svc.findOrCreateTicket('errol', 'title', { ...base, board: 'errol', title: 'קניות לשבת' });
    const b = await svc.findOrCreateTicket('errol', 'title', { ...base, board: 'errol', title: '  קניות  לשבת! ' });
    expect(b).toMatchObject({ created: false, ticket: { id: a.ticket.id } });
  });
  it('refuses to attach one source to two tickets', async () => {
    const { svc } = makeService();
    await svc.createTicket('errol', { ...base, board: 'errol', title: 'a', sources: [{ ref: 'gmail:dup' }] });
    const b = await svc.createTicket('errol', { ...base, board: 'errol', title: 'b' });
    await expect(svc.addSource('errol', b.id, { ref: 'gmail:dup' })).rejects.toThrow(/already on ticket ERR-1/);
  });
});

describe('§8.5 authorship and history', () => {
  it('records the comment author and a server timestamp, and who changed which field', async () => {
    const { svc, setNow } = makeService('2026-11-23T08:00:00Z');
    const t = await svc.createTicket('billy', { ...base, board: 'billy', title: 'Invoice for October' });
    setNow('2026-11-23T09:30:00Z');
    await svc.setStatus('billy', t.id, 'doing', 'Started drafting');
    const full = await svc.getTicket(t.id);
    expect(full.comments[0]).toMatchObject({ author: 'billy', body: 'Started drafting', created_at: '2026-11-23T09:30:00.000Z' });
    expect(full.history.find((e) => e.field === 'status')).toMatchObject({ actor: 'billy', old: 'new', new: 'doing', at: '2026-11-23T09:30:00.000Z' });
    expect(full.status_since).toBe('2026-11-23T09:30:00.000Z');
  });
});

describe('§8.6 board view order', () => {
  it('orders wait-ido, urgent, doing, wait-ext, overdue, open, recently closed', async () => {
    const { svc } = makeService('2026-11-23T08:00:00Z');
    const mk = (board: string, title: string, extra: Record<string, unknown>) =>
      svc.createTicket(board, { ...base, board, title, ...extra } as never);
    await mk('errol', 'open-p3', {});
    await mk('errol', 'overdue', { deadline: '2026-11-20' });
    await mk('fader', 'wait-ext', { status: 'wait-ext' });
    await mk('peter', 'doing', { status: 'doing' });
    await mk('billy', 'urgent', { priority: 'p1' });
    await mk('dose', 'wait-ido', { status: 'wait-ido', description: 'Pick a clinic: A or B' });
    const done = await mk('kiddo', 'closed', {});
    await svc.closeTicket('kiddo', done.id);

    const view = await svc.boardView(2);
    const titles = view.sections.flatMap((s) => s.owners.flatMap((o) => o.tickets.map((t) => `${s.section}:${t.title}`)));
    expect(titles).toEqual([
      'wait-ido:wait-ido',
      'urgent:urgent',
      'doing:doing',
      'wait-ext:wait-ext',
      'overdue:overdue',
      'open:open-p3',
      'recently-closed:closed',
    ]);
  });
});

describe('§8.9 wait-ido needs a description', () => {
  it('rejects wait-ido with an empty description', async () => {
    const { svc } = makeService();
    await expect(svc.createTicket('dose', { ...base, board: 'dose', title: 'x', status: 'wait-ido' })).rejects.toThrow(/wait-ido needs a next_step/);
    const t = await svc.createTicket('dose', { ...base, board: 'dose', title: 'x' });
    await expect(svc.setStatus('dose', t.id, 'wait-ido')).rejects.toThrow(/wait-ido needs a next_step/);
    await svc.updateTicket('dose', t.id, { description: 'Approve the new dosage' });
    await expect(svc.setStatus('dose', t.id, 'wait-ido')).resolves.toMatchObject({ status: 'wait-ido' });
  });
});

describe('§8.10 Hebrew round-trip and search', () => {
  it('stores Hebrew exactly and finds it by search', async () => {
    const { svc } = makeService();
    const title = 'לתאם טכנאי למזגן — דחוף';
    const description = 'הטכנאי אמר שיגיע ביום ראשון בין 10:00 ל־12:00.\n\n**לא לשכוח** את האחריות.';
    const t = await svc.createTicket('errol', { ...base, board: 'errol', title, description });
    await svc.addComment('errol', t.id, 'דיברתי איתו, מאושר ✓');
    const full = await svc.getTicket(t.id);
    expect(full.title).toBe(title);
    expect(full.description).toBe(description);
    expect(full.comments[0]!.body).toBe('דיברתי איתו, מאושר ✓');
    expect((await svc.findTickets({ text: 'מזגן טכנאי' })).tickets.map((x) => x.id)).toEqual([t.id]);
    expect((await svc.findTickets({ text: 'מְזָגָן' })).total).toBe(1);
  });
});

describe('§8.14 soft delete and export', () => {
  it('hides deleted tickets but keeps them in the export', async () => {
    const { svc } = makeService();
    const t = await svc.createTicket('errol', { ...base, board: 'errol', title: 'Mistake', sources: [{ ref: 'gmail:del' }] });
    await expect(svc.deleteTicket('errol', t.id)).rejects.toThrow(/approval_ref/);
    await svc.deleteTicket('errol', t.id, 'Ido: delete the duplicate');
    await expect(svc.getTicket(t.id)).rejects.toThrow(/no ticket/);
    expect((await svc.findTickets({ include_closed: true })).total).toBe(0);
    expect(await svc.findBySource('gmail:del')).toBeNull();
    const dump = await svc.exportAll();
    const row = dump.tickets.find((x) => x.id === t.id);
    expect(row?.deleted).toBe(true);
    expect(row?.events.length).toBeGreaterThan(0);
  });
});

describe('queries (M14)', () => {
  it('filters by area including nested areas, dates, undated and recently closed', async () => {
    const { svc, setNow } = makeService('2026-11-23T08:00:00Z');
    const home = await svc.createArea('errol', { board: 'errol', name: 'Home', approval_ref: 'Ido: set up areas' });
    await svc.createArea('errol', { board: 'errol', name: 'Garden', parent: home.id, approval_ref: 'Ido: set up areas' });
    const g = await svc.createTicket('errol', { ...base, board: 'errol', area: 'Home/Garden', title: 'Prune', do_at: '2026-11-25' });
    await svc.createTicket('errol', { ...base, board: 'errol', title: 'Undated thing' });
    const c = await svc.createTicket('errol', { ...base, board: 'errol', title: 'Done thing' });
    await svc.closeTicket('errol', c.id);

    expect((await svc.findTickets({ area: 'Home' })).tickets.map((t) => t.id)).toEqual([g.id]);
    expect((await svc.findTickets({ area: 'Home/Garden' })).tickets[0]!.area?.path).toBe('Home/Garden');
    expect((await svc.findTickets({ due_before: '2026-11-26' })).total).toBe(1);
    expect((await svc.findTickets({ undated: true })).tickets.map((t) => t.title)).toEqual(['Undated thing']);
    expect((await svc.findTickets({ closed_since_days: 1 })).tickets.map((t) => t.id)).toEqual([c.id]);

    setNow('2026-11-26T08:00:00Z');
    expect((await svc.findTickets({ overdue: true })).tickets.map((t) => t.id)).toEqual([g.id]);
  });
  it('supports checklists end to end', async () => {
    const { svc } = makeService();
    const t = await svc.createTicket('errol', { ...base, board: 'errol', title: 'Groceries', checklist: ['חלב', 'לחם'] });
    const after = await svc.checklistSet('errol', t.id, 'חלב', true);
    expect(after.checklist.map((c) => [c.text, c.done, c.done_by])).toEqual([['חלב', true, 'errol'], ['לחם', false, null]]);
  });
  it('needs a timed do_at for duration and offset reminders', async () => {
    const { svc } = makeService();
    await expect(svc.createTicket('dose', { ...base, board: 'dose', title: 'x', do_at: '2026-12-01', duration_min: 30 })).rejects.toThrow(/duration_min needs a timed do_at/);
    const t = await svc.createTicket('dose', { ...base, board: 'dose', title: 'Pharmacy', do_at: '2026-12-01T10:00', duration_min: 45 });
    expect(t.do_at).toBe('2026-12-01T10:00+02:00');
    const r = await svc.addReminder('dose', t.id, { offset_min: 15 });
    expect(r.reminder_id).toBeTruthy();
  });
});

describe('§8.14 backup restores into an empty instance', () => {
  it('round-trips export → wipe → restore', async () => {
    const { restoreDump } = await import('../src/backup.js');
    const { svc } = makeService();
    const t = await svc.createTicket('errol', { ...base, board: 'errol', title: 'שמור אותי', sources: [{ ref: 'wa:keep' }], checklist: ['א'] });
    await svc.addComment('errol', t.id, 'הערה');
    const before = await svc.exportAll();

    await reset();
    await restoreDump(db, before);
    await expect(restoreDump(db, before)).rejects.toThrow(/already has tickets/);
    const after = await svc.exportAll();
    expect(after.tickets.map((x) => [x.id, x.title, x.comments.length])).toEqual(before.tickets.map((x) => [x.id, x.title, x.comments.length]));
    expect((await svc.findBySource('wa:keep'))?.id).toBe(t.id);
  });
});

describe('Pixel (added 2026-11-25) is a board bot like the others', () => {
  it('works its own board, reads and comments elsewhere, hands its own tickets on', async () => {
    const { svc } = makeService();
    const boards = await svc.listBoards();
    expect(boards.find((b) => b.id === 'pixel')).toMatchObject({ name: 'Pixel', prefix: 'PIX' });
    const t = await svc.createTicket('pixel', { ...base, board: 'pixel', title: 'Client site: first draft' });
    expect(t.id).toBe('PIX-1');
    await svc.setStatus('pixel', t.id, 'doing');
    await svc.closeTicket('pixel', t.id, 'done');
    const theirs = await svc.createTicket('errol', { ...base, board: 'errol', title: 'Errand' });
    await svc.addComment('pixel', theirs.id, 'Seen');
    await expect(svc.updateTicket('pixel', theirs.id, { priority: 'p1' })).rejects.toThrow(/Pixel may not edit tickets on board Errol without approval_ref/);
    await expect(svc.createTicket('pixel', { ...base, board: 'errol', title: 'x' })).rejects.toThrow(/approval_ref/);
    const mine = await svc.createTicket('pixel', { ...base, board: 'pixel', title: 'Hand over' });
    const moved = await svc.moveTicket('pixel', mine.id, { owner: 'errol' }, 'Errol does errands');
    expect(moved.owner).toBe('errol');
  });
});
