import { OWNER_NAME } from '../instance.js';
import { forbidden } from './errors.js';
import type { Actor, Board } from './types.js';

/**
 * Permission tiers
 *
 * On its own board a bot may create, set status, comment, edit checklists,
 * set dates, close and reopen. On another bot's board it may read and
 * comment, and it may hand its own ticket to that board with move_ticket.
 * The triage owner creates there and moves tickets out of it.
 * Anything else needs an approval_ref (a pointer to the owner's yes), which is
 * logged. Delete needs the owner or an approval_ref. the owner (human) may do everything.
 * Read-only actors (e.g. a sorting helper) may only read.
 */
export type Action =
  | 'read'
  | 'create' // create on `board`
  | 'edit' // edit fields, status, checklist, reminders, close, reopen on a ticket of `board`
  | 'comment'
  | 'move' // move a ticket from `board` to `toBoard`
  | 'delete'
  | 'manage_areas';

export interface PermissionCheck {
  actor: Actor;
  action: Action;
  board?: Board;
  toBoard?: Board;
  approvalRef?: string | null;
}

export interface PermissionResult {
  /** The approval_ref that unlocked this action, to be logged. Null when the actor was allowed on its own. */
  usedApprovalRef: string | null;
}

const hasRef = (r: string | null | undefined): r is string => typeof r === 'string' && r.trim().length > 0;

export function authorize(c: PermissionCheck): PermissionResult {
  const { actor, action, board, toBoard } = c;
  const ref = hasRef(c.approvalRef) ? c.approvalRef.trim() : null;

  if (!actor.active) throw forbidden(`${actor.name} is not an active actor`);
  if (actor.kind === 'human') return { usedApprovalRef: null };
  if (action === 'read') return { usedApprovalRef: null };
  if (actor.readOnly) {
    throw forbidden(`${actor.name} is read-only: it may read tickets and look up sources but not change anything`);
  }

  const owns = (b?: Board) => !!b && b.ownerActorId === actor.id;
  const needsRef = (what: string): PermissionResult => {
    if (ref) return { usedApprovalRef: ref };
    throw forbidden(
      `${actor.name} may not ${what} without approval_ref. ` +
        `Get ${OWNER_NAME}'s yes and pass approval_ref (a short pointer to it, e.g. "${OWNER_NAME} in WhatsApp 2026-11-23 10:14").`,
    );
  };

  switch (action) {
    case 'comment':
      return { usedApprovalRef: null };
    case 'create':
      if (owns(board)) return { usedApprovalRef: null };
      return needsRef(`create tickets on board ${board?.name ?? '?'} (bots create only on their own board; hand work over with move_ticket)`);
    case 'edit':
      if (owns(board)) return { usedApprovalRef: null };
      return needsRef(`edit tickets on board ${board?.name ?? '?'}`);
    case 'move':
      // A bot hands its own ticket to any board. The triage owner can therefore "move anything out of Triage".
      if (owns(board)) return { usedApprovalRef: null };
      return needsRef(`move a ticket that is on board ${board?.name ?? '?'} (only that board's owner may hand it on)`);
    case 'delete':
      return needsRef('delete tickets');
    case 'manage_areas':
      return needsRef(`change the areas of board ${board?.name ?? '?'}`);
  }
  // Unreachable, but keeps the compiler and future edits honest.
  void toBoard;
  throw forbidden(`unknown action ${action as string}`);
}
