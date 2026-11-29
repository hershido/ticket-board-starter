// Display and snooze helpers. Everything shows in Asia/Jerusalem, like the server.
const TZ = 'Asia/Jerusalem';

const parts = (d: Date) => {
  const f = new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', weekday: 'short', hourCycle: 'h23' });
  return Object.fromEntries(f.formatToParts(d).map((p) => [p.type, p.value])) as Record<string, string>;
};

export const todayLocal = (now = new Date()) => {
  const p = parts(now);
  return `${p.year}-${p.month}-${p.day}`;
};

export function addDays(date: string, n: number): string {
  const d = new Date(date + 'T12:00:00Z');
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** "2026-12-01" or "2026-12-01T10:00+02:00" → "Today", "Tomorrow 10:00", "Tue 1 Dec 10:00" … */
export function friendly(v: string | null, now = new Date()): string {
  if (!v) return '';
  const date = v.slice(0, 10);
  const time = v.length > 10 ? v.slice(11, 16) : '';
  const today = todayLocal(now);
  let day: string;
  if (date === today) day = 'Today';
  else if (date === addDays(today, 1)) day = 'Tomorrow';
  else if (date === addDays(today, -1)) day = 'Yesterday';
  else {
    const d = new Date(date + 'T12:00:00Z');
    day = d.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });
  }
  return time ? `${day} ${time}` : day;
}

/** Is this date/datetime in the past (dates: once the local day is over)? */
export function isPast(v: string | null, now = new Date()): boolean {
  if (!v) return false;
  if (v.length === 10) return v < todayLocal(now);
  return Date.parse(v) < now.getTime();
}

/** A local Jerusalem wall time for the server: "YYYY-MM-DDTHH:mm". */
export const local = (date: string, hh: number, mm = 0) => `${date}T${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;

export function nowLocal(now = new Date()): { date: string; hour: number; minute: number; weekday: string } {
  const p = parts(now);
  return { date: `${p.year}-${p.month}-${p.day}`, hour: Number(p.hour), minute: Number(p.minute), weekday: p.weekday };
}

/** Snooze choices. Week starts Sunday. */
export function snoozeOptions(now = new Date()) {
  const n = nowLocal(now);
  const inMinutes = (m: number) => {
    const t = new Date(now.getTime() + m * 60000);
    const p = nowLocal(t);
    return local(p.date, p.hour, p.minute - (p.minute % 5));
  };
  const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const toSunday = (7 - days.indexOf(n.weekday)) % 7 || 7;
  const opts = [
    { label: 'In 1 hour', value: inMinutes(60) },
    { label: 'In 3 hours', value: inMinutes(180) },
  ];
  if (n.hour < 19) opts.push({ label: 'This evening', value: local(n.date, 20) });
  opts.push({ label: 'Tomorrow morning', value: local(addDays(n.date, 1), 9) });
  opts.push({ label: 'Sunday morning', value: local(addDays(n.date, toSunday), 9) });
  opts.push({ label: 'Next week (date only)', value: addDays(n.date, 7) });
  return opts.map((o) => ({ ...o, hint: friendly(o.value, now) }));
}

/** Value for <input type="datetime-local"> from a server value. */
export const toInput = (v: string | null) => (v && v.length > 10 ? v.slice(0, 16) : v ?? '');

/** A stored UTC instant ("…Z") → the same friendly text in Jerusalem time. */
export function friendlyInstant(iso: string | null, now = new Date()): string {
  if (!iso) return '';
  const n = nowLocal(new Date(iso));
  return friendly(local(n.date, n.hour, n.minute), now);
}

/** Minutes since local midnight in Jerusalem, now. */
export function nowMinutes(now = new Date()): number {
  const f = new Intl.DateTimeFormat('en-GB', { timeZone: TZ, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  const [hh, mm] = f.format(now).split(':').map(Number);
  return hh! * 60 + mm!;
}

/** 0 = Sunday … 6 = Saturday, for a "YYYY-MM-DD" calendar day. */
export const weekday = (date: string) => new Date(date + 'T12:00:00Z').getUTCDay();

/** "YYYY-MM-DD" → e.g. "Tue 24 Nov" / "November 2026" pieces. */
export function dayLabel(date: string, opts: Intl.DateTimeFormatOptions): string {
  return new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', ...opts }).format(new Date(date + 'T12:00:00Z'));
}
