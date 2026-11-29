import { readdirSync } from 'node:fs';

/**
 * The live Firebase project id: FIREBASE_PROJECT if set, otherwise taken from the
 * `.env.<project-id>` file at the repo root (the one deploys read).
 */
export function liveProject(): string {
  if (process.env.FIREBASE_PROJECT) return process.env.FIREBASE_PROJECT;
  const ids = readdirSync('.').filter((f) => /^\.env\.[a-z0-9-]+$/.test(f) && f !== '.env.local').map((f) => f.slice(5));
  if (ids.length !== 1) throw new Error(`Set FIREBASE_PROJECT (found ${ids.length} .env.<project> files)`);
  return ids[0]!;
}
