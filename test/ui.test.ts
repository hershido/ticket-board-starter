import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/http.js';
import { base, makeService, reset } from './helpers.js';

// The web app's API: sign-in is required, only allowed accounts get in, and writes are recorded as the owner.
let server: Server;
let origin: string;
const { svc } = makeService();

beforeAll(async () => {
  const app = buildApp(svc, {
    fleetKey: 'test-fleet-key-0123456789abcdef',
    log: () => {},
    ui: {
      allowedEmails: ['ido@example.com'],
      verifyToken: async (t) => {
        if (t === 'ido') return { email: 'ido@example.com', email_verified: true };
        if (t === 'stranger') return { email: 'someone@example.com', email_verified: true };
        throw new Error('bad token');
      },
    },
  });
  server = await new Promise<Server>((ok) => {
    const s = app.listen(0, () => ok(s));
  });
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((ok) => server.close(() => ok())));
beforeEach(reset);

const call = (token: string | null, method: string, path: string, body?: unknown) =>
  fetch(`${origin}/api/ui${path}`, { method, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });

describe('web app API', () => {
  it('needs a sign-in, and only the allowed account gets in', async () => {
    expect((await call(null, 'GET', '/board')).status).toBe(401);
    expect((await call('garbage', 'GET', '/board')).status).toBe(401);
    expect((await call('stranger', 'GET', '/board')).status).toBe(403);
    expect((await call('ido', 'GET', '/board')).status).toBe(200);
  });

  it('lets Ido check off a bot\'s ticket and a checklist item, recorded as Ido (§8.11)', async () => {
    const t = await svc.createTicket('errol', { ...base, board: 'errol', title: 'Groceries', checklist: ['חלב'] });
    const item = t.checklist[0]!.id;
    const c = await call('ido', 'POST', `/tickets/${t.id}/checklist/${item}`, { done: true });
    expect(c.status).toBe(200);
    expect((await call('ido', 'POST', `/tickets/${t.id}/close`, {})).status).toBe(200);

    // Bots see it on their next find_tickets.
    const seen = await svc.findTickets({ owner: 'errol', include_closed: true });
    expect(seen.tickets[0]).toMatchObject({ status: 'done', closed_by: 'ido' });
    expect(seen.tickets[0]!.checklist[0]).toMatchObject({ done: true, done_by: 'ido' });
  });

  it('returns rule errors as readable messages', async () => {
    const t = await svc.createTicket('dose', { ...base, board: 'dose', title: 'x' });
    const r = await call('ido', 'POST', `/tickets/${t.id}/status`, { status: 'wait-ido' });
    expect(r.status).toBe(400);
    expect((await r.json()).error).toMatch(/wait-ido needs a next_step/);
  });

  it('does not let a web request use the bots\' connector', async () => {
    const r = await fetch(`${origin}/api/mcp`, { method: 'POST', headers: { authorization: 'Bearer ido', 'content-type': 'application/json' }, body: '{}' });
    expect(r.status).toBe(401);
  });
  it('gives the sidebar tree: boards, nested folders, open counts that include sub-folders', async () => {
    const home = await svc.createArea('ido', { board: 'errol', name: 'Home' });
    const rep = await svc.createArea('ido', { board: 'errol', name: 'Repairs', parent: home.id });
    await svc.createTicket('errol', { ...base, board: 'errol', title: 'Plumber', area: rep.id });
    await svc.createTicket('errol', { ...base, board: 'errol', title: 'Rugs', area: home.id });
    const done = await svc.createTicket('errol', { ...base, board: 'errol', title: 'Old', area: rep.id });
    await svc.closeTicket('errol', done.id);
    await svc.createTicket('errol', { ...base, board: 'errol', title: 'Loose' });

    const r = await call('ido', 'GET', '/tree');
    expect(r.status).toBe(200);
    const errol = ((await r.json()) as any[]).find((b) => b.id === 'errol');
    expect(errol).toMatchObject({ open: 3, owner_name: 'Errol' });
    expect(errol.folders).toEqual([{ id: home.id, name: 'Home', avatar: null, own: 1, open: 2, children: [{ id: rep.id, name: 'Repairs', avatar: null, own: 1, open: 1, children: [] }] }]);
    // The folder page's query: a folder includes its sub-folders.
    expect((await svc.findTickets({ board: 'errol', area: home.id })).total).toBe(2);
  });
  it('gives the calendar: do-dates and deadlines in range (done ones too), plus the no-date tray', async () => {
    const a = await svc.createTicket('errol', { ...base, board: 'errol', title: 'Plumber', do_at: '2026-11-25T10:00' });
    const b = await svc.createTicket('kiddo', { ...base, board: 'kiddo', title: 'Form', deadline: '2026-11-27' });
    const c = await svc.createTicket('errol', { ...base, board: 'errol', title: 'Paid', do_at: '2026-11-24' });
    await svc.closeTicket('errol', c.id);
    await svc.createTicket('errol', { ...base, board: 'errol', title: 'Later', do_at: '2026-12-20' });
    const u = await svc.createTicket('errol', { ...base, board: 'errol', title: 'Someday' });

    const r = await call('ido', 'GET', '/calendar?from=2026-11-22&to=2026-11-28');
    expect(r.status).toBe(200);
    const body = (await r.json()) as any;
    expect(body.tickets.map((t: any) => t.id).sort()).toEqual([a.id, b.id, c.id].sort());
    expect(body.tickets.find((t: any) => t.id === a.id).do_at).toMatch(/^2026-11-25T10:00/);
    expect(body.undated.map((t: any) => t.id).sort()).toEqual([u.id, b.id].sort());

    const errolOnly = (await (await call('ido', 'GET', '/calendar?from=2026-11-22&to=2026-11-28&board=errol')).json()) as any;
    expect(errolOnly.tickets.map((t: any) => t.id).sort()).toEqual([a.id, c.id].sort());
    expect((await call('ido', 'GET', '/calendar?from=2026-11-28&to=2026-11-22')).status).toBe(400);
  });
  it('sets avatars on bots and folders: an emoji or a small picture, shown in the tree', async () => {
    const home = await svc.createArea('ido', { board: 'errol', name: 'Home' });
    expect((await call('ido', 'PUT', '/boards/errol/avatar', { emoji: '🍳' })).status).toBe(200);
    const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
    expect((await call('ido', 'PUT', `/areas/${home.id}/avatar`, { image: png })).status).toBe(200);

    const errol = ((await (await call('ido', 'GET', '/tree')).json()) as any[]).find((b) => b.id === 'errol');
    expect(errol.avatar).toEqual({ kind: 'emoji', value: '🍳' });
    expect(errol.folders[0].avatar).toMatchObject({ kind: 'image' });
    const pics = (await (await call('ido', 'GET', '/avatars')).json()) as any;
    expect(pics[`area:${home.id}`]).toEqual({ v: errol.folders[0].avatar.v, dataUrl: png });

    // Bad input is refused; clearing removes the picture too.
    expect((await call('ido', 'PUT', '/boards/errol/avatar', { emoji: 'abc' })).status).toBe(400);
    expect((await call('ido', 'PUT', '/boards/errol/avatar', { image: 'data:text/html;base64,AAAA' })).status).toBe(400);
    expect((await call('ido', 'PUT', `/areas/${home.id}/avatar`, { clear: true })).status).toBe(200);
    expect(Object.keys((await (await call('ido', 'GET', '/avatars')).json()) as any)).toEqual([]);
    // Bots can't change avatars.
    await expect(svc.setAvatar('errol', { board: 'errol' }, { emoji: '🤖' })).rejects.toThrow(/only Ido/);
  });
});
