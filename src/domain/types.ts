// Core vocabulary and record shapes. See

export const TICKET_TYPES = ['task', 'req', 'bug', 'ask'] as const;
export type TicketType = (typeof TICKET_TYPES)[number];

export const TICKET_STATUSES = [
  'new',
  'assigned',
  'doing',
  'wait-ido',
  'wait-ext',
  'done',
  'cancelled',
] as const;
export type TicketStatus = (typeof TICKET_STATUSES)[number];

export const CLOSED_STATUSES: readonly TicketStatus[] = ['done', 'cancelled'];
export const isClosedStatus = (s: TicketStatus) => CLOSED_STATUSES.includes(s);

/** 1 = p1 (most urgent) … 4 = p4. Note: Todoist's API stores this inverted (4 = p1). */
export const PRIORITIES = [1, 2, 3, 4] as const;
export type Priority = (typeof PRIORITIES)[number];

export const SOURCE_KINDS = ['gmail', 'wa', 'calendar', 'url', 'other'] as const;
export type SourceKind = (typeof SOURCE_KINDS)[number];

/**
 * kind=bot: a fleet bot acting over MCP.
 * kind=human: the owner, through the web UI only (never accepted as an MCP actor).
 * kind=system: migration, calendar sync, scheduler.
 * readOnly: may read and look up sources but never write (e.g. a sorting helper).
 */
export interface Actor {
  id: string;
  kind: 'bot' | 'human' | 'system';
  name: string;
  active: boolean;
  readOnly?: boolean;
  grokAgentId?: string;
}

/**
 * How a bot's board or a folder looks in the web app. A picture lives in avatars/{key}
 * (kept out of the board so lists stay small); `v` changes whenever it is replaced.
 */
export type Avatar = { kind: 'emoji'; value: string } | { kind: 'image'; v: string };

export interface Board {
  id: string;
  ownerActorId: string;
  name: string;
  /** Short-id prefix, e.g. "ERR" → ERR-42. */
  prefix: string;
  /** Last issued ticket number. */
  counter: number;
  isTriage?: boolean;
  avatar?: Avatar | null;
}

export interface Area {
  id: string;
  boardId: string;
  parentAreaId: string | null;
  name: string;
  archived: boolean;
  avatar?: Avatar | null;
}

/** A date-only value ("2026-12-01") or an instant stored in UTC. */
export type When = { kind: 'date'; date: string } | { kind: 'datetime'; utc: string };

export interface ChecklistItem {
  id: string;
  text: string;
  done: boolean;
  doneBy: string | null;
  doneAt: string | null;
}

export interface SourceRef {
  kind: SourceKind;
  externalId: string;
  url: string | null;
  note: string | null;
}

export type Requester =
  | { kind: 'actor'; actorId: string }
  | { kind: 'external'; text: string };

export interface Ticket {
  id: string;
  boardId: string;
  areaId: string | null;
  title: string;
  descriptionMd: string;
  type: TicketType;
  status: TicketStatus;
  priority: Priority;
  doAt: When | null;
  durationMin: number | null;
  deadline: When | null;
  /** One short sentence: the next thing to do. It's the owner's move while status is wait-ido, otherwise the owner bot's. */
  nextStep?: string | null;
  requester: Requester | null;
  labels: string[];
  checklist: ChecklistItem[];
  sources: SourceRef[];
  /** "gmail:abc" keys, for lookups. Derived from sources. */
  sourceKeys: string[];
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  closedAt: string | null;
  closedBy: string | null;
  statusSince: string;
  deleted: boolean;
  legacyTodoistId: string | null;
  calEventId: string | null;
  /** Normalized title, for idempotent create by title. */
  normTitle: string;
  /** Last sequence number used for this ticket's comments and events, so same-millisecond writes keep their order. */
  seq: number;
  /** Who made the latest change (field, status, comment). Drives the bots' doorbells. */
  lastActorId?: string;
  /** When the latest comment was added (any author). Lets the doorbell tell a comment from other small changes. */
  lastCommentAt?: string;
}

export interface Comment {
  id: string;
  ticketId: string;
  authorActorId: string;
  bodyMd: string;
  createdAt: string;
  editedAt: string | null;
  seq: number;
}

export interface Reminder {
  id: string;
  ticketId: string;
  /** Absolute UTC instant, or null when relative to do_at. */
  atUtc: string | null;
  offsetMin: number | null;
  channel: 'push' | 'email';
  sentAt: string | null;
  createdBy: string;
  /** When it fires (UTC). Recomputed when do_at moves; null when an offset reminder has no timed do_at. */
  dueAt: string | null;
  /** True until sent or skipped. The dispatcher queries on this. */
  pending: boolean;
}

/** Append-only audit row. One per changed field. */
export interface TicketEvent {
  id: string;
  ticketId: string;
  actorId: string;
  at: string;
  field: string;
  old: unknown;
  new: unknown;
  approvalRef: string | null;
  seq: number;
}

export const sourceKey = (kind: SourceKind, externalId: string) => `${kind}:${externalId}`;
