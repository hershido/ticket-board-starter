import { isPast, whenSortKey } from './time.js';
import { isClosedStatus, type Ticket } from './types.js';

/**
 * Overview order
 * wait-ido → p1/p2 → doing (per bot) → wait-ext → overdue → everything else open → recently closed.
 * Each ticket appears once, in the first section it matches.
 */
export const BOARD_SECTIONS = [
  'wait-ido',
  'urgent',
  'doing',
  'wait-ext',
  'overdue',
  'open',
  'recently-closed',
] as const;
export type BoardSection = (typeof BOARD_SECTIONS)[number];

export function isOverdue(t: Ticket, now = new Date()): boolean {
  if (isClosedStatus(t.status)) return false;
  return (!!t.doAt && isPast(t.doAt, now)) || (!!t.deadline && isPast(t.deadline, now));
}

export function sectionOf(t: Ticket, now = new Date()): BoardSection {
  if (isClosedStatus(t.status)) return 'recently-closed';
  if (t.status === 'wait-ido') return 'wait-ido';
  if (t.priority <= 2) return 'urgent';
  if (t.status === 'doing') return 'doing';
  if (t.status === 'wait-ext') return 'wait-ext';
  if (isOverdue(t, now)) return 'overdue';
  return 'open';
}

const FAR = Number.MAX_SAFE_INTEGER;
const dueKey = (t: Ticket) =>
  Math.min(t.deadline ? whenSortKey(t.deadline) : FAR, t.doAt ? whenSortKey(t.doAt) : FAR);

/** Inside a section: priority, then the earliest of deadline/do-date, then oldest first. */
export function compareInSection(a: Ticket, b: Ticket): number {
  return a.priority - b.priority || dueKey(a) - dueKey(b) || a.createdAt.localeCompare(b.createdAt);
}

/** Sort for plain queries: open before closed, then the in-section order. Recently closed: newest first. */
export function compareTickets(a: Ticket, b: Ticket): number {
  const ac = isClosedStatus(a.status);
  const bc = isClosedStatus(b.status);
  if (ac !== bc) return ac ? 1 : -1;
  if (ac && bc) return (b.closedAt ?? '').localeCompare(a.closedAt ?? '');
  return compareInSection(a, b);
}
