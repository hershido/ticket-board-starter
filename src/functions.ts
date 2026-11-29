import { TIME_ZONE } from './instance.js';
import { getStorage } from 'firebase-admin/storage';
import { defineSecret, defineString } from 'firebase-functions/params';
import { onRequest } from 'firebase-functions/v2/https';
import { onSchedule } from 'firebase-functions/v2/scheduler';
import { onDocumentWritten } from 'firebase-functions/v2/firestore';
import { CalendarError, GoogleCalendarClient, syncTicket } from './calendar/sync.js';
import { flushDeferred, parseDoorbells, ring, whoToRing } from './doorbell/doorbell.js';
import type { Board, Ticket } from './domain/types.js';
import { col } from './store/firestore.js';
import { logger } from 'firebase-functions';
import type { Express } from 'express';
import { buildApp } from './http.js';
import { PushService } from './push/service.js';
import { TicketService } from './service/tickets.js';
import { openFirestore } from './store/firestore.js';
import { seedFleet } from './fleet.js';
import { APP_URL } from './service/tickets.js';

/**
 * Firebase entry points (Blaze plan, Cloud Functions 2nd gen).
 *   api              → bots' MCP connector (/mcp) and the web app's API (/api/ui/…, via Hosting)
 *   nightlyBackup    → full JSON export to Cloud Storage, 03:00 Asia/Jerusalem (M21)
 *   sendDueReminders → Web Push for reminders that are due, every minute (M19)
 *   syncCalendar     → one-way Google Calendar sync on every ticket write (M17)
 *   ringDoorbells    → wake a bot's "Ticket board doorbell" routine when others change its board
 */
const REGION = 'europe-west1';
const fleetKey = defineSecret('FLEET_API_KEY');
const vapidPrivate = defineSecret('VAPID_PRIVATE_KEY');
const vapidPublic = defineString('VAPID_PUBLIC_KEY');
const allowedEmails = defineString('ALLOWED_EMAILS', { description: 'Comma-separated Google accounts allowed into the web app' });
const publicUrl = defineString('PUBLIC_URL', { default: '' });
/** The "Tickets" calendar the owner shared with the service account. Empty = sync off. */
const calendarId = defineString('CALENDAR_ID', { default: '' });
/** JSON {botId: {url, header, value}} of the bots' doorbell webhook routines. Set with `npm run doorbell:set`. */
const doorbellsSecret = defineSecret('DOORBELLS');
const bells = () => {
  try {
    return parseDoorbells(doorbellsSecret.value() || '{}');
  } catch (e) {
    logger.error('DOORBELLS secret is invalid', { error: (e as Error).message });
    return {};
  }
};

let app: Express | undefined;
let svc: TicketService | undefined;
let push: PushService | undefined;
let seeded: Promise<void> | undefined;

const db = () => openFirestore(process.env.GCLOUD_PROJECT);
const service = () => (svc ??= new TicketService(db(), { publicUrl: publicUrl.value() }));
const pushService = () =>
  (push ??= new PushService(db(), { publicKey: vapidPublic.value(), privateKey: vapidPrivate.value() }, { subject: publicUrl.value() || 'https://ticket-board.web.app' }));

export const api = onRequest(
  {
    region: REGION,
    secrets: [fleetKey, vapidPrivate],
    memory: '256MiB',
    // A hard ceiling on parallel instances also caps the worst-case bill.
    maxInstances: 2,
    timeoutSeconds: 60,
    invoker: 'public', // reachable from the bots and the web app; every route still checks its own credential
  },
  async (req, res) => {
    seeded ??= seedFleet(db())
      .then((r) => {
        if (r.added) logger.info('fleet seeded', r);
      })
      .catch((e) => {
        seeded = undefined; // retry on the next request instead of failing forever
        throw e;
      });
    await seeded;
    app ??= buildApp(service(), {
      fleetKey: fleetKey.value(),
      log: (l) => logger.info('mcp', l),
      ui: { allowedEmails: allowedEmails.value().split(','), push: pushService() },
    });
    app(req, res);
  },
);

export const nightlyBackup = onSchedule(
  { region: REGION, schedule: '0 3 * * *', timeZone: TIME_ZONE, memory: '256MiB', timeoutSeconds: 300 },
  async () => {
    const dump = await service().exportAll();
    const day = dump.exported_at.slice(0, 10);
    const file = getStorage().bucket().file(`backups/ticket-board-${day}.json`);
    await file.save(JSON.stringify(dump), { contentType: 'application/json', resumable: false });
    logger.info('backup written', { file: file.name, tickets: dump.tickets.length });
  },
);

export const sendDueReminders = onSchedule(
  { region: REGION, schedule: 'every 1 minutes', timeZone: TIME_ZONE, memory: '256MiB', timeoutSeconds: 50, secrets: [vapidPrivate, doorbellsSecret], maxInstances: 1 },
  async () => {
    const r = await pushService().dispatchDue();
    if (r.due) logger.info('reminders dispatched', r);
    // Doorbells deferred by the once-per-window rule.
    const f = await flushDeferred(db(), bells());
    if (Object.keys(f).length) logger.info('doorbells flushed', f);
  },
);

let cal: GoogleCalendarClient | undefined;
let boardNames: Map<string, string> | undefined;
async function botName(boardId: string) {
  boardNames ??= new Map((await col.boards(db()).get()).docs.map((d) => [d.id, (d.data() as Board).name]));
  return boardNames.get(boardId) ?? boardId;
}

export const syncCalendar = onDocumentWritten(
  // retry: Eventarc redelivers when this throws. Only rate limits and Google-side errors throw;
  // permanent errors are logged and dropped, so nothing loops.
  { document: 'tickets/{id}', region: REGION, memory: '256MiB', timeoutSeconds: 120, maxInstances: 2, retry: true },
  async (event) => {
    if (!calendarId.value()) return;
    const before = event.data?.before.exists ? (event.data.before.data() as Ticket) : undefined;
    const after = event.data?.after.exists ? (event.data.after.data() as Ticket) : undefined;
    const ticket = (after ?? before)?.id;
    cal ??= new GoogleCalendarClient(calendarId.value());
    try {
      const action = await syncTicket(before, after, { client: cal, botName, appUrl: publicUrl.value() || APP_URL });
      if (action !== 'skip') logger.info('calendar', { ticket, action });
    } catch (e) {
      // Give up on events older than a day, so a stuck one can't retry for a week.
      const ageMs = Date.now() - Date.parse(event.time);
      if (e instanceof CalendarError && e.retryable && ageMs < 86400000) {
        logger.warn('calendar retry later', { ticket, error: e.message.slice(0, 200) });
        throw e;
      }
      logger.error('calendar failed', { ticket, error: (e as Error).message.slice(0, 300) });
    }
  },
);

let owners: { at: number; map: Map<string, string> } | undefined;
async function ownerOf(boardId: string) {
  if (!owners || Date.now() - owners.at > 5 * 60000) {
    owners = { at: Date.now(), map: new Map((await col.boards(db()).get()).docs.map((d) => [d.id, (d.data() as Board).ownerActorId])) };
  }
  return owners.map.get(boardId);
}

export const ringDoorbells = onDocumentWritten(
  { document: 'tickets/{id}', region: REGION, memory: '256MiB', timeoutSeconds: 30, maxInstances: 2, secrets: [doorbellsSecret] },
  async (event) => {
    const before = event.data?.before.exists ? (event.data.before.data() as Ticket) : undefined;
    const after = event.data?.after.exists ? (event.data.after.data() as Ticket) : undefined;
    const owner = after ? await ownerOf(after.boardId) : undefined;
    const hit = whoToRing(before, after, () => owner);
    if (!hit) return;
    const result = await ring(db(), hit.bot, bells());
    if (result !== 'no-doorbell') logger.info('doorbell', { bot: hit.bot, ticket: after?.id, by: after?.lastActorId, why: hit.reasons, result });
  },
);
