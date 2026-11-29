import { idToken } from './auth.js';

// Shapes returned by the server (see TicketService.present).
export interface Ticket {
  id: string;
  board: string;
  owner: string | null;
  area: { id: string; path: string | null } | null;
  title: string;
  description: string;
  type: 'task' | 'req' | 'bug' | 'ask';
  status: Status;
  priority: 'p1' | 'p2' | 'p3' | 'p4';
  do_at: string | null;
  duration_min: number | null;
  deadline: string | null;
  next_step: string | null;
  requester: { kind: 'actor'; actorId: string } | { kind: 'external'; text: string } | null;
  labels: string[];
  checklist: { id: string; text: string; done: boolean; done_by: string | null; done_at: string | null }[];
  sources: { ref: string; url: string | null; note: string | null }[];
  created_by: string;
  created_at: string;
  updated_at: string;
  status_since: string;
  closed_at: string | null;
  closed_by: string | null;
}
export type Status = 'new' | 'assigned' | 'doing' | 'wait-ido' | 'wait-ext' | 'done' | 'cancelled';
export interface TicketDetail extends Ticket {
  comments: { id: string; author: string; body: string; created_at: string }[];
  reminders: { id: string; at: string | null; offset_min: number | null; due: string | null; pending: boolean; sent_at: string | null }[];
  history: { at: string; actor: string; field: string; old: unknown; new: unknown; approval_ref: string | null }[];
}
export interface BoardInfo {
  id: string;
  name: string;
  owner: string;
  owner_name: string;
  prefix: string;
  is_triage: boolean;
}
export interface BoardView {
  generated_at: string;
  sections: { section: string; count: number; owners: { owner: string; tickets: Ticket[] }[] }[];
}

export type Avatar = { kind: 'emoji'; value: string } | { kind: 'image'; v: string };
export type AvatarInput = { emoji: string } | { image: string } | { clear: true };
export interface Folder {
  id: string;
  name: string;
  avatar: Avatar | null;
  own: number;
  open: number;
  children: Folder[];
}
export interface TreeBoard {
  id: string;
  name: string;
  owner: string;
  owner_name: string;
  is_triage: boolean;
  avatar: Avatar | null;
  open: number;
  folders: Folder[];
}

export class ApiError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  const token = await idToken();
  const r = await fetch(`/api/ui${path}`, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new ApiError(r.status, data.error ?? `HTTP ${r.status}`);
  return data as T;
}

export const api = {
  me: () => call<{ actor: string; name?: string }>('GET', '/me'),
  boards: () => call<BoardInfo[]>('GET', '/boards'),
  tree: () => call<TreeBoard[]>('GET', '/tree'),
  avatars: () => call<Record<string, { v: string; dataUrl: string }>>('GET', '/avatars'),
  setAvatar: (target: { board: string } | { area: string }, body: AvatarInput) =>
    call<unknown>('PUT', 'board' in target ? `/boards/${encodeURIComponent(target.board)}/avatar` : `/areas/${encodeURIComponent(target.area)}/avatar`, body),
  calendar: (from: string, to: string, scope: { board?: string; area?: string } = {}) => {
    const q = new URLSearchParams({ from, to, ...(scope.board ? { board: scope.board } : {}), ...(scope.area ? { area: scope.area } : {}) });
    return call<{ from: string; to: string; tickets: Ticket[]; undated: Ticket[]; undated_total: number }>('GET', `/calendar?${q}`);
  },
  board: (closedDays = 2) => call<BoardView>('GET', `/board?closed_days=${closedDays}`),
  find: (q: Record<string, unknown>) => call<{ total: number; tickets: Ticket[] }>('POST', '/find', { limit: 200, ...q }),
  get: (id: string) => call<TicketDetail>('GET', `/tickets/${encodeURIComponent(id)}`),
  create: (t: Record<string, unknown>) => call<Ticket>('POST', '/tickets', t),
  update: (id: string, fields: Record<string, unknown>) => call<Ticket>('PATCH', `/tickets/${encodeURIComponent(id)}`, fields),
  status: (id: string, status: Status, note?: string, next_step?: string | null) => call<Ticket>('POST', `/tickets/${encodeURIComponent(id)}/status`, { status, note, next_step }),
  close: (id: string) => call<Ticket>('POST', `/tickets/${encodeURIComponent(id)}/close`, {}),
  reopen: (id: string) => call<Ticket>('POST', `/tickets/${encodeURIComponent(id)}/reopen`, {}),
  move: (id: string, to_owner: string, note: string) => call<Ticket>('POST', `/tickets/${encodeURIComponent(id)}/move`, { to_owner, note }),
  comment: (id: string, body: string) => call<Ticket>('POST', `/tickets/${encodeURIComponent(id)}/comments`, { body }),
  checklistAdd: (id: string, items: string[]) => call<Ticket>('POST', `/tickets/${encodeURIComponent(id)}/checklist`, { items }),
  check: (id: string, item: string, done: boolean) => call<Ticket>('POST', `/tickets/${encodeURIComponent(id)}/checklist/${encodeURIComponent(item)}`, { done }),
  remind: (id: string, at: string) => call<Ticket>('POST', `/tickets/${encodeURIComponent(id)}/reminders`, { at }),
  unremind: (id: string, rid: string) => call<Ticket>('DELETE', `/tickets/${encodeURIComponent(id)}/reminders/${encodeURIComponent(rid)}`),
  remove: (id: string) => call<Ticket>('DELETE', `/tickets/${encodeURIComponent(id)}`),
  pushKey: () => call<{ publicKey: string | null }>('GET', '/push/key'),
  pushSubscribe: (subscription: PushSubscriptionJSON) => call<{ ok: boolean }>('POST', '/push/subscribe', { subscription }),
  pushTest: () => call<{ devices: number; sent: number }>('POST', '/push/test', {}),
};
