import { TIME_ZONE } from '../instance.js';
import type { Ticket } from '../domain/types.js';

/**
 * One-way Google Calendar sync.
 * - Every non-deleted ticket with a TIMED do_at gets an event in the dedicated
 *   "Tickets" calendar: do_at → do_at + duration (default 30 min).
 * - Title "[Bot] title"; description links back to the ticket.
 * - Updated on change; removed when the time is cleared, or the ticket is
 *   cancelled or deleted; kept with a "✓ " prefix when done.
 * - Date-only tickets never sync.
 * Event ids are derived from the ticket id, so the sync needs no stored state
 * and is safe to repeat.
 */

export interface CalendarEvent {
  summary: string;
  description: string;
  start: { dateTime: string; timeZone: string };
  end: { dateTime: string; timeZone: string };
  status: 'confirmed';
  transparency: 'opaque' | 'transparent';
  reminders: { useDefault: false; overrides: [] };
  source: { title: string; url: string };
  extendedProperties: { private: { ticketId: string } };
}

export interface CalendarClient {
  upsert(eventId: string, event: CalendarEvent): Promise<void>;
  remove(eventId: string): Promise<void>;
}

const TZ = TIME_ZONE;
export const DEFAULT_DURATION_MIN = 30;

/** Google event ids use base32hex (0-9, a-v). Hex of the ticket id fits, prefixed "tb". */
export const eventIdFor = (ticketId: string) => 'tb' + Buffer.from(ticketId.toUpperCase(), 'utf8').toString('hex');

export function desiredEvent(t: Ticket, botName: string, appUrl: string): CalendarEvent | null {
  if (t.deleted || t.status === 'cancelled' || t.doAt?.kind !== 'datetime') return null;
  const start = new Date(t.doAt.utc);
  const end = new Date(start.getTime() + (t.durationMin ?? DEFAULT_DURATION_MIN) * 60000);
  const done = t.status === 'done';
  const url = `${appUrl.replace(/\/$/, '')}/#/t/${t.id}`;
  return {
    summary: `${done ? '✓ ' : ''}[${botName}] ${t.title}`,
    description: `${t.id} · ${url}`,
    start: { dateTime: start.toISOString(), timeZone: TZ },
    end: { dateTime: end.toISOString(), timeZone: TZ },
    status: 'confirmed',
    // A done ticket shouldn't block the time any more.
    transparency: done ? 'transparent' : 'opaque',
    // Reminders come from the ticket board's own push, not from the calendar.
    reminders: { useDefault: false, overrides: [] },
    source: { title: 'Ticket board', url },
    extendedProperties: { private: { ticketId: t.id } },
  };
}

/** The fields that change the event. Anything else (comments, checklist…) is ignored. */
const relevant = (t: Ticket | undefined, botName: string) =>
  t ? JSON.stringify([t.title, t.doAt, t.durationMin, t.status, t.deleted, botName, (t as Ticket & { calTouchedAt?: string }).calTouchedAt ?? null]) : null;

export type SyncAction = 'skip' | 'upsert' | 'remove';

/** Decide and apply what one ticket write means for its calendar event. */
export async function syncTicket(
  before: Ticket | undefined,
  after: Ticket | undefined,
  deps: { client: CalendarClient; botName: (boardId: string) => Promise<string>; appUrl: string },
): Promise<SyncAction> {
  const t = after ?? before;
  if (!t) return 'skip';
  const nameAfter = after ? await deps.botName(after.boardId) : '';
  const nameBefore = before ? (before.boardId === after?.boardId ? nameAfter : await deps.botName(before.boardId)) : '';
  if (relevant(before, nameBefore) === relevant(after, nameAfter)) return 'skip';

  const want = after ? desiredEvent(after, nameAfter, deps.appUrl) : null;
  const had = before ? desiredEvent(before, nameBefore, deps.appUrl) !== null : false;
  const id = eventIdFor(t.id);
  if (want) {
    await deps.client.upsert(id, want);
    return 'upsert';
  }
  // Remove if there was (or may have been) an event. A remove of a missing event is a no-op.
  if (had || !before) {
    await deps.client.remove(id);
    return 'remove';
  }
  return 'skip';
}

/**
 * Google Calendar API v3 over fetch. The token comes from the runtime's own
 * service account (metadata server), which the owner shares the "Tickets" calendar
 * with. No user token is stored anywhere.
 */
export class GoogleCalendarClient implements CalendarClient {
  private token: { value: string; exp: number } | null = null;

  constructor(
    private readonly calendarId: string,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly retries = 4,
    private readonly backoffMs = 1000,
  ) {}

  private async accessToken(): Promise<string> {
    if (this.token && this.token.exp > Date.now() + 60000) return this.token.value;
    const r = await this.fetchImpl(
      'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token?scopes=https://www.googleapis.com/auth/calendar.events',
      { headers: { 'Metadata-Flavor': 'Google' } },
    );
    if (!r.ok) throw new Error(`metadata token: HTTP ${r.status}`);
    const j = (await r.json()) as { access_token: string; expires_in: number };
    this.token = { value: j.access_token, exp: Date.now() + j.expires_in * 1000 };
    return j.access_token;
  }

  /** Google throttles bursts of writes to one calendar (403 usageLimits / 429). Back off and retry. */
  private async call(method: string, path: string, body?: unknown) {
    const url = `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(this.calendarId)}/events${path}`;
    for (let attempt = 0; ; attempt++) {
      const r = await this.fetchImpl(url, {
        method,
        headers: { Authorization: `Bearer ${await this.accessToken()}`, 'content-type': 'application/json' },
        body: body ? JSON.stringify(body) : undefined,
      });
      if (!(await isRetryable(r)) || attempt >= this.retries) return r;
      await new Promise((ok) => setTimeout(ok, this.backoffMs * 2 ** attempt + Math.random() * this.backoffMs));
    }
  }

  async upsert(eventId: string, event: CalendarEvent) {
    // Update first: it also restores an event that was deleted earlier (Google keeps it as cancelled).
    let r = await this.call('PUT', `/${eventId}?sendUpdates=none`, event);
    if (r.status === 404) r = await this.call('POST', `?sendUpdates=none`, { ...event, id: eventId });
    if (!r.ok) throw await failure(r, `calendar upsert ${eventId}`);
  }

  async remove(eventId: string) {
    const r = await this.call('DELETE', `/${eventId}?sendUpdates=none`);
    if (!r.ok && r.status !== 404 && r.status !== 410) throw await failure(r, `calendar delete ${eventId}`);
  }
}

/** Thrown on a failed calendar call; `retryable` means "try again later" (rate limit or Google-side error). */
export class CalendarError extends Error {
  constructor(message: string, readonly retryable: boolean) {
    super(message);
  }
}

const retryableStatus = (status: number, text: string) =>
  status === 429 || status >= 500 || (status === 403 && /usageLimits|rateLimitExceeded|userRateLimitExceeded|quotaExceeded/.test(text));

async function isRetryable(r: Response): Promise<boolean> {
  if (r.ok) return false;
  return retryableStatus(r.status, r.status === 403 ? await r.clone().text().catch(() => '') : '');
}

/** Read the body once and turn it into a CalendarError. */
async function failure(r: Response, label: string): Promise<CalendarError> {
  const text = await r.text().catch(() => '');
  return new CalendarError(`${label}: HTTP ${r.status} ${text.slice(0, 300)}`, retryableStatus(r.status, text));
}
