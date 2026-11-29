import { describe, expect, it } from 'vitest';
import { matchesText, normalizeText } from '../src/domain/text.js';
import { isPast, parseWhen, renderWhen, todayLocal } from '../src/domain/time.js';
import { authorize } from '../src/domain/permissions.js';
import type { Actor, Board } from '../src/domain/types.js';

describe('time (Asia/Jerusalem)', () => {
  it('reads a local winter time as UTC+2', () => {
    expect(parseWhen('2026-12-01T10:00', 'x')).toEqual({ kind: 'datetime', utc: '2026-12-01T08:00:00.000Z' });
  });
  it('reads a local summer time as UTC+3', () => {
    expect(parseWhen('2026-07-01 10:00', 'x')).toEqual({ kind: 'datetime', utc: '2026-07-01T07:00:00.000Z' });
  });
  it('keeps explicit offsets', () => {
    expect(parseWhen('2026-12-01T10:00Z', 'x')).toEqual({ kind: 'datetime', utc: '2026-12-01T10:00:00.000Z' });
  });
  it('keeps date-only values as dates', () => {
    expect(parseWhen('2026-12-01', 'x')).toEqual({ kind: 'date', date: '2026-12-01' });
  });
  it('rejects junk with a helpful message', () => {
    expect(() => parseWhen('next tuesday', 'do_at')).toThrow(/do_at: .*YYYY-MM-DD/);
    expect(() => parseWhen('2026-02-31', 'do_at')).toThrow(/not a real date|not a valid date/);
  });
  it('renders back in local time with the offset', () => {
    expect(renderWhen({ kind: 'datetime', utc: '2026-12-01T08:00:00.000Z' })).toBe('2026-12-01T10:00+02:00');
  });
  it('uses the Jerusalem day boundary', () => {
    // 23:30 UTC on Nov 30 is already Dec 1 in Jerusalem.
    expect(todayLocal(new Date('2026-11-30T23:30:00Z'))).toBe('2026-12-01');
    expect(isPast({ kind: 'date', date: '2026-11-30' }, new Date('2026-11-30T21:00:00Z'))).toBe(false);
    expect(isPast({ kind: 'date', date: '2026-11-30' }, new Date('2026-11-30T22:30:00Z'))).toBe(true);
  });
});

describe('Hebrew-aware text', () => {
  it('ignores niqqud and final letters', () => {
    expect(normalizeText('שָׁלוֹם')).toBe(normalizeText('שלומ'));
  });
  it('matches every word in any order', () => {
    expect(matchesText('לקנות חלב ולחם לשבת', 'לחם חלב')).toBe(true);
    expect(matchesText('לקנות חלב', 'ביצים')).toBe(false);
  });
});

describe('permission tiers', () => {
  const errol: Actor = { id: 'errol', kind: 'bot', name: 'Errol', active: true };
  const sorter: Actor = { id: 'sorter', kind: 'bot', name: 'Sorter', active: true, readOnly: true };
  const ido: Actor = { id: 'ido', kind: 'human', name: 'Ido', active: true };
  const errolBoard: Board = { id: 'errol', ownerActorId: 'errol', name: 'Errol', prefix: 'ERR', counter: 0 };
  const peterBoard: Board = { id: 'peter', ownerActorId: 'peter', name: 'Peter', prefix: 'PET', counter: 0 };

  it('lets a bot edit its own board', () => {
    expect(authorize({ actor: errol, action: 'edit', board: errolBoard }).usedApprovalRef).toBeNull();
  });
  it('blocks editing another board without approval_ref, and names the rule', () => {
    expect(() => authorize({ actor: errol, action: 'edit', board: peterBoard })).toThrow(/Errol may not edit tickets on board Peter without approval_ref/);
  });
  it('allows it with approval_ref and reports the ref', () => {
    expect(authorize({ actor: errol, action: 'edit', board: peterBoard, approvalRef: 'Ido said yes' }).usedApprovalRef).toBe('Ido said yes');
  });
  it('lets anyone comment', () => {
    expect(() => authorize({ actor: errol, action: 'comment', board: peterBoard })).not.toThrow();
  });
  it('keeps Sorter read-only, even with approval_ref', () => {
    expect(() => authorize({ actor: sorter, action: 'comment', board: peterBoard, approvalRef: 'x' })).toThrow(/read-only/);
    expect(() => authorize({ actor: sorter, action: 'read' })).not.toThrow();
  });
  it('always needs approval_ref for a bot to delete', () => {
    expect(() => authorize({ actor: errol, action: 'delete', board: errolBoard })).toThrow(/approval_ref/);
  });
  it('lets Ido do anything', () => {
    expect(() => authorize({ actor: ido, action: 'delete', board: peterBoard })).not.toThrow();
  });
});
