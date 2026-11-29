// Make the push-notification keys for a new copy of the board.
// Stores the private key as the VAPID_PRIVATE_KEY secret (never printed) and prints the public key
// for VAPID_PUBLIC_KEY in .env.<project-id>.  Run: npx tsx scripts/vapid-keys.ts
import { generateKeyPairSync } from 'node:crypto';
import { spawnSync } from 'node:child_process';

const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const jwk = privateKey.export({ format: 'jwk' }) as { d: string };
const raw = publicKey.export({ format: 'der', type: 'spki' }).subarray(-65); // 0x04 || X || Y
const pub = Buffer.from(raw).toString('base64url');
const r = spawnSync('npx', ['firebase', 'functions:secrets:set', 'VAPID_PRIVATE_KEY', '--data-file', '-'], { input: jwk.d, stdio: ['pipe', 'inherit', 'inherit'] });
if (r.status !== 0) process.exit(r.status ?? 1);
console.log(`\nPut this line in .env.<project-id>:\nVAPID_PUBLIC_KEY=${pub}`);
