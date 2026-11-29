// Tiny DOM helpers. No framework: the app is small and must load fast on a phone.

type Child = Node | string | number | null | undefined | false | Child[];
type Props = Record<string, unknown> & { class?: string; dir?: string };

export function h<K extends keyof HTMLElementTagNameMap>(tag: K, props: Props | null = null, ...children: Child[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props ?? {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v as EventListener);
    else if (k === 'class') el.className = String(v);
    else if (k === 'value' && 'value' in el) (el as HTMLInputElement).value = String(v);
    else if (k === 'checked' && 'checked' in el) (el as HTMLInputElement).checked = !!v;
    else if (v === true) el.setAttribute(k, '');
    else el.setAttribute(k, String(v));
  }
  append(el, children);
  return el;
}

function append(el: Node, children: Child[]) {
  for (const c of children) {
    if (c === null || c === undefined || c === false) continue;
    if (Array.isArray(c)) append(el, c);
    else el.appendChild(typeof c === 'string' || typeof c === 'number' ? document.createTextNode(String(c)) : c);
  }
}

/** User-written text (Hebrew or English): let the browser pick the direction per field. */
export const txt = (tag: 'span' | 'div' | 'p' | 'h1' | 'h2', s: string, cls?: string) => h(tag, { dir: 'auto', class: cls }, s);

export function mount(root: HTMLElement, ...nodes: Child[]) {
  root.replaceChildren();
  append(root, nodes);
}

let toastTimer: number | undefined;
type ToastAction = { label: string; run: () => void };
export function toast(msg: string, action?: ToastAction | ToastAction[]) {
  const host = document.getElementById('toast')!;
  const actions = action ? (Array.isArray(action) ? action : [action]) : [];
  host.replaceChildren(h('span', { dir: 'auto' }, msg));
  if (actions.length) host.appendChild(h('span', { class: 'toast-actions' }, ...actions.map((a) => h('button', { class: 'toast-action', onclick: () => { host.classList.remove('show'); a.run(); } }, a.label))));
  host.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => host.classList.remove('show'), actions.length > 1 ? 9000 : actions.length ? 6000 : 3000);
}

/** Simple bottom sheet for pickers (snooze, move, status). Resolves with the chosen value or null. */
export function sheet<T>(title: string, options: { label: string; value: T; hint?: string }[]): Promise<T | null> {
  return new Promise((resolve) => {
    const close = (v: T | null) => {
      back.remove();
      resolve(v);
    };
    const back = h('div', { class: 'sheet-back', onclick: (e: Event) => e.target === back && close(null) },
      h('div', { class: 'sheet', role: 'dialog', 'aria-label': title },
        h('div', { class: 'sheet-title' }, title),
        options.map((o) => h('button', { class: 'sheet-option', onclick: () => close(o.value) }, h('span', { dir: 'auto' }, o.label), o.hint ? h('span', { class: 'muted' }, o.hint) : null)),
        h('button', { class: 'sheet-option cancel', onclick: () => close(null) }, 'Cancel'),
      ),
    );
    document.body.appendChild(back);
  });
}

/** Hover tips: any element with data-tip shows a small card after a short pause. One listener for the whole app. */
const TIP_DELAY = 400;
let tipTimer = 0;
let tipEl: HTMLElement | null = null;
function hideTip() {
  clearTimeout(tipTimer);
  tipEl?.classList.remove('on');
}
function showTip(target: HTMLElement) {
  tipEl ??= document.body.appendChild(h('div', { class: 'hover-tip', role: 'tooltip' }));
  const sub = target.dataset.tipSub;
  const next = target.dataset.tipNext;
  tipEl.replaceChildren(
    h('div', { class: 'hover-tip-t', dir: 'auto' }, target.dataset.tip ?? ''),
    ...(next ? [h('div', { class: `hover-tip-n ${target.dataset.tipMine ? 'mine' : ''}`, dir: 'auto' }, next)] : []),
    ...(sub ? [h('div', { class: 'hover-tip-s', dir: 'auto' }, sub)] : []),
  );
  const r = target.getBoundingClientRect();
  tipEl.style.left = '0px';
  tipEl.style.top = '0px';
  tipEl.classList.add('on');
  const w = tipEl.offsetWidth, ht = tipEl.offsetHeight, pad = 8;
  const left = Math.max(pad, Math.min(r.left, window.innerWidth - w - pad));
  const below = r.bottom + 6;
  const top = below + ht + pad > window.innerHeight ? Math.max(pad, r.top - ht - 6) : below;
  tipEl.style.left = `${left}px`;
  tipEl.style.top = `${top}px`;
}
document.addEventListener('mouseover', (e) => {
  const target = (e.target as Element | null)?.closest?.<HTMLElement>('[data-tip]');
  if (!target) return;
  if ((e.relatedTarget as Node | null) && target.contains(e.relatedTarget as Node)) return;
  hideTip();
  tipTimer = window.setTimeout(() => target.isConnected && showTip(target), TIP_DELAY);
});
document.addEventListener('mouseout', (e) => {
  const target = (e.target as Element | null)?.closest?.('[data-tip]');
  if (target && !target.contains(e.relatedTarget as Node | null)) hideTip();
});
for (const ev of ['mousedown', 'dragstart', 'wheel', 'keydown']) document.addEventListener(ev, hideTip, true);
window.addEventListener('scroll', hideTip, true);
