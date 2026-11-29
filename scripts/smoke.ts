// Live smoke test against the deployed connector.
// Usage: MCP_URL=… FLEET_API_KEY=… npm run smoke
// Uses the first two bots with boards in instance.json and closes what it creates.
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { FLEET_BOARDS } from '../src/fleet.js';

const [me, other] = FLEET_BOARDS.filter((b) => !b.isTriage).map((b) => b.ownerActorId);
if (!me || !other) throw new Error('instance.json needs at least two bots with boards for this test');

const url = process.env.MCP_URL;
const key = process.env.FLEET_API_KEY;
if (!url || !key) throw new Error('set MCP_URL and FLEET_API_KEY');

const ok = (label: string, cond: boolean, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${label}${extra ? `  (${extra})` : ''}`);
  if (!cond) process.exitCode = 1;
};
const text = (r: Awaited<ReturnType<Client['callTool']>>) => (r.content as { text: string }[])[0]!.text;

// 1. A wrong key is refused.
const bad = await fetch(url, { method: 'POST', headers: { Authorization: 'Bearer nope', 'content-type': 'application/json' }, body: '{}' });
ok('wrong key is refused', bad.status === 401, `HTTP ${bad.status}`);

const c = new Client({ name: 'smoke', version: '1' });
await c.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { Authorization: `Bearer ${key}` } } }));

const { tools } = await c.listTools();
ok('tools listed', tools.length >= 24, `${tools.length} tools`);

const boards = JSON.parse(text(await c.callTool({ name: 'list_boards', arguments: { actor: me } })));
ok('fleet seeded', boards.length === FLEET_BOARDS.length, `${boards.length} boards`);

const t0 = Date.now();
const made = await c.callTool({
  name: 'find_or_create_ticket',
  arguments: { actor: me, match_by: 'source_ref', board: me, title: 'בדיקת מערכת — smoke test', type: 'task', status: 'new', priority: 'p4', sources: [{ ref: 'other:smoke-test' }] },
});
const res = JSON.parse(text(made));
ok('find_or_create works', !made.isError && !!res.ticket?.id, `${res.ticket?.id}, created=${res.created}, ${Date.now() - t0} ms`);

const denied = await c.callTool({ name: 'update_ticket', arguments: { actor: other, id: res.ticket.id, fields: { priority: 'p1' } } });
ok('other bot is blocked', !!denied.isError && /approval_ref/.test(text(denied)));

const got = JSON.parse(text(await c.callTool({ name: 'get_ticket', arguments: { actor: me, id: res.ticket.id } })));
ok('Hebrew round-trips', got.title === 'בדיקת מערכת — smoke test');

if (got.status !== 'done') {
  const closed = await c.callTool({ name: 'close_ticket', arguments: { actor: me, id: res.ticket.id, note: 'Smoke test after first deploy' } });
  ok('close works', !closed.isError && JSON.parse(text(closed)).status === 'done');
}
await c.close();
