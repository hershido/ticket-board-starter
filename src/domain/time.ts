import { TIME_ZONE } from '../instance.js';
import { invalid } from './errors.js';
import type { When } from './types.js';

/** All local times are Asia/Jerusalem. Storage is UTC. */
export const TZ = TIME_ZONE;

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const LOCAL_DT_RE = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?$/;
const ZONED_DT_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;

function wallParts(instant: Date) {
  const f = new Intl.DateTimeFormat('en-CA', {
    timeZone: TZ,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  });
  const p = Object.fromEntries(f.formatToParts(instant).map((x) => [x.type, x.value]));
  return {
    y: Number(p.year),
    mo: Number(p.month),
    d: Number(p.day),
    h: Number(p.hour),
    mi: Number(p.minute),
    s: Number(p.second),
  };
}

/** Offset of Jerusalem from UTC at this instant, in minutes (e.g. +120 or +180). */
export function tzOffsetMin(instant: Date): number {
  const w = wallParts(instant);
  const asUtc = Date.UTC(w.y, w.mo - 1, w.d, w.h, w.mi, w.s);
  return Math.round((asUtc - Math.floor(instant.getTime() / 1000) * 1000) / 60000);
}

/** Jerusalem wall-clock time → UTC instant. */
export function localToUtc(y: number, mo: number, d: number, h: number, mi: number, s = 0): Date {
  const guess = Date.UTC(y, mo - 1, d, h, mi, s);
  let off = tzOffsetMin(new Date(guess));
  let t = guess - off * 60000;
  const off2 = tzOffsetMin(new Date(t));
  if (off2 !== off) {
    off = off2;
    t = guess - off * 60000;
  }
  return new Date(t);
}

/** Today's date in Jerusalem, "YYYY-MM-DD". */
export function todayLocal(now = new Date()): string {
  const w = wallParts(now);
  return `${w.y}-${String(w.mo).padStart(2, '0')}-${String(w.d).padStart(2, '0')}`;
}

/**
 * Parse a bot-supplied date or datetime.
 * - "2026-12-01" → date only
 * - "2026-12-01T10:00" or "2026-12-01 10:00" → Jerusalem local time
 * - "2026-12-01T08:00Z" / "…+02:00" → that exact instant
 */
export function parseWhen(input: string, field: string): When {
  const v = input.trim();
  if (DATE_RE.test(v)) {
    const t = Date.parse(v + 'T00:00:00Z');
    // Round-trip, because some engines roll 2026-02-31 over to March 3.
    if (Number.isNaN(t) || new Date(t).toISOString().slice(0, 10) !== v) throw invalid(`${field}: "${input}" is not a real date`);
    return { kind: 'date', date: v };
  }
  const m = LOCAL_DT_RE.exec(v);
  if (m) {
    const [, y, mo, d, h, mi, s] = m.map(Number) as number[];
    return { kind: 'datetime', utc: localToUtc(y!, mo!, d!, h!, mi!, s || 0).toISOString() };
  }
  if (ZONED_DT_RE.test(v)) {
    const t = Date.parse(v);
    if (!Number.isNaN(t)) return { kind: 'datetime', utc: new Date(t).toISOString() };
  }
  throw invalid(
    `${field}: "${input}" is not a valid date. Use "YYYY-MM-DD" for a date, ` +
      `"YYYY-MM-DDTHH:mm" for a time in Asia/Jerusalem, or an ISO time with a Z or ±hh:mm offset.`,
  );
}

/** Render for bots and the UI: a date stays a date; a datetime becomes Jerusalem local with offset. */
export function renderWhen(w: When | null): string | null {
  if (!w) return null;
  if (w.kind === 'date') return w.date;
  const instant = new Date(w.utc);
  const p = wallParts(instant);
  const off = tzOffsetMin(instant);
  const sign = off >= 0 ? '+' : '-';
  const a = Math.abs(off);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${p.y}-${pad(p.mo)}-${pad(p.d)}T${pad(p.h)}:${pad(p.mi)}${sign}${pad(Math.floor(a / 60))}:${pad(a % 60)}`;
}

/** Has this moment passed? A date counts as passed once the whole local day is over. */
export function isPast(w: When, now = new Date()): boolean {
  if (w.kind === 'date') return w.date < todayLocal(now);
  return Date.parse(w.utc) < now.getTime();
}

/** Comparable key for sorting and range filters. Dates sort as the start of the local day. */
export function whenSortKey(w: When): number {
  if (w.kind === 'datetime') return Date.parse(w.utc);
  const [y, mo, d] = w.date.split('-').map(Number) as [number, number, number];
  return localToUtc(y, mo, d, 0, 0).getTime();
}
