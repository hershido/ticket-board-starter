import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/**
 * Everything personal about this board lives in instance.json at the repo root:
 * the owner's name and the bots with their boards. Code reads it from here.
 */
export interface InstanceBot {
  id: string;
  name: string;
  /** Short-id prefix for the bot's board (ERR → ERR-42). Bots without one get no board. */
  prefix?: string;
  readOnly?: boolean;
  grokAgentId?: string;
}
export interface Instance {
  owner: { name: string };
  /** IANA time zone for local times, e.g. "Asia/Jerusalem". */
  timeZone?: string;
  triage?: { owner: string; name: string; prefix: string };
  bots: InstanceBot[];
  migrationActor?: boolean;
}

/** The human's actor id. Fixed: stored tickets and the "wait-ido" status depend on it. The display name comes from instance.json. */
export const OWNER_ID = 'ido';

function load(): Instance {
  const here = fileURLToPath(new URL('.', import.meta.url));
  // src/instance.ts (tests, scripts) or dist/src/instance.js (deployed)
  // INSTANCE_FILE lets the tests use their own fixed fleet (test/instance.json).
  const file = [process.env.INSTANCE_FILE, `${here}../instance.json`, `${here}../../instance.json`].find((f) => f && existsSync(f));
  if (!file) throw new Error('instance.json not found at the repo root');
  const v = JSON.parse(readFileSync(file, 'utf8')) as Instance;
  if (!v.owner?.name?.trim()) throw new Error('instance.json: owner.name is required');
  if (!Array.isArray(v.bots)) throw new Error('instance.json: bots must be a list');
  const ids = new Set<string>();
  const prefixes = new Set<string>(v.triage ? [v.triage.prefix] : []);
  for (const b of v.bots) {
    if (!/^[a-z][a-z0-9]*$/.test(b.id ?? '')) throw new Error(`instance.json: bot id "${b.id}" must be one lowercase word`);
    if (b.id === OWNER_ID || ids.has(b.id)) throw new Error(`instance.json: bot id "${b.id}" is taken`);
    ids.add(b.id);
    if (b.prefix) {
      if (!/^[A-Z][A-Z0-9]{1,5}$/.test(b.prefix)) throw new Error(`instance.json: prefix "${b.prefix}" must be 2-6 capital letters`);
      if (prefixes.has(b.prefix)) throw new Error(`instance.json: prefix "${b.prefix}" is used twice`);
      prefixes.add(b.prefix);
    }
  }
  if (v.triage && !ids.has(v.triage.owner)) throw new Error(`instance.json: triage.owner "${v.triage.owner}" is not one of the bots`);
  return v;
}

export const INSTANCE = load();
export const OWNER_NAME = INSTANCE.owner.name.trim();
export const TIME_ZONE = INSTANCE.timeZone || 'Asia/Jerusalem';
/** The bot that owns the shared inbox, if there is one. */
export const TRIAGE_OWNER = INSTANCE.triage ? (INSTANCE.bots.find((b) => b.id === INSTANCE.triage!.owner)?.name ?? INSTANCE.triage.owner) : null;
