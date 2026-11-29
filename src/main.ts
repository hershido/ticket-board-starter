import { buildApp } from './http.js';
import { TicketService } from './service/tickets.js';
import { openFirestore } from './store/firestore.js';

const port = Number(process.env.PORT ?? 8787);
const db = openFirestore();
const svc = new TicketService(db, { publicUrl: process.env.PUBLIC_URL });
const app = buildApp(svc, { fleetKey: process.env.FLEET_API_KEY ?? '' });

app.listen(port, () => {
  console.log(JSON.stringify({ msg: 'ticket-board listening', port, firestore: process.env.FIRESTORE_EMULATOR_HOST ? 'emulator' : 'live' }));
});
