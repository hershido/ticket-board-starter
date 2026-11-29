// Usage: npm run restore -- path/to/ticket-board-YYYY-MM-DD.json
// Point it at an empty project (or the emulator via FIRESTORE_EMULATOR_HOST).
import { readFile } from 'node:fs/promises';
import { restoreDump } from '../src/backup.js';
import { openFirestore } from '../src/store/firestore.js';

const path = process.argv[2];
if (!path) {
  console.error('usage: npm run restore -- <backup.json>');
  process.exit(1);
}
const dump = JSON.parse(await readFile(path, 'utf8'));
const out = await restoreDump(openFirestore(), dump);
console.log(`Restored ${out.tickets} tickets.`);
