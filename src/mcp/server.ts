import { OWNER_NAME, TIME_ZONE, TRIAGE_OWNER } from '../instance.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { RuleError } from '../domain/errors.js';
import { zCreateTicket, zFindTickets, zSource, zStatus, zUpdateTicket } from '../domain/schemas.js';
import { PRIORITIES, TICKET_STATUSES, TICKET_TYPES } from '../domain/types.js';
import type { TicketService } from '../service/tickets.js';
import { whatChangedFor } from '../service/inbox.js';
import { ticketUrl } from '../service/tickets.js';

/**
 * The bots' connector. One fleet key authenticates the
 * connection; every tool takes a required `actor` naming the calling bot.
 * Descriptions restate the vocabulary and tiers because bots read them.
 */

const RULES = `
Vocabulary: type ∈ {${TICKET_TYPES.join(', ')}}; status ∈ {${TICKET_STATUSES.join(', ')}}; priority p1 (most urgent) … p${PRIORITIES.length}.
Permissions: on your own board you may create, edit, set status, close/reopen, edit checklists and reminders.
On another bot's board you may read and comment, and you may hand YOUR ticket to that bot with move_ticket.
${TRIAGE_OWNER ? `${TRIAGE_OWNER} owns "triage". ` : ''}Anything else (editing or closing another bot's ticket, deleting, changing areas) needs
approval_ref: a short pointer to ${OWNER_NAME}'s yes (e.g. "${OWNER_NAME} on WhatsApp 2026-11-23 10:14"). It is logged.
Times: "YYYY-MM-DD" = date only; "YYYY-MM-DDTHH:mm" = ${TIME_ZONE} local time.
Links: every ticket comes with a "url". Whenever you show a ticket id to ${OWNER_NAME} (chat, summary, comment, list), make it a
link to that url: [ERR-42](url) where Markdown renders, otherwise the url right after the id. Never show a bare id.
Next step: every ticket has "next_step", one short sentence with the very next action. While status is wait-ido (waiting on ${OWNER_NAME}) it is ${OWNER_NAME}'s
move and you MUST fill it ("Approve the draft", "Pick a date with the plumber"); otherwise it's your own next action. Keep it current.`.trim();

const zActor = z.string().min(1).describe('Your own bot id, e.g. "errol". Required on every call.');
const zApproval = z.string().optional().describe(`Pointer to ${OWNER_NAME}'s yes. Only needed outside your own board.`);
const zId = z.string().min(1).describe('Ticket id, e.g. "ERR-42"');

type Json = Record<string, unknown> | unknown[] | null;

const TICKET_ID = /^[A-Z][A-Z0-9]*-\d+$/;

/** Give every ticket-shaped object in a tool result a "url", so bots can always link the id. */
export function withTicketLinks(v: unknown, base = ''): unknown {
  if (Array.isArray(v)) return v.map((x) => withTicketLinks(x, base));
  if (!v || typeof v !== 'object') return v;
  const o: Record<string, unknown> = {};
  for (const [k, x] of Object.entries(v)) o[k] = withTicketLinks(x, base);
  if (typeof o.id === 'string' && TICKET_ID.test(o.id) && !o.url) {
    // Keep "url" right after "id" so it reads naturally.
    const { id, ...rest } = o;
    return { id, url: ticketUrl(id as string, base), ...rest };
  }
  return o;
}

export function buildMcpServer(svc: TicketService, log: (line: Record<string, unknown>) => void = () => {}) {
  const server = new McpServer(
    { name: 'ticket-board', version: '0.1.0' },
    { instructions: `${OWNER_NAME}'s ticket board. Whenever you show ${OWNER_NAME} a ticket id, make it a link to the ticket's "url" (e.g. [ERR-42](url)); never a bare id.` },
  );

  /** Every tool: check the actor, run, and turn rule errors into readable tool errors. */
  const tool = <S extends z.ZodRawShape>(
    name: string,
    description: string,
    shape: S,
    run: (args: z.objectOutputType<S, z.ZodTypeAny> & { actor: string }) => Promise<Json>,
  ) => {
    server.registerTool(
      name,
      { description: `${description}\n\n${RULES}`, inputSchema: { actor: zActor, ...shape } },
      (async (args: Record<string, unknown>) => {
        const actor = String(args.actor ?? '');
        const started = Date.now();
        try {
          await svc.requireActor(actor);
          const out = withTicketLinks(await run(args as never), svc.publicUrl);
          log({ tool: name, actor, ok: true, ms: Date.now() - started });
          return { content: [{ type: 'text' as const, text: JSON.stringify(out, null, 2) }] };
        } catch (e) {
          const msg = e instanceof RuleError ? `${e.code}: ${e.message}` : `internal error: ${(e as Error).message}`;
          log({ tool: name, actor, ok: false, error: msg, ms: Date.now() - started });
          return { isError: true, content: [{ type: 'text' as const, text: msg }] };
        }
      }) as never,
    );
  };

  // ── discovery ──
  tool('list_boards', 'List all boards (one per bot, plus "triage") with owner and id prefix. Use this instead of hard-coding ids.', {}, () =>
    svc.listBoards(),
  );
  tool('list_areas', 'List the areas (nested sub-projects) of a board, with full paths like "Home/Garden".', { board: z.string() }, (a) =>
    svc.listAreas(a.board),
  );
  tool(
    'create_area',
    'Create an area on a board. Changing areas needs approval_ref for bots.',
    { board: z.string(), name: z.string(), parent: z.string().optional().describe('Parent area id or path'), approval_ref: zApproval },
    async (a) => svc.createArea(a.actor, a) as unknown as Json,
  );

  // ── reads ──
  tool(
    'find_tickets',
    'Search tickets. By default returns open tickets only; filters combine with AND. Search before you create.',
    zFindTickets.shape,
    async (a) => svc.findTickets(a as never) as unknown as Json,
  );
  tool(
    'get_ticket',
    'One ticket with comments, checklist, sources, reminders and the latest history.',
    { id: zId, history: z.number().int().min(0).max(200).optional().describe('How many history rows (default 20)') },
    async (a) => svc.getTicket(a.id, { events: a.history }) as unknown as Json,
  );
  tool(
    'board_view',
    `The overview of every board${TRIAGE_OWNER ? ` (${TRIAGE_OWNER}'s view)` : ''}: wait-ido, then p1/p2, then doing (per bot), then wait-ext, then overdue, then other open, then recently closed. Grouped by owner.`,
    { include_closed_days: z.number().int().min(0).max(30).optional().describe('Default 2') },
    async (a) => svc.boardView(a.include_closed_days ?? 2) as unknown as Json,
  );
  tool(
    'find_by_source',
    'Find the ticket that carries a source ref like "gmail:<msgId>" or "wa:<msgId>". Returns null if none.',
    { ref: zSource.shape.ref },
    async (a) => (await svc.findBySource(a.ref)) as unknown as Json,
  );

  // ── writes ──
  tool(
    'create_ticket',
    'Create a ticket. type, status and priority are required. Prefer find_or_create_ticket when the work came from a message.',
    { ...zCreateTicket.shape, approval_ref: zApproval },
    async (a) => svc.createTicket(a.actor, a as never) as unknown as Json,
  );
  tool(
    'find_or_create_ticket',
    'Idempotent create. match_by "source_ref": if a ticket already has the first source ref, return it. match_by "title": if an open ticket on the same board has the same title, return it. Returns {created, ticket}.',
    { match_by: z.enum(['source_ref', 'title']), ...zCreateTicket.shape, approval_ref: zApproval },
    async (a) => svc.findOrCreateTicket(a.actor, a.match_by, a as never) as unknown as Json,
  );
  tool(
    'update_ticket',
    'Change some fields. Leave a field out to keep it; pass null to clear do_at, deadline, duration_min, next_step, area or requester.',
    { id: zId, fields: zUpdateTicket, approval_ref: zApproval },
    async (a) => svc.updateTicket(a.actor, a.id, a.fields as never, a.approval_ref) as unknown as Json,
  );
  tool(
    'set_status',
    `Set the status. A note becomes a comment. For wait-ido ALWAYS pass next_step: one short sentence telling ${OWNER_NAME} exactly what to do. Moving off wait-ido or closing clears the old next step unless you pass a new one.`,
    { id: zId, status: zStatus, note: z.string().optional(), next_step: z.string().trim().max(200).nullable().optional().describe(`The next thing to do after this change (${OWNER_NAME}'s if status is wait-ido, otherwise yours). null clears it.`), approval_ref: zApproval },
    async (a) => svc.setStatus(a.actor, a.id, a.status, a.note, a.approval_ref, { nextStep: a.next_step }) as unknown as Json,
  );
  tool(
    'move_ticket',
    'Hand a ticket to another bot (handoff). Keeps the id, history, comments and sources. A note saying why is required.',
    {
      id: zId,
      to_owner: z.string().describe('Bot id or board id ("triage" for the triage queue)'),
      to_area: z.string().optional(),
      status: zStatus.optional().describe('Default: "new" becomes "assigned"; otherwise unchanged'),
      note: z.string().min(1),
      approval_ref: zApproval,
    },
    async (a) => svc.moveTicket(a.actor, a.id, { owner: a.to_owner, area: a.to_area, status: a.status }, a.note, a.approval_ref) as unknown as Json,
  );
  tool('close_ticket', 'Mark done. A note becomes a comment.', { id: zId, note: z.string().optional(), approval_ref: zApproval }, async (a) =>
    svc.closeTicket(a.actor, a.id, a.note, a.approval_ref) as unknown as Json,
  );
  tool('reopen_ticket', 'Reopen a done or cancelled ticket (status becomes assigned).', { id: zId, note: z.string().optional(), approval_ref: zApproval }, async (a) =>
    svc.reopenTicket(a.actor, a.id, a.note, a.approval_ref) as unknown as Json,
  );
  tool('add_comment', 'Add a progress comment. Any bot may comment on any ticket.', { id: zId, body: z.string().min(1) }, async (a) =>
    svc.addComment(a.actor, a.id, a.body) as unknown as Json,
  );
  tool('delete_ticket', 'Soft-delete a ticket. Bots always need approval_ref.', { id: zId, approval_ref: zApproval }, async (a) =>
    svc.deleteTicket(a.actor, a.id, a.approval_ref) as unknown as Json,
  );

  // ── checklist ──
  tool('checklist_add', 'Add checklist items (sub-tasks such as shopping-list lines).', { id: zId, items: z.array(z.string().min(1)).min(1), approval_ref: zApproval }, async (a) =>
    svc.checklistAdd(a.actor, a.id, a.items, a.approval_ref) as unknown as Json,
  );
  tool('checklist_check', 'Tick a checklist item, by item id or exact text.', { id: zId, item: z.string(), approval_ref: zApproval }, async (a) =>
    svc.checklistSet(a.actor, a.id, a.item, true, a.approval_ref) as unknown as Json,
  );
  tool('checklist_uncheck', 'Untick a checklist item.', { id: zId, item: z.string(), approval_ref: zApproval }, async (a) =>
    svc.checklistSet(a.actor, a.id, a.item, false, a.approval_ref) as unknown as Json,
  );
  tool('checklist_remove', 'Remove a checklist item.', { id: zId, item: z.string(), approval_ref: zApproval }, async (a) =>
    svc.checklistRemove(a.actor, a.id, a.item, a.approval_ref) as unknown as Json,
  );
  tool('checklist_reorder', 'Reorder the checklist. Pass every item id once, in the new order.', { id: zId, order: z.array(z.string()), approval_ref: zApproval }, async (a) =>
    svc.checklistReorder(a.actor, a.id, a.order, a.approval_ref) as unknown as Json,
  );

  // ── sources ──
  tool(
    'add_source',
    'Attach a source ref ("gmail:<msgId>", "wa:<msgId>", …). A source can belong to only one ticket.',
    { id: zId, ref: zSource.shape.ref, url: z.string().url().optional(), note: z.string().optional(), approval_ref: zApproval },
    async (a) => svc.addSource(a.actor, a.id, { ref: a.ref, url: a.url, note: a.note }, a.approval_ref) as unknown as Json,
  );

  // ── doorbell ──
  tool(
    'what_changed_for_me',
    `What others (${OWNER_NAME}, other bots) did on your boards since you last asked: new or handed-in tickets, status changes, check-offs, comments. Call it when your "Ticket board doorbell" routine runs, and at the start of your regular routines. Reading it marks everything as seen.`,
    { since: z.string().optional().describe('ISO time to look back from instead of your last check'), peek: z.boolean().optional().describe('true = do not mark as seen') },
    async (a) => (await whatChangedFor(svc.db, a.actor, { since: a.since, markSeen: !a.peek })) as unknown as Json,
  );

  // ── reminders ──
  tool(
    'add_reminder',
    `Remind ${OWNER_NAME} (push to their phone). Pass at (a time) or offset_min (minutes before a timed do_at). Push delivery arrives in a later milestone; the reminder is stored now.`,
    { id: zId, at: z.string().optional(), offset_min: z.number().int().min(0).max(7 * 24 * 60).optional(), approval_ref: zApproval },
    async (a) => svc.addReminder(a.actor, a.id, { at: a.at, offset_min: a.offset_min }, a.approval_ref) as unknown as Json,
  );
  tool('remove_reminder', 'Remove a reminder by id.', { id: zId, reminder_id: z.string(), approval_ref: zApproval }, async (a) =>
    svc.removeReminder(a.actor, a.id, a.reminder_id, a.approval_ref) as unknown as Json,
  );

  return server;
}
