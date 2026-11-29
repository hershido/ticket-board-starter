import { seedFleet } from '../src/fleet.js';
import { openFirestore } from '../src/store/firestore.js';

const db = openFirestore();
await seedFleet(db);
console.log('Seeded actors and boards.');
