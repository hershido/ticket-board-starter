/**
 * Normalize text for search and duplicate detection.
 * Handles Hebrew: strips niqqud and cantillation, folds final letters
 * (ך→כ, ם→מ, ן→נ, ף→פ, ץ→צ), and removes geresh/gershayim punctuation.
 */
const FINALS: Record<string, string> = { 'ך': 'כ', 'ם': 'מ', 'ן': 'נ', 'ף': 'פ', 'ץ': 'צ' };

export function normalizeText(s: string): string {
  return s
    .normalize('NFKD')
    .replace(/[֑-ׇ]/g, '') // niqqud, cantillation, Hebrew points
    .replace(/[׳״'"`׳״]/g, '')
    .replace(/[ךםןףץ]/g, (c) => FINALS[c] ?? c)
    .replace(/[̀-ͯ]/g, '') // Latin diacritics
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

/** Every query word must appear in the haystack (order-free). */
export function matchesText(haystack: string, query: string): boolean {
  const h = normalizeText(haystack);
  const words = normalizeText(query).split(' ').filter(Boolean);
  return words.every((w) => h.includes(w));
}
