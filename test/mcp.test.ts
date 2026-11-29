import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { buildApp } from '../src/http.js';
import { makeService, reset } from './helpers.js';

const KEY = 'test-fleet-key-0123456789abcdef';
let server: Server;
let url: URL;

beforeAll(async () => {
  const { svc } = makeService();
  const app = buildApp(svc, { fleetKey: KEY, log: () => {} });
  server = await new Promise<Server>((ok) => {
    const s = app.listen(0, () => ok(s));
  });
  url = new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`);
});
afterAll(() => new Promise<void>((ok) => server.close(() => ok())));
beforeEach(reset);

async function connect(key = KEY) {
  const client = new Client({ name: 'test-bot', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers: { Authorization: `Bearer ${key}` } } }));
  return client;
}
const text = (r: Awaited<ReturnType<Client['callTool']>>) => (r.content as { text: string }[])[0]!.text;

describe('MCP connector over HTTP', () => {
  it('refuses a wrong fleet key', async () => {
    await expect(connect('wrong-key-wrong-key-wrong-key')).rejects.toThrow();
  });

  it('lists the tools, each with the rules in its description', async () => {
    const c = await connect();
    const { tools } = await c.listTools();
    const names = tools.map((t) => t.name);
    for (const n of ['find_tickets', 'get_ticket', 'board_view', 'create_ticket', 'find_or_create_ticket', 'update_ticket', 'set_status', 'move_ticket', 'close_ticket', 'reopen_ticket', 'add_comment', 'checklist_add', 'checklist_check', 'checklist_uncheck', 'checklist_reorder', 'add_source', 'find_by_source', 'list_boards', 'list_areas', 'add_reminder', 'remove_reminder']) {
      expect(names).toContain(n);
    }
    const create = tools.find((t) => t.name === 'create_ticket')!;
    expect(create.description).toMatch(/approval_ref/);
    expect(create.inputSchema.required).toEqual(expect.arrayContaining(['actor', 'board', 'title', 'type', 'status', 'priority']));
    await c.close();
  });

  it('gives every ticket a link that opens it in the app, and tells bots to show ids as links', async () => {
    const c = await connect();
    expect(c.getInstructions()).toMatch(/link/);
    const create = (await c.listTools()).tools.find((t) => t.name === 'create_ticket')!;
    expect(create.description).toMatch(/Never show a bare id/);
    const made = JSON.parse(text(await c.callTool({ name: 'create_ticket', arguments: { actor: 'peter', board: 'peter', title: 'Link me', type: 'task', status: 'new', priority: 'p2' } })));
    expect(made.url).toBe('https://tickets.example/#/t/PET-1');
    const found = JSON.parse(text(await c.callTool({ name: 'find_tickets', arguments: { actor: 'peter', board: 'peter' } })));
    const list = Array.isArray(found) ? found : (found.tickets ?? found.items);
    expect(list[0].url).toBe('https://tickets.example/#/t/PET-1');
    await c.close();
  });

  it('keeps a next step: bots set it for wait-ido, and it clears when the move leaves Ido or the ticket closes', async () => {
    const c = await connect();
    const call = async (name: string, args: Record<string, unknown>) => {
      const r = await c.callTool({ name, arguments: { actor: 'peter', ...args } });
      if (r.isError) throw new Error(text(r));
      return JSON.parse(text(r));
    };
    const t = await call('create_ticket', { board: 'peter', title: 'Pick a logo', type: 'task', status: 'doing', priority: 'p2', next_step: 'Draft three logos' });
    expect(t.next_step).toBe('Draft three logos');
    // wait-ido with only a next step (no description) is fine: it says what the owner must do.
    const w = await call('set_status', { id: t.id, status: 'wait-ido', next_step: 'Pick one of the three drafts' });
    expect(w).toMatchObject({ status: 'wait-ido', next_step: 'Pick one of the three drafts' });
    // the owner's step is stale once it's back with the bot.
    const back = await call('set_status', { id: t.id, status: 'doing' });
    expect(back.next_step).toBeNull();
    const again = await call('update_ticket', { id: t.id, fields: { next_step: 'Polish the chosen one' } });
    expect(again.next_step).toBe('Polish the chosen one');
    // A bot's own next step survives a status change that isn't about the owner...
    expect((await call('set_status', { id: t.id, status: 'wait-ext' })).next_step).toBe('Polish the chosen one');
    // ...but closing clears it.
    expect((await call('close_ticket', { id: t.id })).next_step).toBeNull();
    // wait-ido with neither description nor next step is refused.
    const u = await call('create_ticket', { board: 'peter', title: 'Another', type: 'task', status: 'doing', priority: 'p3' });
    const bad = await c.callTool({ name: 'set_status', arguments: { actor: 'peter', id: u.id, status: 'wait-ido' } });
    expect(bad.isError).toBe(true);
    expect(text(bad)).toMatch(/next_step/);
    await c.close();
  });

  it('finds tickets by number and next step, not just title', async () => {
    const c = await connect();
    const call = async (name: string, args: Record<string, unknown>) => JSON.parse(text(await c.callTool({ name, arguments: { actor: 'peter', ...args } })));
    await call('create_ticket', { board: 'peter', title: 'Plumber', type: 'task', status: 'doing', priority: 'p2', next_step: 'Call Moshe about the leak' });
    await call('create_ticket', { board: 'peter', title: 'Other', type: 'task', status: 'new', priority: 'p3' });
    expect((await call('find_tickets', { text: 'pet-1' })).tickets.map((t: { id: string }) => t.id)).toEqual(['PET-1']);
    expect((await call('find_tickets', { text: 'moshe leak' })).tickets.map((t: { id: string }) => t.id)).toEqual(['PET-1']);
    await c.close();
  });

  it('creates as the named bot and returns rule errors as readable tool errors', async () => {
    const c = await connect();
    const made = await c.callTool({ name: 'create_ticket', arguments: { actor: 'peter', board: 'peter', title: 'Book rehearsal', type: 'task', status: 'new', priority: 'p2' } });
    expect(made.isError).toBeFalsy();
    const t = JSON.parse(text(made));
    expect(t).toMatchObject({ id: 'PET-1', owner: 'peter', created_by: 'peter', priority: 'p2' });

    const denied = await c.callTool({ name: 'update_ticket', arguments: { actor: 'errol', id: t.id, fields: { priority: 'p1' } } });
    expect(denied.isError).toBe(true);
    expect(text(denied)).toMatch(/^forbidden: Errol may not edit tickets on board Peter without approval_ref/);

    const nobody = await c.callTool({ name: 'list_boards', arguments: { actor: 'ghost' } });
    expect(nobody.isError).toBe(true);
    expect(text(nobody)).toMatch(/unknown actor "ghost"/);
    await c.close();
  });
});
