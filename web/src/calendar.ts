// The calendar: month, week and day views of tickets by do-date (and deadlines).
// Desktop: drag a ticket to another day or time, or onto the "No date" tray. Phone: tap to open.
import { api, type Ticket, type TreeBoard } from './api.js';
import { h, toast, txt } from './dom.js';
import { addDays, dayLabel, isPast, nowMinutes, todayLocal, weekday } from './time.js';

export type CalView = 'month' | 'week' | 'day';

export interface CalDeps {
  page: (key: string, title: string | Node, ...content: (Node | null)[]) => void;
  row: (t: Ticket) => HTMLElement;
  openTicket: (id: string) => void;
  changed: () => void;
  tree: () => TreeBoard[];
  ownerName: (id: string | null) => string;
  ownerBadge: (id: string | null, size?: number) => Node;
  ownerAvatar: (id: string | null, size?: number) => Node;
  loading: () => Node;
  errorBox: (e: unknown, retry: () => void) => Node;
  setRefresh: (fn: () => void) => void;
  quietly: () => void;
  wide: MediaQueryList;
  pref: <T>(key: string, fallback: T) => T;
  setPref: (key: string, v: unknown) => void;
}

const HOUR_PX = 48;
const isClosed = (t: Ticket) => t.status === 'done' || t.status === 'cancelled';
const dayOf = (v: string | null) => (v ? v.slice(0, 10) : null);
const timeOf = (v: string | null) => (v && v.length > 10 ? v.slice(11, 16) : null);
const minutesOf = (hm: string) => Number(hm.slice(0, 2)) * 60 + Number(hm.slice(3, 5));
const hm = (min: number) => `${String(Math.floor(min / 60)).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}`;

export const calHref = (view: CalView, date: string, scope = '') => `#/cal/${view}/${date}${scope}`;

/** What a day shows: tickets to do that day, and deadline flags (unless the same ticket is already there). */
interface Item {
  t: Ticket;
  kind: 'do' | 'deadline';
  time: string | null;
}
function itemsFor(day: string, tickets: Ticket[]): Item[] {
  const out: Item[] = [];
  for (const t of tickets) {
    if (dayOf(t.do_at) === day) out.push({ t, kind: 'do', time: timeOf(t.do_at) });
    else if (dayOf(t.deadline) === day) out.push({ t, kind: 'deadline', time: null });
  }
  const rank = (i: Item) => (i.kind === 'deadline' ? 0 : i.time ? 2 : 1);
  return out.sort((a, b) => rank(a) - rank(b) || (a.time ?? '').localeCompare(b.time ?? '') || a.t.priority.localeCompare(b.t.priority));
}

function range(view: CalView, date: string) {
  if (view === 'day') return { from: date, to: date };
  if (view === 'week') {
    const from = addDays(date, -weekday(date));
    return { from, to: addDays(from, 6) };
  }
  const first = date.slice(0, 8) + '01';
  const from = addDays(first, -weekday(first));
  const last = addDays(addDays(first, 32).slice(0, 8) + '01', -1);
  return { from, to: addDays(last, 6 - weekday(last)) };
}

const days = (from: string, to: string) => {
  const out: string[] = [];
  for (let d = from; d <= to && out.length < 62; d = addDays(d, 1)) out.push(d);
  return out;
};

// ───────────────────────── dragging (desktop) ─────────────────────────

// What is being dragged: the ticket's do-date, or its deadline flag.
let dragging: { t: Ticket; kind: 'do' | 'deadline' } | null = null;

function draggable(el: HTMLElement, t: Ticket, kind: 'do' | 'deadline' = 'do') {
  if (isClosed(t)) return el;
  el.draggable = true;
  el.addEventListener('dragstart', (e) => {
    dragging = { t, kind };
    // Where in the block it was grabbed, so the block's top (not the pointer) lands on the half hour.
    grabY = el.classList.contains('ev-block') ? e.clientY - el.getBoundingClientRect().top : 8;
    e.dataTransfer?.setData('text/plain', t.id);
    if (e.dataTransfer) e.dataTransfer.effectAllowed = 'move';
    el.classList.add('dragging');
  });
  el.addEventListener('dragend', () => {
    dragging = null;
    el.classList.remove('dragging');
    document.querySelectorAll('.drop-on').forEach((x) => x.classList.remove('drop-on'));
    document.querySelectorAll('.ev-ghost').forEach((x) => x.remove());
  });
  return el;
}
let grabY = 8;

/** In the hour grid: the half-hour slot the dragged block's top is over. */
function slotAt(e: DragEvent, col: HTMLElement) {
  const y = e.clientY - grabY - col.getBoundingClientRect().top;
  return Math.max(0, Math.min(23 * 60 + 30, Math.round(((y / HOUR_PX) * 60) / 30) * 30));
}

/** Make el a drop target. `target` turns the drop point into the new do-date (or null for "no date"). */
function dropZone(el: HTMLElement, target: (e: DragEvent, t: Ticket) => string | null, deps: CalDeps) {
  el.addEventListener('dragover', (e) => {
    if (!dragging) return;
    e.preventDefault();
    el.classList.add('drop-on');
  });
  el.addEventListener('dragleave', (e) => {
    if (!el.contains(e.relatedTarget as Node)) el.classList.remove('drop-on');
  });
  el.addEventListener('drop', async (e) => {
    e.preventDefault();
    el.classList.remove('drop-on');
    const d = dragging;
    dragging = null;
    if (!d) return;
    const t = d.t;
    const prevDeadline = short(t.deadline);
    // The deadline keeps its time of day (if it had one) wherever it lands.
    const deadlineOn = (day: string) => (timeOf(t.deadline) ? `${day}T${timeOf(t.deadline)}` : day);

    if (d.kind === 'deadline') {
      const day = dayOf(target(e, t));
      if (!day || day === dayOf(t.deadline)) return; // the "No date" tray only clears do-dates
      if (await save(t, { deadline: deadlineOn(day) }, deps)) toast(`${t.id}: deadline → ${label(day)}`, { label: 'Undo', run: () => void save(t, { deadline: prevDeadline }, deps) });
      return;
    }

    const next = target(e, t);
    const prev = short(t.do_at);
    if ((next ?? '') === (prev ?? '')) return;
    const newDay = dayOf(next);
    const dl = dayOf(t.deadline);
    // Offer to bring the deadline along when the two dates were one day, or the ticket now lands after its deadline.
    const together = !!dl && !!newDay && dayOf(prev) === dl && newDay !== dl;
    const late = !!dl && !!newDay && newDay > dl;
    if (!(await save(t, { do_at: next }, deps))) return;
    let msg = next ? `${t.id} → ${label(next.slice(0, 10))}${next.length > 10 ? ' ' + next.slice(11, 16) : ''}` : `${t.id}: no date`;
    if (late) msg += ` · after its deadline (${label(dl!)})`;
    const undo = { label: 'Undo', run: () => void save(t, { do_at: prev }, deps) };
    const moveDeadline = {
      label: 'Move deadline too',
      run: async () => {
        if (await save(t, { deadline: deadlineOn(newDay!) }, deps)) toast(`${t.id}: deadline → ${label(newDay!)}`, { label: 'Undo', run: () => void save(t, { do_at: prev, deadline: prevDeadline }, deps) });
      },
    };
    toast(msg, together || late ? [moveDeadline, undo] : undo);
  });
}

// ───────────────────────── instant changes ─────────────────────────

type CalData = Awaited<ReturnType<typeof api.calendar>>;
type DateFields = { do_at?: string | null; deadline?: string | null };
/** The calendar on screen: its data, and how to draw it again from that data. */
let live: { data: CalData; render: () => void } | null = null;

/** Change the copy on screen, so the calendar can be redrawn at once without asking the server. */
function applyLocal(id: string, f: DateFields) {
  if (!live) return;
  const d = live.data;
  const copies = [...d.tickets, ...d.undated].filter((x) => x.id === id);
  if (!copies.length) return;
  for (const c of copies) Object.assign(c, f);
  const t = copies[0]!;
  const inCal = d.tickets.some((x) => x.id === id);
  const inTray = d.undated.some((x) => x.id === id);
  if ((t.do_at || t.deadline) && !inCal) d.tickets.push(t);
  if (!t.do_at && !t.deadline && inCal) d.tickets = d.tickets.filter((x) => x.id !== id);
  if (t.do_at && inTray) {
    d.undated = d.undated.filter((x) => x.id !== id);
    d.undated_total--;
  }
  if (!t.do_at && !inTray && !isClosed(t)) {
    d.undated.unshift(t);
    d.undated_total++;
  }
}

/** Show the change right away, then save it. If the save fails, put it back and say why. */
async function save(t: Ticket, f: DateFields, deps: CalDeps): Promise<boolean> {
  const before: DateFields = {};
  for (const k of Object.keys(f) as (keyof DateFields)[]) before[k] = short(t[k]);
  applyLocal(t.id, f);
  live?.render();
  try {
    await api.update(t.id, f);
    deps.changed(); // a quiet refresh from the server, so counts and the rest catch up
    return true;
  } catch (err) {
    applyLocal(t.id, before);
    live?.render();
    toast(`Not saved, put back: ${err instanceof Error ? err.message : 'no connection'}`);
    return false;
  }
}

const short = (v: string | null) => (v && v.length > 10 ? v.slice(0, 16) : v);
const label = (day: string) => dayLabel(day, { weekday: 'short', day: 'numeric', month: 'short' });

// ───────────────────────── pieces ─────────────────────────

function chip(i: Item, deps: CalDeps, opts: { showTime?: boolean } = {}) {
  const t = i.t;
  const late = !isClosed(t) && i.kind === 'do' && isPast(t.do_at);
  const el = h('button', {
    class: `ev prio-${t.priority} ${i.kind === 'deadline' ? 'ev-deadline' : ''} ${isClosed(t) ? 'ev-done' : ''} ${late ? 'ev-late' : ''}`,
    'data-tip': `${i.kind === 'deadline' ? '⚑ Deadline: ' : ''}${t.title}`,
    'data-tip-sub': `${i.time ? i.time + ' · ' : ''}${deps.ownerName(t.owner)}${t.area?.path ? ' › ' + t.area.path : ''}`,
    'data-tip-next': !isClosed(t) && t.next_step ? (t.status === 'wait-ido' ? `▶ You: ${t.next_step}` : `Next (${deps.ownerName(t.owner)}): ${t.next_step}`) : undefined,
    'data-tip-mine': !isClosed(t) && t.next_step && t.status === 'wait-ido' ? '1' : undefined,
    onclick: (e: Event) => {
      e.stopPropagation();
      deps.openTicket(t.id);
    },
  },
    i.kind === 'deadline' ? h('span', { class: 'ev-flag', 'aria-label': 'Deadline' }, '⚑') : null,
    opts.showTime && i.time ? h('span', { class: 'ev-time' }, i.time) : null,
    txt('span', t.title, 'ev-title'),
  );
  return draggable(el, t, i.kind);
}

/** Timed tickets that overlap sit side by side. Returns lane index and lane count per item. */
function lanes(items: { start: number; end: number }[]) {
  const order = items.map((x, i) => ({ ...x, i })).sort((a, b) => a.start - b.start || b.end - a.end);
  const out = new Array<{ lane: number; of: number }>(items.length);
  let cluster: typeof order = [];
  let clusterEnd = -1;
  const flush = () => {
    const laneEnds: number[] = [];
    for (const x of cluster) {
      let lane = laneEnds.findIndex((e) => e <= x.start);
      if (lane < 0) lane = laneEnds.push(0) - 1;
      laneEnds[lane] = x.end;
      out[x.i] = { lane, of: 0 };
    }
    for (const x of cluster) out[x.i]!.of = laneEnds.length;
    cluster = [];
  };
  for (const x of order) {
    if (x.start >= clusterEnd && cluster.length) flush();
    cluster.push(x);
    clusterEnd = Math.max(clusterEnd, x.end);
  }
  if (cluster.length) flush();
  return out;
}

// ───────────────────────── views ─────────────────────────

function monthGrid(date: string, list: string[], tickets: Ticket[], deps: CalDeps, reload: () => void, scope: string) {
  const month = date.slice(0, 7);
  const today = todayLocal();
  const wide = deps.wide.matches;
  const head = h('div', { class: 'mg-head' }, ...['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].map((d) => h('span', null, wide ? d : d[0]!)));
  if (!wide) {
    // Phone: dots in the grid, the chosen day's tickets below.
    const grid = h('div', { class: 'mg mg-phone' }, ...list.map((d) => {
      const items = itemsFor(d, tickets).filter((i) => !isClosed(i.t));
      return h('a', { href: calHref('month', d, scope), class: `mg-day ${d.slice(0, 7) !== month ? 'out' : ''} ${d === today ? 'today' : ''} ${d === date ? 'picked' : ''}` },
        h('span', { class: 'mg-num' }, String(Number(d.slice(8)))),
        h('span', { class: 'dots' }, ...items.slice(0, 3).map((i) => h('i', { class: `dot prio-${i.t.priority} ${i.kind === 'deadline' ? 'dl' : ''}` }))),
      );
    }));
    const picked = itemsFor(date, tickets);
    return [head, grid, agendaDay(date, picked, deps, true)];
  }
  // Fit as many tickets in a day as its cell has room for: the month grid stretches to the window height on desktop.
  const cellPx = Math.max(560, window.innerHeight - 170) / Math.ceil(list.length / 7);
  const max = Math.max(4, Math.floor((cellPx - 34) / 23));
  const grid = h('div', { class: 'mg' }, ...list.map((d) => {
    const items = itemsFor(d, tickets);
    const cell = h('div', { class: `mg-cell ${d.slice(0, 7) !== month ? 'out' : ''} ${d === today ? 'today' : ''}` },
      h('a', { class: 'mg-num', href: calHref('day', d, scope) }, String(Number(d.slice(8)))),
      ...items.slice(0, items.length > max ? max - 1 : max).map((i) => chip(i, deps, { showTime: true })),
      items.length > max ? h('a', { class: 'more', href: calHref('day', d, scope) }, `+${items.length - (max - 1)} more`) : null,
    );
    // Dropping on a day keeps the ticket's time, if it had one.
    dropZone(cell, (_e, t) => (timeOf(t.do_at) ? `${d}T${timeOf(t.do_at)}` : d), deps);
    return cell;
  }));
  return [head, grid];
}

function agendaDay(d: string, items: Item[], deps: CalDeps, showEmpty: boolean) {
  const label = d === todayLocal() ? 'Today' : dayLabel(d, { weekday: 'long', day: 'numeric', month: 'short' });
  if (!items.length && !showEmpty) return null;
  return h('section', { class: 'sec agenda' },
    h('h2', null, label, h('span', { class: 'count' }, String(items.length))),
    ...(items.length
      ? items.map((i) => {
          const row = deps.row(i.t);
          if (i.kind === 'deadline') row.classList.add('row-deadline');
          if (i.time) row.querySelector('.row-meta')?.prepend(h('span', { class: 'ev-time' }, i.time));
          return row;
        })
      : [h('div', { class: 'muted agenda-empty' }, 'Nothing planned.')]),
  );
}

/** Week or day: an all-day row on top, an hour grid below. */
function timeGrid(list: string[], tickets: Ticket[], deps: CalDeps, reload: () => void, scope: string) {
  const today = todayLocal();
  const cols = `44px repeat(${list.length}, minmax(0, 1fr))`;
  const header = h('div', { class: 'tg-head', style: `grid-template-columns:${cols}` },
    h('span'),
    ...list.map((d) => h('a', { href: calHref('day', d, scope), class: `tg-day ${d === today ? 'today' : ''}` },
      h('span', { class: 'muted' }, dayLabel(d, { weekday: 'short' })), ' ', h('b', null, String(Number(d.slice(8)))))),
  );
  const allDay = h('div', { class: 'tg-allday', style: `grid-template-columns:${cols}` },
    h('span', { class: 'tg-label' }, 'all day'),
    ...list.map((d) => {
      const cell = h('div', { class: 'tg-ad-cell' }, ...itemsFor(d, tickets).filter((i) => !i.time).map((i) => chip(i, deps)));
      dropZone(cell, () => d, deps);
      return cell;
    }),
  );
  const hours = h('div', { class: 'tg-hours' }, ...Array.from({ length: 24 }, (_, i) => h('span', { style: `top:${i * HOUR_PX}px` }, i ? hm(i * 60) : '')));
  const columns = list.map((d) => {
    const timed = itemsFor(d, tickets).filter((i) => i.time);
    const spans = timed.map((i) => {
      const start = minutesOf(i.time!);
      return { start, end: Math.min(24 * 60, start + Math.max(i.t.duration_min ?? 30, 30)) };
    });
    const lay = lanes(spans);
    const col = h('div', { class: `tg-col ${d === today ? 'today' : ''}` },
      ...timed.map((i, k) => {
        const el = chip(i, deps, { showTime: true });
        const { lane, of } = lay[k]!;
        el.classList.add('ev-block');
        if (spans[k]!.end - spans[k]!.start >= 50) el.classList.add('tall');
        el.style.cssText = `top:${(spans[k]!.start / 60) * HOUR_PX}px;height:${((spans[k]!.end - spans[k]!.start) / 60) * HOUR_PX - 2}px;left:calc(${(lane / of) * 100}% + 2px);width:calc(${100 / of}% - 4px)`;
        return el;
      }),
      d === today ? h('div', { class: 'now-line', style: `top:${(nowMinutes() / 60) * HOUR_PX}px` }) : null,
    );
    // Drop at a time: snaps to the half hour. While dragging, an outline shows exactly where it will land.
    col.addEventListener('dragover', (e) => {
      if (!dragging || dragging.kind !== 'do') return;
      const min = slotAt(e, col);
      const len = Math.max(dragging.t.duration_min ?? 30, 30);
      let ghost = col.querySelector<HTMLElement>('.ev-ghost');
      if (!ghost) {
        document.querySelectorAll('.ev-ghost').forEach((x) => x.remove());
        ghost = h('div', { class: 'ev-ghost' });
        col.appendChild(ghost);
      }
      ghost.textContent = hm(min);
      ghost.style.cssText = `top:${(min / 60) * HOUR_PX}px;height:${(Math.min(len, 24 * 60 - min) / 60) * HOUR_PX - 2}px`;
    });
    col.addEventListener('dragleave', (e) => {
      if (!col.contains(e.relatedTarget as Node)) col.querySelector('.ev-ghost')?.remove();
    });
    col.addEventListener('drop', () => col.querySelector('.ev-ghost')?.remove());
    dropZone(col, (e) => `${d}T${hm(slotAt(e, col))}`, deps);
    return col;
  });
  const body = h('div', { class: 'tg-body', style: `grid-template-columns:${cols}` }, hours, ...columns);
  const scroller = h('div', { class: 'tg-scroll' }, body);
  // Start the view around now on today, otherwise at 07:00.
  requestAnimationFrame(() => {
    if (scroller.dataset.kept) return;
    scroller.scrollTop = list.includes(today) ? Math.max(0, (nowMinutes() / 60 - 2) * HOUR_PX) : 7 * HOUR_PX;
  });
  return [header, allDay, scroller];
}

/**
 * Tickets with no date. Folds away with its "Hide" button (the toolbar's "No date" button brings it back).
 * Its own bot picker narrows just this list, so there is less to scroll through while planning.
 */
function tray(undated: Ticket[], total: number, deps: CalDeps, reload: () => void) {
  const owners = [...new Set(undated.map((t) => t.owner ?? ''))].sort((a, b) => deps.ownerName(a || null).localeCompare(deps.ownerName(b || null)));
  let bot = deps.pref<string>('cal.trayBot', '');
  if (bot && !owners.includes(bot)) bot = '';
  const list = h('div', { class: 'tray-list' });
  const count = h('span', { class: 'count' });
  const fill = () => {
    const ts = bot ? undated.filter((t) => (t.owner ?? '') === bot) : undated;
    count.textContent = String(bot ? ts.length : total);
    list.replaceChildren(
      ...ts.map((t) => draggable(h('button', { class: `ev tray-item prio-${t.priority}`, onclick: () => deps.openTicket(t.id), 'data-tip': t.title, 'data-tip-sub': deps.ownerName(t.owner) },
        deps.ownerAvatar(t.owner, 24), txt('span', t.title, 'ev-title')), t)),
      ...(!bot && total > undated.length ? [h('div', { class: 'muted tray-hint' }, `Showing ${undated.length} of ${total}`)] : []),
    );
  };
  const pick = h('select', { class: 'edit tray-bot', 'aria-label': 'Show tickets of one bot', onchange: () => { bot = pick.value; deps.setPref('cal.trayBot', bot); fill(); } },
    h('option', { value: '' }, 'All bots'),
    ...owners.map((o) => h('option', { value: o, selected: o === bot }, deps.ownerName(o || null))),
  ) as HTMLSelectElement;
  fill();
  const box = h('aside', { class: 'tray' },
    h('div', { class: 'tray-head' }, h('span', null, 'No date ', count),
      h('button', { class: 'link', onclick: () => { deps.setPref('cal.tray', false); reload(); } }, 'Hide')),
    owners.length > 1 ? pick : null,
    h('div', { class: 'muted tray-hint' }, 'Drag onto a day to plan it. Drag here to remove a date.'),
    list,
  );
  dropZone(box, () => null, deps);
  return box;
}

// ───────────────────────── page ─────────────────────────

export async function calendarView(deps: CalDeps, view: CalView, date: string, scope: { board?: string; area?: string }) {
  const scopeQs = scope.board ? `?b=${encodeURIComponent(scope.board)}${scope.area ? `&a=${encodeURIComponent(scope.area)}` : ''}` : '';
  const reload = () => void calendarView(deps, view, date, scope);
  deps.setRefresh(reload);
  deps.setPref('cal.view', view);
  const { from, to } = range(view, date);
  const step = (n: number) => (view === 'day' ? addDays(date, n) : view === 'week' ? addDays(date, 7 * n) : addDays(date.slice(0, 8) + '15', 30 * n).slice(0, 8) + '01');
  const title =
    view === 'month' ? dayLabel(date, { month: 'long', year: 'numeric' })
    : view === 'week' ? `${dayLabel(from, { day: 'numeric', month: 'short' })} – ${dayLabel(to, { day: 'numeric', month: 'short', year: 'numeric' })}`
    : dayLabel(date, { weekday: 'long', day: 'numeric', month: 'long' });

  // Finished tickets and the "No date" list are out of the way unless asked for (remembered in this browser).
  const showDone = deps.pref('cal.done', false);
  const showTray = deps.pref('cal.tray', true);
  const toggle = (label: string, on: boolean, title: string, flip: () => void) =>
    h('button', { class: `fchip ${on ? 'on' : ''}`, 'aria-pressed': String(on), title, onclick: () => { flip(); reload(); } }, label);

  const boards = deps.tree();
  const scopeName = scope.board ? (boards.find((b) => b.id === scope.board)?.name ?? scope.board) : '';
  const bot = h('select', { class: 'edit cal-bot', 'aria-label': 'Which bot', onchange: (e: Event) => {
    const v = (e.target as HTMLSelectElement).value;
    location.hash = calHref(view, date, v ? `?b=${encodeURIComponent(v)}` : '');
  } },
    h('option', { value: '' }, 'All bots'),
    ...boards.map((b) => h('option', { value: b.id, selected: b.id === scope.board && !scope.area }, b.is_triage ? 'Unsorted inbox' : b.name)),
    scope.area ? h('option', { value: scope.board, selected: true }, `${scopeName} › folder`) : null,
  );
  const toolbar = h('div', { class: 'cal-bar' },
    h('div', { class: 'cal-nav' },
      h('a', { class: 'btn icon', href: calHref(view, step(-1), scopeQs), 'aria-label': 'Previous' }, '‹'),
      h('a', { class: 'btn', href: calHref(view, todayLocal(), scopeQs) }, 'Today'),
      h('a', { class: 'btn icon', href: calHref(view, step(1), scopeQs), 'aria-label': 'Next' }, '›'),
      h('h2', { class: 'cal-title' }, title),
    ),
    h('div', { class: 'cal-tools' },
      h('div', { class: 'seg', role: 'group', 'aria-label': 'Calendar view' },
        ...(['month', 'week', 'day'] as CalView[]).map((v) => h('a', { href: calHref(v, date, scopeQs), class: v === view ? 'on' : '' }, v[0]!.toUpperCase() + v.slice(1)))),
      bot,
      toggle('Show done', showDone, 'Show finished tickets too', () => deps.setPref('cal.done', !showDone)),
      deps.wide.matches ? toggle('No date', showTray, 'Show the list of tickets with no date', () => deps.setPref('cal.tray', !showTray)) : null,
    ),
  );

  deps.page('calendar', 'Calendar', toolbar, deps.loading());
  let data: CalData;
  try {
    data = await api.calendar(from, to, scope);
  } catch (e) {
    deps.page('calendar', 'Calendar', toolbar, deps.errorBox(e, reload));
    return;
  }
  const draw = () => drawCalendar(deps, { view, date, from, to, data, toolbar, scopeQs, step, reload, showDone, showTray });
  // Redrawing the same calendar from its data keeps every scrolled area where it is.
  live = { data, render: () => live?.data === data && (deps.quietly(), draw()) };
  draw();
}

function drawCalendar(deps: CalDeps, o: { view: CalView; date: string; from: string; to: string; data: CalData; toolbar: Node; scopeQs: string;
  step: (n: number) => string; reload: () => void; showDone: boolean; showTray: boolean }) {
  const { view, date, from, to, data, toolbar, scopeQs, step, reload, showDone, showTray } = o;
  const tickets = showDone ? data.tickets : data.tickets.filter((t) => !isClosed(t));
  let body: (Node | null)[];
  if (view === 'month') body = monthGrid(date, days(from, to), tickets, deps, reload, scopeQs);
  else if (view === 'week' && !deps.wide.matches) body = days(from, to).map((d) => agendaDay(d, itemsFor(d, tickets), deps, d === todayLocal())).filter((x): x is HTMLElement => !!x);
  else body = timeGrid(days(from, to), tickets, deps, reload, scopeQs);
  if (view === 'week' && !deps.wide.matches && !body.length) body = [h('div', { class: 'empty' }, 'Nothing planned this week.')];

  const main = h('div', { class: `cal cal-${view}` }, ...body);
  // Phone: swipe left or right to move by one day, week or month.
  let x0: number | null = null;
  main.addEventListener('touchstart', (e) => (x0 = e.touches[0]!.clientX), { passive: true });
  main.addEventListener('touchend', (e) => {
    if (x0 === null) return;
    const dx = e.changedTouches[0]!.clientX - x0;
    x0 = null;
    if (Math.abs(dx) > 70) location.hash = calHref(view, step(dx < 0 ? 1 : -1), scopeQs);
  });

  const withTray = deps.wide.matches && showTray ? h('div', { class: 'cal-wrap' }, main, tray(data.undated, data.undated_total, deps, reload)) : main;
  deps.page('calendar', 'Calendar', toolbar, withTray);
}
