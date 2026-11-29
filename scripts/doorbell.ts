// Manage the bots' doorbells (webhook routines in your bot tool), stored in Google Secret Manager.
//
//   npm run doorbell -- set dose     → asks for the routine's URL, header name and (hidden) key
//   npm run doorbell -- list         → which bots have a doorbell (no secrets shown)
//   npm run doorbell -- remove dose
//   npm run doorbell -- ring dose    → ring it once now, to test
//
// After set/remove it redeploys the two functions that read the secret.
import { execFileSync, spawnSync } from 'node:child_process';
import { createInterface } from 'node:readline';
import { FLEET_BOARDS } from '../src/fleet.js';
import { httpSend, parseDoorbells, type Doorbells } from '../src/doorbell/doorbell.js';

const [cmd, bot] = process.argv.slice(2);
const firebase = (...args: string[]) => execFileSync('npx', ['firebase', ...args], { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] });

function load(): Doorbells {
  try {
    return parseDoorbells(firebase('functions:secrets:access', 'DOORBELLS'));
  } catch {
    return {};
  }
}

function save(bells: Doorbells) {
  const r = spawnSync('npx', ['firebase', 'functions:secrets:set', 'DOORBELLS', '--data-file', '-', '--non-interactive', '--force'], { input: JSON.stringify(bells), encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`could not save the secret: ${r.stderr.slice(0, 300)}`);
  if (process.argv.includes('--no-deploy')) return console.log('Saved (not live until the next deploy).');
  deploy();
}

function deploy() {
  console.log('Redeploying the doorbell functions (about a minute)…');
  const d = spawnSync('npx', ['firebase', 'deploy', '--only', 'functions:ringDoorbells,functions:sendDueReminders', '--force', '--non-interactive'], { encoding: 'utf8' });
  console.log(d.status === 0 ? 'Done. The doorbell is live.' : `Deploy failed:\n${(d.stdout + d.stderr).slice(-800)}`);
}

async function ask(q: string, hidden = false): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
  if (hidden) {
    // Echo nothing while the key is typed or pasted.
    (rl as unknown as { _writeToOutput: (s: string) => void })._writeToOutput = (s: string) => {
      if (s.includes(q)) process.stdout.write(q);
    };
  }
  const a = await new Promise<string>((ok) => rl.question(q, ok));
  rl.close();
  if (hidden) process.stdout.write('\n');
  return a.trim();
}

const needBot = () => {
  if (!bot || !FLEET_BOARDS.some((b) => b.ownerActorId === bot)) {
    console.error(`Name a bot that has a board: ${[...new Set(FLEET_BOARDS.map((b) => b.ownerActorId))].join(', ')}`);
    process.exit(1);
  }
};

if (cmd === 'set') {
  needBot();
  const bells = load();
  const url = await ask(`Doorbell URL for ${bot} (the routine's "POST to" address): `);
  // The header NAME is shown as typed, so it must never hold the key. Just a word like "Authorization".
  let header = '';
  for (;;) {
    header = (await ask('Header NAME only, no key (press Return for "Authorization"): ')) || 'Authorization';
    if (/^[A-Za-z0-9-]+$/.test(header)) break;
    console.log('That looks like more than a header name. Type only the name (e.g. Authorization); the key comes next, hidden.');
  }
  let value = await ask(`Now paste the key (hidden), e.g. "Bearer crsr_…" or the whole "Authorization: Bearer crsr_…" line: `, true);
  // Accept a full "Name: value" line pasted into the hidden field.
  const m = /^([A-Za-z0-9-]+):\s*(.+)$/.exec(value);
  if (m) {
    header = m[1]!;
    value = m[2]!;
  }
  if (!value) throw new Error('No key entered; nothing saved.');
  // An Authorization header needs a scheme: a bare crsr_ key becomes "Bearer crsr_…".
  if (header.toLowerCase() === 'authorization' && !/^\S+\s+\S/.test(value)) value = `Bearer ${value}`;
  bells[bot!] = { url, header, value };
  console.log(`Saving: header "${header}", key of ${value.length} characters (not shown).`);
  parseDoorbells(JSON.stringify(bells)); // validate before saving
  save(bells);
} else if (cmd === 'remove') {
  needBot();
  const bells = load();
  delete bells[bot!];
  save(bells);
} else if (cmd === 'deploy') {
  deploy();
} else if (cmd === 'list') {
  const bells = load();
  const all = [...new Set(FLEET_BOARDS.map((b) => b.ownerActorId))];
  for (const b of all) console.log(`${bells[b] ? '🔔' : '  '} ${b}${bells[b] ? `  → ${new URL(bells[b]!.url).host}` : ''}`);
} else if (cmd === 'bearer') {
  // Fix a saved key that lacks "Bearer " without retyping it.
  needBot();
  const bells = load();
  const b = bells[bot!];
  if (!b) throw new Error(`${bot} has no doorbell yet`);
  if (/^\S+\s+\S/.test(b.value)) console.log('Already has a scheme; nothing to change.');
  else {
    b.value = `Bearer ${b.value}`;
    save(bells);
  }
} else if (cmd === 'ring') {
  needBot();
  const bell = load()[bot!];
  if (!bell) throw new Error(`${bot} has no doorbell yet`);
  console.log(`Ring ${bot}: HTTP ${await httpSend(bot!, bell)}`);
} else {
  console.log('usage: npm run doorbell -- set <bot> | list | remove <bot> | ring <bot>');
}
