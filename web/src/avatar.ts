// Avatars for bots' boards and folders: an emoji, a picture, or (by default) initials / a folder icon.
// Pictures are fetched once and kept in this browser, keyed by version, so lists stay light.
import { api, type Avatar, type AvatarInput, type TreeBoard } from './api.js';
import { h } from './dom.js';

let images: Record<string, { v: string; dataUrl: string }> = {};
try {
  images = JSON.parse(localStorage.getItem('tb.avatars') ?? '{}');
} catch {
  images = {};
}

/** Make sure every picture the tree mentions is here (fetches only when one is new or replaced). */
export async function syncAvatarImages(tree: TreeBoard[]) {
  const want: [string, string][] = [];
  const walk = (prefix: string, id: string, a: Avatar | null) => a?.kind === 'image' && want.push([`${prefix}:${id}`, a.v]);
  for (const b of tree) {
    walk('board', b.id, b.avatar);
    const rec = (fs: TreeBoard['folders']) => fs.forEach((f) => (walk('area', f.id, f.avatar), rec(f.children)));
    rec(b.folders);
  }
  if (want.every(([k, v]) => images[k]?.v === v)) return false;
  images = await api.avatars();
  try {
    localStorage.setItem('tb.avatars', JSON.stringify(images));
  } catch {
    /* storage full or private mode: keep them in memory */
  }
  return true;
}

const HUES = ['#c0392b', '#d9822b', '#b59a1b', '#2f8f5b', '#2f7f9f', '#3a5fb5', '#7b4fb3', '#b0487e'];
const hueFor = (s: string) => HUES[[...s].reduce((n, c) => (n * 31 + c.codePointAt(0)!) >>> 0, 7) % HUES.length]!;
const initials = (name: string) => {
  const words = name.replace(/[^\p{L}\p{N} ]/gu, ' ').trim().split(/\s+/).filter(Boolean);
  return (words.length > 1 ? words[0]![0]! + words[1]![0]! : (words[0] ?? '?').slice(0, 2)).toUpperCase();
};

/**
 * The avatar itself. kind "bot" falls back to coloured initials, "folder" to a folder icon.
 * key is "board:<id>" or "area:<id>" (where a picture would be stored).
 */
export function avatarEl(o: { avatar: Avatar | null | undefined; key: string; name: string; kind: 'bot' | 'folder' | 'person'; size?: number }) {
  const size = o.size ?? 20;
  // Size and circle are set inline too, so an avatar never shows big or square, even before the styles load.
  const style = `--av:${size}px;--avn:${size};width:${size}px;height:${size}px;border-radius:50%`;
  const a = o.avatar;
  if (a?.kind === 'image' && images[o.key]) return h('img', { class: 'av av-img', src: images[o.key]!.dataUrl, alt: '', width: String(size), height: String(size), style: `${style};object-fit:cover`, draggable: 'false' });
  if (a?.kind === 'emoji') return h('span', { class: 'av av-emoji', style, 'aria-hidden': 'true' }, a.value);
  if (o.kind === 'folder') return h('span', { class: 'av av-folder', style, 'aria-hidden': 'true' }, h('span', { class: 'tn-folder' }));
  return h('span', { class: 'av av-initials', style: `${style};--hue:${hueFor(o.name)}`, 'aria-hidden': 'true' }, initials(o.name));
}

const SUGGESTED = ['🤖', '🍳', '🏠', '🛒', '🔧', '🚗', '🧒', '🎒', '💊', '🩺', '💰', '🧾', '📈', '💼', '🎛️', '🎵', '🎸', '🎤', '📚', '✍️', '✈️', '📅', '🌱', '🐶', '❤️', '⭐', '🎯', '📥', '🗂️', '📦'];

/** Shrink a picture to a 128×128 square (centre crop), as small as possible. */
async function shrink(file: File): Promise<string> {
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((ok, fail) => {
      const i = new Image();
      i.onload = () => ok(i);
      i.onerror = () => fail(new Error("That file isn't a picture this browser can read."));
      i.src = url;
    });
    const side = Math.min(img.naturalWidth, img.naturalHeight);
    const c = document.createElement('canvas');
    c.width = c.height = 128;
    c.getContext('2d')!.drawImage(img, (img.naturalWidth - side) / 2, (img.naturalHeight - side) / 2, side, side, 0, 0, 128, 128);
    const tries = [c.toDataURL('image/webp', 0.85), c.toDataURL('image/png'), c.toDataURL('image/jpeg', 0.85)];
    const ok = tries.filter((d) => /^data:image\/(webp|png|jpeg);/.test(d)).sort((a, b) => a.length - b.length);
    return ok[0]!;
  } finally {
    URL.revokeObjectURL(url);
  }
}

/** A small dialog to choose an emoji, upload a picture, or remove the avatar. */
export function pickAvatar(title: string, current: Avatar | null): Promise<AvatarInput | null> {
  return new Promise((resolve) => {
    const close = (v: AvatarInput | null) => {
      back.remove();
      resolve(v);
    };
    const file = h('input', { type: 'file', accept: 'image/*', class: 'av-file', onchange: async () => {
      const f = file.files?.[0];
      if (!f) return;
      status.textContent = 'Preparing the picture…';
      try {
        close({ image: await shrink(f) });
      } catch (e) {
        status.textContent = e instanceof Error ? e.message : 'Could not read that picture.';
      }
    } });
    const typed = h('input', { class: 'edit av-typed', placeholder: 'Or type any emoji', maxlength: '16', 'aria-label': 'Emoji' });
    const status = h('div', { class: 'muted av-status', role: 'status' });
    const back = h('div', { class: 'sheet-back', onclick: (e: Event) => e.target === back && close(null) },
      h('div', { class: 'sheet av-sheet', role: 'dialog', 'aria-label': title },
        h('div', { class: 'sheet-title' }, title),
        h('div', { class: 'av-grid' }, ...SUGGESTED.map((e) => h('button', { class: 'av-pick', 'aria-label': e, onclick: () => close({ emoji: e }) }, e))),
        h('form', { class: 'add', onsubmit: (e: Event) => {
          e.preventDefault();
          const v = typed.value.trim();
          if (!v) return void (status.textContent = 'Type an emoji first.');
          close({ emoji: v });
        } }, typed, h('button', { class: 'btn' }, 'Use')),
        h('label', { class: 'btn av-upload' }, '🖼  Upload a picture', file),
        status,
        current ? h('button', { class: 'sheet-option', onclick: () => close({ clear: true }) }, 'Remove avatar') : null,
        h('button', { class: 'sheet-option cancel', onclick: () => close(null) }, 'Cancel'),
      ),
    );
    document.body.appendChild(back);
  });
}
