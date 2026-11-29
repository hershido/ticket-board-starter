import { api, ApiError, type BoardInfo, type Folder, type Status, type Ticket, type TicketDetail, type TreeBoard } from './api.js';
import { initAuth, signIn, signOut, type AuthUser } from './auth.js';
import { h, mount, sheet, toast, txt } from './dom.js';
import { avatarEl, pickAvatar, syncAvatarImages } from './avatar.js';
import { calendarView, calHref, type CalView } from './calendar.js';
import { enablePush, pushState } from './push.js';
import { friendly, friendlyInstant, isPast, snoozeOptions, toInput, todayLocal, addDays } from './time.js';

const root = document.getElementById('app')!;
let boards: BoardInfo[] = [];
let tree: TreeBoard[] = [];
let user: AuthUser | null = null;
/** The board owner's name (from instance.json via /me). */
let ownerSelf = 'You';

const SECTION_LABEL: Record<string, string> = {
  'wait-ido': 'Waiting on you',
  urgent: 'Urgent (p1–p2)',
  doing: 'In progress',
  'wait-ext': 'Waiting on others',
  overdue: 'Overdue',
  open: 'Everything else',
  'recently-closed': 'Recently done',
};
const STATUS_LABEL: Record<Status, string> = {
  new: 'New',
  assigned: 'Assigned',
  doing: 'Doing',
  'wait-ido': 'Waiting on you',
  'wait-ext': 'Waiting on others',
  done: 'Done',
  cancelled: 'Cancelled',
};
const ownerName = (id: string | null) => boards.find((b) => b.owner === id && !b.is_triage)?.owner_name ?? boards.find((b) => b.owner === id)?.owner_name ?? id ?? '?';
const isClosed = (t: Ticket) => t.status === 'done' || t.status === 'cancelled';

// ───────────────────────── small stored preferences (this browser only) ─────────────────────────

function pref<T>(key: string, fallback: T): T {
  try {
    const v = localStorage.getItem(`tb.${key}`);
    return v === null ? fallback : (JSON.parse(v) as T);
  } catch {
    return fallback;
  }
}
function setPref(key: string, v: unknown) {
  try {
    localStorage.setItem(`tb.${key}`, JSON.stringify(v));
  } catch {
    /* private mode: fine */
  }
}

// ───────────────────────── folders ─────────────────────────

interface FolderInfo {
  folder: Folder;
  board: string;
  parent: string | null;
}
let folderIndex = new Map<string, FolderInfo>();

function indexTree() {
  folderIndex = new Map();
  const walk = (board: string, parent: string | null, fs: Folder[]) => {
    for (const f of fs) {
      folderIndex.set(f.id, { folder: f, board, parent });
      walk(board, f.id, f.children);
    }
  };
  for (const b of tree) walk(b.id, null, b.folders);
}

/** The folder chain from the board root down to this folder. */
function chain(areaId: string | null): Folder[] {
  const out: Folder[] = [];
  for (let id = areaId; id && out.length < 10; id = folderIndex.get(id)?.parent ?? null) {
    const f = folderIndex.get(id);
    if (!f) break;
    out.unshift(f.folder);
  }
  return out;
}

const folderHref = (board: string, area?: string | null) => `#/b/${encodeURIComponent(board)}${area ? `/${encodeURIComponent(area)}` : ''}`;
const boardLabel = (b: Pick<TreeBoard, 'is_triage' | 'name'>) => (b.is_triage ? 'Unsorted inbox' : b.name);

// ───────────────────────── avatars ─────────────────────────

const boardAvatar = (b: TreeBoard, size = 20) =>
  avatarEl({ avatar: b.avatar ?? (b.is_triage ? { kind: 'emoji', value: '📥' } : null), key: `board:${b.id}`, name: b.name, kind: 'bot', size });
const folderAvatar = (f: Folder, size = 18) => avatarEl({ avatar: f.avatar, key: `area:${f.id}`, name: f.name, kind: 'folder', size });
/** A bot (or the owner) by actor id: the avatar of the bot's own board. */
function actorAvatar(actorId: string | null, size = 16) {
  if (actorId === 'ido') return avatarEl({ avatar: null, key: '', name: ownerSelf, kind: 'person', size });
  const b = tree.find((x) => x.owner === actorId && !x.is_triage) ?? tree.find((x) => x.owner === actorId);
  return b ? boardAvatar(b, size) : avatarEl({ avatar: null, key: '', name: ownerName(actorId), kind: 'bot', size });
}
const ownerBadge = (actorId: string | null, size = 14) => h('span', { class: 'owner-badge', dir: 'ltr' }, actorAvatar(actorId, size), ownerName(actorId));

/** Tap an avatar on a folder page to change it. */
async function changeAvatar(target: { board: string } | { area: string }, label: string, current: TreeBoard['avatar']) {
  const choice = await pickAvatar(`Avatar for ${label}`, current);
  if (!choice) return;
  try {
    await api.setAvatar(target, choice);
    await refreshTree();
    refreshPage();
    toast('Avatar saved');
  } catch (e) {
    toast(e instanceof Error ? e.message : 'Failed');
  }
}

async function refreshTree() {
  tree = await api.tree();
  indexTree();
  await syncAvatarImages(tree).catch(() => false);
  renderSide();
}

// ───────────────────────── layout ─────────────────────────
// Desktop (≥ 900px): sidebar · page · optional ticket panel. Phone: page and bottom tabs.

const wide = matchMedia('(min-width: 900px)');
const panelFits = matchMedia('(min-width: 1180px)');
const side = h('aside', { class: 'side' });
const mainCol = h('div', { class: 'main-col' });
const panel = h('aside', { class: 'panel', 'aria-label': 'Ticket' });
const tabs = h('nav', { class: 'tabs' });
let active = '';
let panelTicket: string | null = null;
/** Re-renders the page under the panel after a change (set by each list page). */
let refreshPage: () => void = () => {};

function layout() {
  root.replaceChildren(h('div', { class: 'app' }, side, mainCol, panel), tabs);
}

function setActive(key: string) {
  active = key;
  renderSide();
  renderTabs();
}

function renderTabs() {
  const tab = (hash: string, label: string, icon: string, key: string) => h('a', { href: hash, class: `tab ${active === key || (key === 'boards' && (active.startsWith('folder:') || active === 'all')) ? 'active' : ''}` }, h('span', { class: 'tab-icon', 'aria-hidden': 'true' }, icon), label);
  mount(tabs, tab('#/today', 'Today', '☀︎', 'today'), tab('#/cal', 'Calendar', '▦', 'calendar'), tab('#/boards', 'Boards', '▤', 'boards'), tab('#/new', 'New', '+', 'new'));
}

function renderSide() {
  const item = (href: string, label: Node | string, key: string, count?: number, cls = '') =>
    h('a', { href, class: `si ${cls} ${active === key ? 'on' : ''}` }, h('span', { class: 'si-label' }, label), count ? h('span', { class: 'si-n' }, String(count)) : null);
  const bots = tree.filter((b) => !b.is_triage).sort((a, b) => b.open - a.open || a.name.localeCompare(b.name));
  const triage = tree.find((b) => b.is_triage);
  mount(side,
    h('div', { class: 'side-brand' }, h('span', { class: 'logo-sm' }, '✓'), 'Tickets'),
    h('a', { href: '#/new', class: 'side-new' }, '+ New ticket'),
    h('a', { href: '#/search', class: `side-search ${active === 'search' ? 'on' : ''}` }, h('span', { 'aria-hidden': 'true' }, '⌕'), 'Search', h('kbd', null, /Mac/.test(navigator.platform) ? '⌘K' : 'Ctrl K')),
    item('#/today', 'Today', 'today'),
    item('#/cal', 'Calendar', 'calendar'),
    item('#/waiting', 'Waiting on you', 'waiting', undefined, 'si-wait'),
    item('#/', 'All open', 'all', tree.reduce((s, b) => s + b.open, 0)),
    h('div', { class: 'side-cap' }, 'Bots'),
    treeNodes(bots, 'side'),
    triage ? item(folderHref(triage.id), h('span', { class: 'owner-badge' }, boardAvatar(triage, 18), 'Unsorted inbox'), `folder:${triage.id}:`, triage.open, 'si-inbox') : null,
    h('div', { class: 'side-foot' }, item('#/settings', 'Settings', 'settings')),
  );
}

/** The bots and their folders as an expandable tree. Used by the sidebar and the phone's Boards page. */
function treeNodes(list: TreeBoard[], where: 'side' | 'page') {
  const open = new Set(pref<string[]>('open', []));
  const toggle = (id: string) => {
    open.has(id) ? open.delete(id) : open.add(id);
    setPref('open', [...open]);
    renderSide();
    if (active === 'boards') void boardsView();
  };
  const node = (key: string, href: string, label: string, count: number, depth: number, kids: Folder[], board: string, areaId: string | null, av: Node): Node[] => {
    const isOpen = open.has(key);
    const me = `folder:${board}:${areaId ?? ''}`;
    return [
      h('div', { class: `tn ${depth === 0 ? 'tn-bot' : ''} ${active === me ? 'on' : ''}`, style: `--depth:${depth}` },
        kids.length
          ? h('button', { class: `tn-caret ${isOpen ? 'open' : ''}`, 'aria-label': isOpen ? `Close ${label}` : `Open ${label}`, onclick: () => toggle(key) }, '›')
          : h('span', { class: 'tn-caret none' }),
        h('a', { href, class: 'tn-link' }, av, txt('span', label, 'tn-name')),
        count ? h('span', { class: 'si-n' }, String(count)) : null,
      ),
      ...(isOpen ? kids.flatMap((f) => node(f.id, folderHref(board, f.id), f.name, f.open, depth + 1, f.children, board, f.id, folderAvatar(f, where === 'page' ? 18 : 16))) : []),
    ];
  };
  return h('div', { class: `tree tree-${where}` }, ...list.flatMap((b) => node(b.id, folderHref(b.id), boardLabel(b), b.open, 0, b.folders, b.id, null, boardAvatar(b, where === 'page' ? 22 : 20))));
}

/** On arriving at a folder, open its parents in the tree once. The arrows can close them again afterwards. */
function revealInTree(board: string, area: string | null) {
  const open = new Set(pref<string[]>('open', []));
  const parents = chain(area).slice(0, -1).map((f) => f.id);
  const want = area ? [board, ...parents] : [];
  if (want.every((id) => open.has(id))) return;
  want.forEach((id) => open.add(id));
  setPref('open', [...open]);
}

/** Render a page into the main column. */
// A quiet refresh (after a change you made here) keeps the current screen until the new data is in:
// no "Loading…" flash, and every scrolled area stays where it was.
let quiet = false;
const SCROLLERS = ['.tg-scroll', '.tray', '.columns'];

function page(key: string, title: string | Node, ...content: (Node | null)[]) {
  const isLoading = content.some((c) => c instanceof HTMLElement && c.dataset.loading);
  if (quiet && isLoading) return;
  const restore = quiet;
  quiet = false;
  const kept = SCROLLERS.map((s) => [s, mainCol.querySelector(s)?.scrollTop ?? 0, mainCol.querySelector(s)?.scrollLeft ?? 0] as const);
  const y = window.scrollY;
  setActive(key);
  mount(mainCol,
    h('header', { class: 'top' },
      typeof title === 'string' ? h('h1', null, title) : title,
      key === 'search' ? null : h('button', { class: 'icon-btn phone-only top-search', 'aria-label': 'Search', onclick: () => (location.hash = '#/search') }, '⌕'),
      h('button', { class: 'icon-btn phone-only', 'aria-label': 'Settings', onclick: () => (location.hash = '#/settings') }, '⚙︎'),
    ),
    h('main', { class: 'content' }, ...content),
  );
  if (restore) {
    for (const [s, top, left] of kept) {
      const el = mainCol.querySelector<HTMLElement>(s);
      if (el) (el.scrollTop = top), (el.scrollLeft = left), (el.dataset.kept = '1');
    }
    window.scrollTo(0, y);
  }
}

function loading() {
  return h('div', { class: 'empty', 'data-loading': '1' }, 'Loading…');
}

function errorBox(e: unknown, retry: () => void) {
  const msg = e instanceof ApiError ? e.message : 'Could not reach the server.';
  return h('div', { class: 'empty' }, h('p', null, msg), h('button', { class: 'btn', onclick: retry }, 'Try again'));
}

// ───────────────────────── ticket row and card ─────────────────────────

interface RowOpts {
  showOwner?: boolean;
  /** Show the folder path, except the part already shown in the page title. */
  showArea?: boolean;
  /** The section heading already says this status, so the row doesn't repeat it. */
  hideStatus?: Status;
  onChange?: () => void;
}

/** The address the app is installed from. Links always use it so they open in the installed app. */
const ticketLink = (id: string) => `${location.origin}/#/t/${encodeURIComponent(id)}`;
function copyLinkButton(id: string) {
  const link = ticketLink(id);
  return h('button', { class: 'btn copy-link', title: link, onclick: async () => {
    try {
      await navigator.clipboard.writeText(link);
      toast('Link copied');
    } catch {
      prompt('Copy this link', link);
    }
  } }, '🔗 Copy link');
}

function openTicket(id: string) {
  if (wide.matches && panelFits.matches) void showPanel(id);
  else location.hash = `#/t/${encodeURIComponent(id)}`;
}

function checkButton(t: Ticket, host: () => HTMLElement, onChange?: () => void) {
  const done = isClosed(t);
  return h('button', {
    class: `check ${done ? 'on' : ''}`,
    'aria-label': done ? `Reopen ${t.id}` : `Mark ${t.id} done`,
    onclick: async (e: Event) => {
      e.stopPropagation();
      const el = host();
      el.classList.add('busy');
      try {
        if (done) {
          await api.reopen(t.id);
          toast(`${t.id} reopened`);
        } else {
          await api.close(t.id);
          el.classList.add('gone');
          toast(`${t.id} done`, { label: 'Undo', run: async () => { await api.reopen(t.id); onChange?.(); } });
        }
        onChange?.();
      } catch (err) {
        el.classList.remove('busy');
        toast(err instanceof Error ? err.message : 'Failed');
      }
    },
  });
}

/**
 * The quiet line under a title. Only what the page doesn't already say:
 * the priority tag for P1/P2 only (the circle's colour shows the rest), and no status tag inside a section named after it.
 */
function metaBits(t: Ticket, opts: RowOpts) {
  const due = t.deadline ?? t.do_at;
  const closed = isClosed(t);
  const overdue = !closed && (isPast(t.do_at) || isPast(t.deadline));
  const checklist = t.checklist.length ? `☑︎ ${t.checklist.filter((c) => c.done).length}/${t.checklist.length}` : null;
  const path = opts.showArea && t.area?.path ? t.area.path.replace(/\//g, ' / ') : null;
  const showStatus = !closed && t.status !== 'new' && t.status !== 'assigned' && t.status !== opts.hideStatus;
  const bit = (cls: string, ...kids: (Node | string | null)[]) => h('span', { class: cls, dir: 'ltr' }, ...kids);
  return [
    !closed && (t.priority === 'p1' || t.priority === 'p2') ? bit('chip prio', t.priority) : null,
    showStatus ? bit(`chip st-${t.status}`, STATUS_LABEL[t.status]) : null,
    due ? bit(overdue ? 'late' : '', t.deadline ? h('span', { class: 'flag', 'aria-label': 'Deadline' }, '⚑') : null, friendly(due)) : null,
    opts.showOwner ? ownerBadge(t.owner) : null,
    path ? txt('span', path, 'path') : null,
    checklist ? bit('', checklist) : null,
    bit('tid', t.id),
  ];
}

/** What happens next on a ticket: the owner's move (wait-ido), the owner bot's, or a guess from the checklist. */
export function nextStep(t: Ticket): { text: string; mine: boolean; who: string; guess: boolean } | null {
  if (isClosed(t)) return null;
  const mine = t.status === 'wait-ido';
  const who = mine ? 'You' : ownerName(t.owner);
  if (t.next_step?.trim()) return { text: t.next_step.trim(), mine, who, guess: false };
  const first = t.checklist.find((c) => !c.done);
  return first ? { text: first.text, mine, who, guess: true } : null;
}

/** The one line under a title that says what's next. Loud when it's the owner's move, quiet otherwise. */
function nextLine(t: Ticket) {
  const n = nextStep(t);
  if (!n) return null;
  if (n.guess) return h('div', { class: 'next guess', dir: 'auto' }, `From checklist: ${n.text}`);
  if (n.mine) return h('div', { class: 'next mine', dir: 'auto' }, h('span', { class: 'next-mark', 'aria-hidden': 'true' }, '▶'), ` You: ${n.text}`);
  return h('div', { class: 'next', dir: 'auto' }, `Next (${n.who}): ${n.text}`);
}

/** A ticket in a list. Every row is laid out left to right, whatever the title's language: circle, then the title with its details under it. */
function ticketRow(t: Ticket, opts: RowOpts = {}) {
  const row: HTMLElement = h('div', { class: `row prio-${t.priority} ${isClosed(t) ? 'closed' : ''} ${panelTicket === t.id ? 'selected' : ''}`, 'data-id': t.id, onclick: () => openTicket(t.id) },
    checkButton(t, () => row, opts.onChange),
    h('div', { class: 'row-main' }, txt('div', t.title, 'row-title'), nextLine(t), h('div', { class: 'row-meta' }, ...metaBits(t, opts))),
  );
  return row;
}

/** A ticket on the board: the same shape as a row, in a card. Its column already says the status. */
function ticketCard(t: Ticket, opts: RowOpts = {}) {
  const mine = nextStep(t)?.mine && !nextStep(t)?.guess;
  const card: HTMLElement = h('div', { class: `card-t prio-${t.priority} ${mine ? 'my-move' : ''} ${panelTicket === t.id ? 'selected' : ''}`, 'data-id': t.id, onclick: () => openTicket(t.id) },
    checkButton(t, () => card, opts.onChange),
    h('div', { class: 'row-main' }, txt('div', t.title, 'row-title'), nextLine(t), h('div', { class: 'row-meta' }, ...metaBits(t, { ...opts, hideStatus: t.status }))),
  );
  return card;
}

// ───────────────────────── smart views ─────────────────────────

async function allOpenView() {
  const load = () => allOpenView();
  refreshPage = load;
  page('all', 'All open', loading());
  try {
    const v = await api.board(2);
    const sections = v.sections.filter((s) => s.count > 0);
    page('all', 'All open',
      sections.length ? null : h('div', { class: 'empty' }, 'Nothing open. 🎉'),
      ...sections.map((s) =>
        h('section', { class: `sec sec-${s.section}` },
          h('h2', null, SECTION_LABEL[s.section] ?? s.section, h('span', { class: 'count' }, String(s.count))),
          ...s.owners.map((o) => h('div', { class: 'group' },
            h('div', { class: 'group-title' }, ownerBadge(o.owner, 16)),
            ...o.tickets.map((t) => ticketRow(t, { showArea: true, hideStatus: s.section === 'wait-ido' || s.section === 'wait-ext' || s.section === 'doing' ? (s.section as Status) : undefined, onChange: changed })),
          )),
        ),
      ),
    );
  } catch (e) {
    page('all', 'All open', errorBox(e, load));
  }
}

async function todayView() {
  refreshPage = () => void todayView();
  page('today', 'Today', loading());
  try {
    const tomorrow = addDays(todayLocal(), 1);
    const [overdue, dueToday, waiting] = await Promise.all([
      api.find({ overdue: true }),
      api.find({ due_before: tomorrow, overdue: false }),
      api.find({ status: ['wait-ido'] }),
    ]);
    // Waiting tickets set for a later day leave Today until their day (they stay on the Waiting page).
    const seen = new Set<string>();
    const uniq = (ts: Ticket[]) => ts.filter((t) => !seen.has(t.id) && seen.add(t.id));
    const block = (title: string, ts: Ticket[], cls = '', hideStatus?: Status) => (ts.length ? h('section', { class: `sec ${cls}` }, h('h2', null, title, h('span', { class: 'count' }, String(ts.length))), ...ts.map((t) => ticketRow(t, { showOwner: true, showArea: true, hideStatus, onChange: changed }))) : null);
    const blocks = [block('Waiting on you', uniq(waiting.tickets.filter((t) => !t.do_at || t.do_at.slice(0, 10) < tomorrow)), 'sec-wait-ido', 'wait-ido'), block('Overdue', uniq(overdue.tickets), 'sec-overdue'), block('Today', uniq(dueToday.tickets))];
    page('today', 'Today', ...(blocks.some(Boolean) ? blocks : [h('div', { class: 'empty' }, 'Nothing due today.')]));
  } catch (e) {
    page('today', 'Today', errorBox(e, () => void todayView()));
  }
}

async function waitingView() {
  refreshPage = () => void waitingView();
  page('waiting', 'Waiting on you', loading());
  try {
    const r = await api.find({ status: ['wait-ido'] });
    page('waiting', 'Waiting on you',
      r.tickets.length
        ? h('section', { class: 'sec' }, ...r.tickets.map((t) => ticketRow(t, { showOwner: true, showArea: true, hideStatus: 'wait-ido', onChange: changed })))
        : h('div', { class: 'empty' }, 'No bot is waiting on you.'),
    );
  } catch (e) {
    page('waiting', 'Waiting on you', errorBox(e, () => void waitingView()));
  }
}

/** Search every ticket, open and closed, by number, title, next step, description, checklist or label. */
function searchView(initial: string) {
  let q = initial;
  let seq = 0;
  let timer = 0;
  const results = h('div', { class: 'search-results' });
  const input = h('input', { type: 'search', class: 'search-input', placeholder: 'Search tickets: number, words, next step…', value: q, autocomplete: 'off', enterkeyhint: 'search', 'aria-label': 'Search tickets' }) as HTMLInputElement;
  const run = async () => {
    const mine = ++seq;
    const words = q.trim();
    if (!words) return mount(results, h('div', { class: 'empty' }, 'Type to search all tickets, open and closed.'));
    try {
      const r = await api.find({ text: words, include_closed: true });
      if (mine !== seq) return;
      const open = r.tickets.filter((t) => !isClosed(t));
      const closed = r.tickets.filter(isClosed);
      const block = (title: string, ts: Ticket[]) => (ts.length ? h('section', { class: 'sec' }, h('h2', null, title, h('span', { class: 'count' }, String(ts.length))), ...ts.map((t) => ticketRow(t, { showOwner: true, showArea: true, onChange: changed }))) : null);
      mount(results, ...(r.tickets.length ? [block('Open', open), block('Closed', closed), r.total > r.tickets.length ? h('div', { class: 'empty' }, `Showing ${r.tickets.length} of ${r.total}. Add a word to narrow it down.`) : null] : [h('div', { class: 'empty' }, `No tickets match “${words}”.`)]));
    } catch (e) {
      if (mine === seq) mount(results, errorBox(e, () => void run()));
    }
  };
  input.addEventListener('input', () => {
    q = input.value;
    history.replaceState(null, '', q.trim() ? `#/search?q=${encodeURIComponent(q.trim())}` : '#/search');
    clearTimeout(timer);
    timer = window.setTimeout(() => void run(), 200);
  });
  input.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter') return;
    const first = results.querySelector<HTMLElement>('.row');
    if (first) first.click();
  });
  refreshPage = () => void run();
  page('search', 'Search', input, results);
  input.focus();
  input.setSelectionRange(q.length, q.length);
  void run();
}

function focusSearch() {
  const input = mainCol.querySelector<HTMLInputElement>('.search-input');
  if (input) return input.focus(), input.select();
  location.hash = '#/search';
}

/** Phone: the bots and their folders. Desktop shows the same tree in the sidebar. */
async function boardsView() {
  refreshPage = () => void boardsView();
  const bots = tree.filter((b) => !b.is_triage).sort((a, b) => b.open - a.open || a.name.localeCompare(b.name));
  const triage = tree.find((b) => b.is_triage);
  page('boards', 'Boards',
    h('a', { class: 'bot all-link', href: '#/' }, h('span', null, '≡ All open'), h('span', { class: 'count' }, String(tree.reduce((s, b) => s + b.open, 0)))),
    treeNodes(bots, 'page'),
    triage ? h('a', { class: 'bot inbox-link', href: folderHref(triage.id) }, h('span', { class: 'owner-badge' }, boardAvatar(triage, 22), 'Unsorted inbox', h('span', { class: 'muted' }, ' (Odi sorts it)')), h('span', { class: 'count' }, String(triage.open))) : null,
  );
}

// ───────────────────────── folder page (a board, or a folder inside it) ─────────────────────────

type Layout = 'list' | 'board';
type FilterKey = 'urgent' | 'overdue' | 'deadline' | 'waiting';
const FILTERS: { key: FilterKey; label: string; test: (t: Ticket) => boolean }[] = [
  { key: 'urgent', label: 'P1–P2', test: (t) => t.priority === 'p1' || t.priority === 'p2' },
  { key: 'overdue', label: 'Overdue', test: (t) => isPast(t.do_at) || isPast(t.deadline) },
  { key: 'deadline', label: 'Has deadline', test: (t) => !!t.deadline },
  { key: 'waiting', label: 'Waiting on you', test: (t) => t.status === 'wait-ido' },
];
const filtersOn = new Set<FilterKey>();

const COLUMNS: { label: string; statuses: Status[]; cls?: string }[] = [
  { label: 'To do', statuses: ['new', 'assigned'] },
  { label: 'Doing', statuses: ['doing'] },
  { label: 'Waiting on you', statuses: ['wait-ido'], cls: 'col-wait' },
  { label: 'Waiting on others', statuses: ['wait-ext'] },
];

// Board layout: drag a card to another column to change its status (desktop; on the phone use the Status button).
let draggingCard: Ticket | null = null;
// The board keeps its usual order (priority, then the earliest date, then oldest first), the same as the server's.
// While dragging, a gap opens in the other column at exactly the spot the card will take there.
const boardTickets = new Map<string, Ticket>();
const dueKey = (t: Ticket) => [t.deadline, t.do_at].filter((v): v is string => !!v).map((v) => (v.length > 10 ? v.slice(0, 16) : `${v}T00:00`)).sort()[0] ?? '~';
// Plain character order on purpose: language-aware comparison sorts "~" (no date) before digits, the server puts it last.
const cmp = (x: string, y: string) => (x < y ? -1 : x > y ? 1 : 0);
const cardOrder = (a: Ticket, b: Ticket) => cmp(a.priority, b.priority) || cmp(dueKey(a), dueKey(b)) || cmp(a.created_at, b.created_at);
/** The card that t would sit just above in this column (null: at the bottom). */
function landingSpot(col: HTMLElement, t: Ticket): HTMLElement | null {
  const cards = [...col.querySelectorAll<HTMLElement>('.card-t')].filter((c) => c.dataset.id !== t.id);
  return cards.find((c) => {
    const other = boardTickets.get(c.dataset.id!);
    return other ? cardOrder(t, other) < 0 : false;
  }) ?? null;
}
let dragHeight = 60;
function cardDrag(el: HTMLElement, t: Ticket) {
  boardTickets.set(t.id, t);
  el.draggable = true;
  el.addEventListener('dragstart', (e) => {
    draggingCard = t;
    dragHeight = el.offsetHeight;
    e.dataTransfer?.setData('text/plain', t.id);
    if (e.dataTransfer) e.dataTransfer.effectAllowed = 'move';
    el.classList.add('dragging');
  });
  el.addEventListener('dragend', () => {
    draggingCard = null;
    el.classList.remove('dragging');
    document.querySelectorAll('.drop-on').forEach((x) => x.classList.remove('drop-on'));
    document.querySelectorAll('.card-gap').forEach((x) => x.remove());
  });
  return el;
}
function showGap(col: HTMLElement, t: Ticket) {
  const spot = landingSpot(col, t);
  let gap = col.querySelector<HTMLElement>('.card-gap');
  if (gap && gap.nextElementSibling === spot && (spot || !gap.nextElementSibling)) return;
  if (!gap) {
    document.querySelectorAll('.card-gap').forEach((x) => x.remove());
    gap = h('div', { class: 'card-gap', style: `--h:${dragHeight}px` });
  }
  col.insertBefore(gap, spot);
}
function columnDrop(col: HTMLElement, statuses: Status[]) {
  col.addEventListener('dragover', (e) => {
    if (!draggingCard || statuses.includes(draggingCard.status)) return;
    e.preventDefault();
    col.classList.add('drop-on');
    showGap(col, draggingCard);
  });
  col.addEventListener('dragleave', (e) => {
    if (col.contains(e.relatedTarget as Node)) return;
    col.classList.remove('drop-on');
    col.querySelector('.card-gap')?.remove();
  });
  col.addEventListener('drop', async (e) => {
    e.preventDefault();
    col.classList.remove('drop-on');
    const t = draggingCard;
    draggingCard = null;
    if (!t || statuses.includes(t.status)) return;
    const prev = t.status;
    const next = statuses[0]!;
    if (await moveCard(t, next)) toast(`${t.id} → ${STATUS_LABEL[next]}`, { label: 'Undo', run: () => void moveCard(t, prev) });
  });
  col.dataset.statuses = statuses.join(' ');
  return col;
}

/** Put the card in its new column right away, then save. If the save fails, it goes back. */
async function moveCard(t: Ticket, to: Status): Promise<boolean> {
  const from = t.status;
  const place = (s: Status) => {
    const card = mainCol.querySelector<HTMLElement>(`.card-t[data-id="${CSS.escape(t.id)}"]`);
    const col = [...mainCol.querySelectorAll<HTMLElement>('.col[data-statuses]')].find((c) => c.dataset.statuses!.split(' ').includes(s));
    if (card && col) {
      const gap = col.querySelector('.card-gap');
      if (gap) gap.replaceWith(card);
      else col.insertBefore(card, landingSpot(col, t));
      card.classList.add('landed');
      setTimeout(() => card.classList.remove('landed'), 400);
    }
    document.querySelectorAll('.card-gap').forEach((x) => x.remove());
    mainCol.querySelectorAll<HTMLElement>('.col[data-statuses]').forEach((c) => (c.querySelector('.col-head .count')!.textContent = String(c.querySelectorAll('.card-t').length)));
    t.status = s;
  };
  place(to);
  try {
    await api.status(t.id, to);
    changed();
    return true;
  } catch (err) {
    place(from);
    toast(`Not saved, put back: ${err instanceof Error ? err.message : 'no connection'}`);
    return false;
  }
}

async function folderView(boardId: string, areaId: string | null) {
  const key = `folder:${boardId}:${areaId ?? ''}`;
  const load = () => folderView(boardId, areaId);
  refreshPage = () => void load();
  const b = tree.find((x) => x.id === boardId);
  const here = areaId ? folderIndex.get(areaId)?.folder : undefined;
  const title = here?.name ?? (b ? boardLabel(b) : boardId);
  const crumbs = h('div', { class: 'crumbs' },
    b && areaId ? h('a', { href: folderHref(boardId) }, boardLabel(b)) : null,
    ...chain(areaId).slice(0, -1).map((f) => [h('span', { class: 'sep' }, '/'), h('a', { href: folderHref(boardId, f.id), dir: 'auto' }, f.name)]),
    areaId ? h('span', { class: 'sep' }, '/') : null,
    h('span', { class: 'title-av' },
      b ? h('button', { class: 'av-btn', title: 'Change avatar', 'aria-label': `Change the avatar of ${title}`, onclick: () => void changeAvatar(here ? { area: here.id } : { board: boardId }, title, here ? here.avatar : b.avatar) },
        here ? folderAvatar(here, 28) : boardAvatar(b, 28)) : null,
      txt('h1', title),
    ),
  );
  page(key, crumbs, loading());

  let open: Ticket[];
  let closed: Ticket[];
  try {
    const scope = { board: boardId, ...(areaId ? { area: areaId } : {}) };
    [open, closed] = await Promise.all([api.find(scope).then((r) => r.tickets), api.find({ ...scope, closed_since_days: 7 }).then((r) => r.tickets)]);
  } catch (e) {
    page(key, crumbs, errorBox(e, load));
    return;
  }

  const layoutKey = `layout:${boardId}:${areaId ?? ''}`;
  const layout = pref<Layout>(layoutKey, 'list');
  const shown = open.filter((t) => [...filtersOn].every((k) => FILTERS.find((f) => f.key === k)!.test(t)));
  const kids = here ? here.children : (b?.folders ?? []);

  const toolbar = h('div', { class: 'toolbar' },
    h('div', { class: 'seg', role: 'group', 'aria-label': 'Layout' },
      ...(['list', 'board'] as Layout[]).map((l) => h('button', { class: layout === l ? 'on' : '', 'aria-pressed': String(layout === l), onclick: () => { setPref(layoutKey, l); void load(); } }, l === 'list' ? 'List' : 'Board')),
      h('a', { href: calHref(pref<CalView>('cal.view', 'week'), todayLocal(), `?b=${encodeURIComponent(boardId)}${areaId ? `&a=${encodeURIComponent(areaId)}` : ''}`) }, 'Calendar'),
    ),
    h('div', { class: 'chips' },
      ...FILTERS.map((f) => h('button', { class: `fchip ${filtersOn.has(f.key) ? 'on' : ''}`, 'aria-pressed': String(filtersOn.has(f.key)), onclick: () => { filtersOn.has(f.key) ? filtersOn.delete(f.key) : filtersOn.add(f.key); void load(); } }, f.label)),
    ),
  );

  // Phone only (the desktop sidebar already lists the folders): one sideways-scrolling row of the folders that have open tickets.
  const busyKids = kids.filter((f) => f.open > 0);
  const subFolders = busyKids.length
    ? h('div', { class: 'subfolders' }, ...busyKids.map((f) => h('a', { class: 'subfolder', href: folderHref(boardId, f.id) }, folderAvatar(f, 16), txt('span', f.name), h('span', { class: 'si-n' }, String(f.open)))))
    : null;

  const rowOpts: RowOpts = { onChange: changed };
  let body: Node;
  if (!shown.length) {
    body = h('div', { class: 'empty' }, open.length ? 'No tickets match these filters.' : 'No open tickets here.');
  } else if (layout === 'board') {
    body = h('div', { class: 'columns' },
      ...COLUMNS.map((c) => {
        const ts = shown.filter((t) => c.statuses.includes(t.status));
        return columnDrop(h('section', { class: `col ${c.cls ?? ''}` },
          h('h2', { class: 'col-head' }, c.label, h('span', { class: 'count' }, String(ts.length))),
          ...ts.map((t) => cardDrag(ticketCard(t, { ...rowOpts, showArea: true }), t)),
        ), c.statuses);
      }),
    );
  } else {
    // List: tickets right in this folder first, then one section per sub-folder (its own sub-folders included).
    const under = (f: Folder): Set<string> => new Set([f.id, ...f.children.flatMap((c) => [...under(c)])]);
    const groups = kids.map((f) => ({ f, ids: under(f) }));
    const direct = shown.filter((t) => !groups.some((g) => t.area && g.ids.has(t.area.id)));
    body = h('div', null,
      direct.length ? h('section', { class: 'sec' }, ...direct.map((t) => ticketRow(t, rowOpts))) : null,
      ...groups.map(({ f, ids }) => {
        const ts = shown.filter((t) => t.area && ids.has(t.area.id));
        if (!ts.length) return null;
        return h('section', { class: 'sec' },
          h('h2', null, h('a', { href: folderHref(boardId, f.id), class: 'sec-link', dir: 'auto' }, f.name), h('span', { class: 'count' }, String(ts.length))),
          ...ts.map((t) => ticketRow(t, { ...rowOpts, showArea: t.area?.id !== f.id })),
        );
      }),
    );
  }

  const done = closed.length
    ? h('details', { class: 'done-box' }, h('summary', null, `Done this week (${closed.length})`), ...closed.map((t) => ticketRow(t, { ...rowOpts, showArea: true })))
    : null;

  page(key, crumbs, toolbar, subFolders, body, done);
}

// ───────────────────────── ticket detail (a page on the phone, a side panel on desktop) ─────────────────────────

async function showPanel(id: string) {
  panelTicket = id;
  document.body.classList.add('has-panel');
  document.querySelectorAll('.row.selected, .card-t.selected').forEach((e) => e.classList.remove('selected'));
  document.querySelectorAll(`[data-id="${CSS.escape(id)}"]`).forEach((e) => e.classList.add('selected'));
  mount(panel, h('div', { class: 'panel-head' }, h('span', { class: 'muted' }, id), h('button', { class: 'icon-btn', 'aria-label': 'Close', onclick: closePanel }, '✕')), loading());
  const nodes = await ticketContent(id, {
    reload: () => showPanel(id),
    gone: closePanel,
  });
  if (panelTicket !== id) return;
  mount(panel, h('div', { class: 'panel-head' }, h('a', { class: 'muted', href: `#/t/${encodeURIComponent(id)}`, title: 'Open as a page' }, `${id} ↗`), h('span', { class: 'panel-tools' }, copyLinkButton(id), h('button', { class: 'icon-btn', 'aria-label': 'Close', onclick: closePanel }, '✕'))), h('div', { class: 'panel-body' }, ...nodes));
}

function closePanel() {
  panelTicket = null;
  document.body.classList.remove('has-panel');
  panel.replaceChildren();
  document.querySelectorAll('.selected').forEach((e) => e.classList.remove('selected'));
}

/** Something changed: refresh the page, the counts, and the open panel. */
function changed() {
  quiet = true;
  refreshPage();
  void refreshTree().catch(() => {});
}

async function ticketPage(id: string) {
  refreshPage = () => void ticketPage(id);
  page('', id, loading());
  const nodes = await ticketContent(id, { reload: () => ticketPage(id), gone: () => (location.hash = '#/') });
  const back = history.length > 1
    ? h('a', { class: 'back', href: 'javascript:history.back()' }, '‹ Back')
    : h('a', { class: 'back', href: '#/today' }, '‹ Today');
  page('', id, h('div', { class: 'ticket-top' }, back, copyLinkButton(id)), ...nodes);
}

async function ticketContent(id: string, ctx: { reload: () => Promise<void> | void; gone: () => void }): Promise<(Node | null)[]> {
  let t: TicketDetail;
  try {
    t = await api.get(id);
  } catch (e) {
    return [errorBox(e, () => void ctx.reload())];
  }
  const run = async (fn: () => Promise<unknown>, ok?: string) => {
    try {
      await fn();
      if (ok) toast(ok);
      await ctx.reload();
      if (panelTicket === id) changed();
      else void refreshTree().catch(() => {});
    } catch (e) {
      toast(e instanceof Error ? e.message : 'Failed');
    }
  };

  const closed = isClosed(t);
  const actions = h('div', { class: 'actions' },
    closed
      ? h('button', { class: 'btn', onclick: () => run(() => api.reopen(t.id), 'Reopened') }, 'Reopen')
      : h('button', { class: 'btn primary', onclick: () => run(() => api.close(t.id), 'Done ✓') }, '✓ Done'),
    !closed ? h('button', { class: 'btn', onclick: async () => {
      const v = await sheet('Snooze until', snoozeOptions());
      if (v) await run(() => api.update(t.id, { do_at: v }), `Snoozed to ${friendly(v)}`);
    } }, 'Snooze') : null,
    h('button', { class: 'btn', onclick: async () => {
      const s = await sheet<Status>('Status', (Object.keys(STATUS_LABEL) as Status[]).filter((x) => x !== t.status).map((x) => ({ label: STATUS_LABEL[x], value: x })));
      if (!s) return;
      if (s === 'wait-ido') {
        const step = prompt('Your next step (one short sentence)', t.next_step ?? '');
        if (step === null) return;
        await run(() => api.status(t.id, s, undefined, step.trim() || undefined));
        return;
      }
      const note = s === 'wait-ext' ? prompt('Note (optional)') ?? undefined : undefined;
      await run(() => api.status(t.id, s, note || undefined));
    } }, 'Status'),
    h('button', { class: 'btn', onclick: async () => {
      const to = await sheet('Hand to', boards.filter((b) => b.id !== t.board).map((b) => ({ label: b.name, value: b.id })));
      if (!to) return;
      const note = prompt('Why? (goes in the comments)');
      if (note?.trim()) await run(() => api.move(t.id, to, note.trim()), `Moved to ${boards.find((b) => b.id === to)?.name}`);
    } }, 'Move'),
  );

  // Editable fields
  const title = h('input', { class: 'edit', dir: 'auto', value: t.title });
  const desc = h('textarea', { class: 'edit', dir: 'auto', rows: 4, placeholder: 'Description', value: t.description });
  const prio = h('select', { class: 'edit' }, ...['p1', 'p2', 'p3', 'p4'].map((p) => h('option', { value: p, selected: p === t.priority }, p)));
  const save = h('button', { class: 'btn primary', onclick: () => {
    const f: Record<string, unknown> = {};
    if (title.value.trim() !== t.title) f.title = title.value.trim();
    if (desc.value !== t.description) f.description = desc.value;
    if (prio.value !== t.priority) f.priority = prio.value;
    if (!Object.keys(f).length) return toast('Nothing changed');
    void run(() => api.update(t.id, f), 'Saved');
  } }, 'Save');
  // Dates save as soon as one is picked: a day, plus an optional time.
  const dateField = (label: string, field: 'do_at' | 'deadline', current: string | null) => {
    const v = toInput(current);
    const day = h('input', { class: 'edit', type: 'date', value: v.slice(0, 10), 'aria-label': `${label} day` });
    const time = h('input', { class: 'edit', type: 'time', value: v.length > 10 ? v.slice(11, 16) : '', 'aria-label': `${label} time (optional)` });
    const save = () => {
      if (!day.value && time.value) return day.focus();
      const next = day.value ? (time.value ? `${day.value}T${time.value}` : day.value) : null;
      if ((next ?? '') === v) return;
      void run(() => api.update(t.id, { [field]: next }), next ? `${label}: ${friendly(next)}` : `${label} cleared`);
    };
    day.addEventListener('change', save);
    time.addEventListener('change', save);
    const clear = v ? h('button', { class: 'link', onclick: () => { day.value = ''; time.value = ''; save(); } }, 'Clear') : null;
    const late = !closed && isPast(current);
    const extra = [late ? 'overdue' : '', field === 'do_at' && current && t.duration_min ? `${t.duration_min} min` : ''].filter(Boolean).join(' · ');
    return h('div', { class: 'date-field' }, h('span', { class: `date-label ${late ? 'late' : ''}` }, label, extra ? ` · ${extra}` : ''), h('div', { class: 'date-inputs' }, day, time, clear));
  };
  const dates = h('section', { class: 'sect dates' },
    dateField('Do on', 'do_at', t.do_at),
    dateField('⚑ Deadline', 'deadline', t.deadline),
  );

  const checklist = h('section', { class: 'sect' },
    h('h3', null, 'Checklist'),
    ...t.checklist.map((c) => h('label', { class: `item ${c.done ? 'done' : ''}`, dir: 'auto' },
      h('input', { type: 'checkbox', checked: c.done, onchange: (e: Event) => run(() => api.check(t.id, c.id, (e.target as HTMLInputElement).checked)) }),
      txt('span', c.text),
    )),
    h('form', { class: 'add', onsubmit: (e: Event) => {
      e.preventDefault();
      const input = (e.target as HTMLFormElement).elements.namedItem('item') as HTMLInputElement;
      if (input.value.trim()) void run(() => api.checklistAdd(t.id, [input.value.trim()]));
    } }, h('input', { name: 'item', dir: 'auto', placeholder: 'Add item', class: 'edit' }), h('button', { class: 'btn' }, 'Add')),
  );

  const reminders = h('section', { class: 'sect' },
    h('h3', null, 'Reminders'),
    ...t.reminders.map((r) => h('div', { class: 'item' },
      h('span', null, r.due ? friendly(r.due) : `${r.offset_min} min before (no time set)`, r.pending ? '' : ' · sent'),
      r.pending ? h('button', { class: 'link', onclick: () => run(() => api.unremind(t.id, r.id), 'Reminder removed') }, 'Remove') : null,
    )),
    h('form', { class: 'add', onsubmit: (e: Event) => {
      e.preventDefault();
      const input = (e.target as HTMLFormElement).elements.namedItem('at') as HTMLInputElement;
      if (input.value) void run(() => api.remind(t.id, input.value), 'Reminder set');
    } }, h('input', { name: 'at', type: 'datetime-local', class: 'edit' }), h('button', { class: 'btn' }, 'Remind')),
  );

  const comments = h('section', { class: 'sect' },
    h('h3', null, 'Comments'),
    ...t.comments.map((c) => h('div', { class: 'comment' }, h('div', { class: 'muted comment-head' }, ownerBadge(c.author, 16), ` · ${friendlyInstant(c.created_at)}`), txt('div', c.body, 'body'))),
    h('form', { class: 'add', onsubmit: (e: Event) => {
      e.preventDefault();
      const input = (e.target as HTMLFormElement).elements.namedItem('c') as HTMLTextAreaElement;
      if (input.value.trim()) void run(() => api.comment(t.id, input.value.trim()));
    } }, h('textarea', { name: 'c', dir: 'auto', rows: 2, placeholder: 'Comment', class: 'edit' }), h('button', { class: 'btn' }, 'Send')),
  );

  const sources = t.sources.length ? h('section', { class: 'sect' }, h('h3', null, 'Sources'),
    ...t.sources.map((s) => h('div', { class: 'item src' }, s.url ? h('a', { href: s.url, target: '_blank', rel: 'noopener' }, s.ref) : h('span', null, s.ref), s.note ? txt('span', ` · ${s.note}`, 'muted') : null))) : null;

  const historyBox = h('details', { class: 'sect' }, h('summary', null, `History (${t.history.length})`),
    ...[...t.history].reverse().map((e) => h('div', { class: 'hist' },
      h('span', { class: 'muted' }, `${friendlyInstant(e.at)} · ${ownerName(e.actor)}`), ' ',
      h('span', null, e.field === 'created' ? 'created' : `${e.field}: ${short(e.old)} → ${short(e.new)}`),
      e.approval_ref ? h('span', { class: 'muted' }, ` (approved: ${e.approval_ref})`) : null,
    )));

  const where = h('a', { href: folderHref(t.board, t.area?.id), class: 'where' },
    ownerBadge(t.owner, 16),
    t.area?.path ? h('span', { class: 'muted', 'aria-hidden': 'true' }, '›') : null,
    t.area?.path ? txt('span', t.area.path.replace(/\//g, ' › '), 'muted') : null,
  );

  // An empty section is folded into one quiet "+ …" button; tapping it opens the section, ready to type.
  const adders = h('div', { class: 'adders' });
  const fold = (sec: HTMLElement, empty: boolean, label: string) => {
    if (!empty) return;
    sec.hidden = true;
    const b = h('button', { class: 'adder', onclick: () => {
      sec.hidden = false;
      b.remove();
      if (!adders.children.length) adders.remove();
      sec.querySelector<HTMLElement>('input, textarea')?.focus();
    } }, `+ ${label}`);
    adders.appendChild(b);
  };
  fold(checklist, !t.checklist.length, 'Checklist');
  fold(reminders, !t.reminders.length, 'Reminder');
  fold(comments, !t.comments.length, 'Comment');

  const n = nextStep(t);
  const editStep = () => {
    const v = prompt(n?.mine ? 'Your next step' : 'Next step', t.next_step ?? '');
    if (v === null || v.trim() === (t.next_step ?? '')) return;
    void run(() => api.update(t.id, { next_step: v.trim() || null }), v.trim() ? 'Next step saved' : 'Next step cleared');
  };
  const strip = closed
    ? null
    : n && !n.guess
      ? h('button', { class: `next-strip ${n.mine ? 'mine' : ''}`, title: 'Edit next step', onclick: editStep },
          h('span', { class: 'next-mark', 'aria-hidden': 'true' }, n.mine ? '▶' : '→'),
          h('span', { class: 'next-body' }, h('span', { class: 'next-label' }, n.mine ? 'Your next step' : `Next step (${n.who})`), txt('span', n.text, 'next-text')),
          h('span', { class: 'next-edit', 'aria-hidden': 'true' }, '✎'))
      : h('button', { class: 'next-strip empty', onclick: editStep },
          h('span', { class: 'next-mark', 'aria-hidden': 'true' }, '＋'),
          h('span', { class: 'next-body' }, h('span', { class: 'next-label' }, n ? `No next step yet · from checklist: ${n.text}` : 'Add a next step')));

  return [
    strip,
    h('div', { class: 'meta-line' },
      h('span', { class: `chip st-${t.status}` }, STATUS_LABEL[t.status]),
      where,
      h('span', { class: 'muted' }, `${t.type} · since ${friendlyInstant(t.status_since)}`),
    ),
    txt('h2', t.title, 'detail-title'),
    t.description ? txt('div', t.description, 'desc') : null,
    actions,
    dates,
    checklist,
    reminders,
    comments,
    adders.children.length ? adders : null,
    h('details', { class: 'sect' },
      h('summary', null, 'Edit details'),
      h('div', { class: 'fields' },
        h('label', null, 'Title', title),
        h('label', null, 'Priority', prio),
        h('label', null, 'Description', desc),
        save,
      ),
    ),
    sources,
    historyBox,
    h('button', { class: 'link danger', onclick: async () => {
      if (!confirm(`Delete ${t.id}? It stays in the backups and history.`)) return;
      try {
        await api.remove(t.id);
        toast(`${t.id} deleted`);
        ctx.gone();
        changed();
      } catch (e) {
        toast(e instanceof Error ? e.message : 'Failed');
      }
    } }, 'Delete ticket'),
  ];
}

function short(v: unknown): string {
  if (v === null || v === undefined) return '—';
  if (typeof v === 'object' && v && 'kind' in v) {
    const w = v as { kind: string; date?: string; utc?: string };
    return w.kind === 'date' ? w.date! : friendly(w.utc!);
  }
  const s = typeof v === 'string' ? v : JSON.stringify(v);
  return s.length > 40 ? s.slice(0, 40) + '…' : s;
}

// ───────────────────────── new ticket ─────────────────────────

function newView(preset?: { board?: string; area?: string }) {
  refreshPage = () => {};
  const board = h('select', { class: 'edit', name: 'board' }, ...boards.map((b) => h('option', { value: b.id, selected: preset?.board ? b.id === preset.board : b.is_triage }, b.is_triage ? 'Unsorted inbox' : b.name)));
  const areaSel = h('select', { class: 'edit', name: 'area' });
  const fillAreas = () => {
    const b = tree.find((x) => x.id === board.value);
    const opts: Node[] = [h('option', { value: '' }, '— none —')];
    const walk = (fs: Folder[], prefix: string) => fs.forEach((f) => {
      opts.push(h('option', { value: f.id, selected: f.id === preset?.area }, `${prefix}${f.name}`));
      walk(f.children, `${prefix}${f.name} › `);
    });
    walk(b?.folders ?? [], '');
    areaSel.replaceChildren(...opts);
  };
  board.addEventListener('change', fillAreas);
  fillAreas();
  const form = h('form', { class: 'card fields', onsubmit: async (e: Event) => {
    e.preventDefault();
    const f = new FormData(form);
    try {
      const t = await api.create({
        board: f.get('board'),
        ...(f.get('area') ? { area: f.get('area') } : {}),
        title: String(f.get('title') ?? '').trim(),
        description: String(f.get('description') ?? ''),
        type: f.get('type'),
        status: 'new',
        priority: f.get('priority'),
        do_at: f.get('do_at') || undefined,
        requester: { actor: 'ido' },
      });
      void refreshTree().catch(() => {});
      location.hash = `#/t/${t.id}`;
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Failed');
    }
  } },
    h('label', null, 'Title', h('input', { class: 'edit', name: 'title', dir: 'auto', required: true })),
    h('div', { class: 'pair' }, h('label', null, 'Bot', board), h('label', null, 'Folder', areaSel)),
    h('div', { class: 'pair' },
      h('label', null, 'Type', h('select', { class: 'edit', name: 'type' }, ...['task', 'req', 'bug', 'ask'].map((x) => h('option', { value: x }, x)))),
      h('label', null, 'Priority', h('select', { class: 'edit', name: 'priority' }, ...['p1', 'p2', 'p3', 'p4'].map((x) => h('option', { value: x, selected: x === 'p3' }, x)))),
    ),
    h('label', null, 'Do on (optional)', h('input', { class: 'edit', name: 'do_at', type: 'datetime-local' })),
    h('textarea', { class: 'edit', name: 'description', dir: 'auto', rows: 4, placeholder: 'Description' }),
    h('button', { class: 'btn primary' }, 'Create'),
  );
  page('new', 'New ticket', form);
}

// ───────────────────────── settings ─────────────────────────

async function settingsView() {
  refreshPage = () => {};
  const state = await pushState();
  const pushBox = h('section', { class: 'card' }, h('h3', null, 'Notifications'),
    state === 'unsupported' ? h('p', null, 'Add this app to your Home Screen (Safari → Share → Add to Home Screen) and open it from there to turn on notifications.') : null,
    state === 'denied' ? h('p', null, 'Notifications are blocked. Turn them on in iPhone Settings → Notifications → Tickets.') : null,
    state === 'off' ? h('button', { class: 'btn primary', onclick: async () => { try { await enablePush(); toast('Notifications on'); void settingsView(); } catch (e) { toast(e instanceof Error ? e.message : 'Failed'); } } }, 'Turn on notifications') : null,
    state === 'on' ? h('p', null, 'On for this device.') : null,
    state === 'on' ? h('button', { class: 'btn', onclick: async () => { const r = await api.pushTest(); toast(`Sent to ${r.sent} of ${r.devices} device(s)`); } }, 'Send a test') : null,
  );
  page('settings', 'Settings',
    pushBox,
    h('section', { class: 'card' }, h('h3', null, 'Account'), h('p', null, user?.email ?? ''), h('button', { class: 'btn', onclick: () => signOut() }, 'Sign out')),
  );
}

// ───────────────────────── calendar ─────────────────────────

const calDeps = {
  page,
  row: (t: Ticket) => ticketRow(t, { showOwner: true, showArea: true, onChange: changed }),
  openTicket,
  changed,
  tree: () => tree,
  ownerName,
  ownerBadge,
  ownerAvatar: actorAvatar,
  loading,
  errorBox,
  setRefresh: (fn: () => void) => (refreshPage = fn),
  quietly: () => (quiet = true),
  wide,
  pref,
  setPref,
};

// ───────────────────────── routing ─────────────────────────

function route() {
  if (!user) return;
  quiet = false;
  const hash = location.hash || '#/';
  const t = hash.match(/^#\/t\/(.+)$/);
  const f = hash.match(/^#\/b\/([^/]+)(?:\/(.+))?$/);
  const bot = hash.match(/^#\/bot\/(.+)$/);
  const nw = hash.match(/^#\/new(?:\/([^/]+)(?:\/(.+))?)?$/);
  if (t) {
    closePanel();
    void ticketPage(decodeURIComponent(t[1]!));
    return;
  }
  const cal = hash.match(/^#\/cal(?:\/(month|week|day)\/(\d{4}-\d{2}-\d{2}))?(?:\?(.*))?$/);
  if (cal) {
    const q = new URLSearchParams(cal[3] ?? '');
    const view = (cal[1] as CalView | undefined) ?? pref<CalView>('cal.view', wide.matches ? 'week' : 'month');
    void calendarView(calDeps, view, cal[2] ?? todayLocal(), { board: q.get('b') ?? undefined, area: q.get('a') ?? undefined });
    return;
  }
  if (f) {
    const board = decodeURIComponent(f[1]!);
    const area = f[2] ? decodeURIComponent(f[2]) : null;
    revealInTree(board, area);
    void folderView(board, area);
  }
  else if (bot) location.replace(folderHref(decodeURIComponent(bot[1]!)));
  else if (hash === '#/today') void todayView();
  else if (hash === '#/waiting') void waitingView();
  else if (/^#\/search(\?|$)/.test(hash)) searchView(new URLSearchParams(hash.split('?')[1] ?? '').get('q') ?? '');
  else if (hash === '#/boards' || hash === '#/bots') void boardsView();
  else if (nw) newView({ board: nw[1] ? decodeURIComponent(nw[1]) : undefined, area: nw[2] ? decodeURIComponent(nw[2]) : undefined });
  else if (hash === '#/settings') void settingsView();
  else void allOpenView();
}

function signInView(msg?: string) {
  mount(root, h('div', { class: 'signin' },
    h('div', { class: 'logo' }, '✓'),
    h('h1', null, 'Ticket board'),
    msg ? h('p', { class: 'muted' }, msg) : null,
    h('button', { class: 'btn primary', onclick: () => signIn().catch((e) => toast(e.message)) }, 'Sign in with Google'),
  ));
}

async function start() {
  mount(root, h('div', { class: 'empty' }, 'Loading…'));
  window.addEventListener('hashchange', route);
  // Refresh when coming back to the app (bots may have changed things).
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible' || !user) return;
    void refreshTree().catch(() => {});
    refreshPage();
    if (panelTicket) void showPanel(panelTicket);
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && panelTicket) closePanel();
    const typing = e.target instanceof HTMLElement && (e.target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName));
    if (((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') || (e.key === '/' && !typing && !e.metaKey && !e.ctrlKey)) {
      e.preventDefault();
      focusSearch();
    }
  });
  panelFits.addEventListener('change', () => !panelFits.matches && closePanel());
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
  await initAuth(async (u) => {
    user = u;
    if (!u) return signInView();
    try {
      ownerSelf = (await api.me()).name ?? ownerSelf;
      [boards, tree] = await Promise.all([api.boards(), api.tree()]);
      indexTree();
      await syncAvatarImages(tree).catch(() => false);
      layout();
      route();
    } catch (e) {
      if (e instanceof ApiError && e.status === 403) {
        await signOut();
        signInView(`${u.email} isn't allowed. Sign in with your own account.`);
      } else signInView('Could not reach the server.');
    }
  });
}

void start();
