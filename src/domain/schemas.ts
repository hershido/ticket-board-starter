import { OWNER_NAME, TRIAGE_OWNER } from '../instance.js';
import { z } from 'zod';
import { PRIORITIES, SOURCE_KINDS, TICKET_STATUSES, TICKET_TYPES } from './types.js';

// Input schemas shared by the service and the MCP tools. Messages are aimed at bots.

const list = (xs: readonly (string | number)[]) => xs.join(', ');

export const zType = z.enum(TICKET_TYPES, {
  errorMap: () => ({ message: `type must be one of: ${list(TICKET_TYPES)}` }),
});
export const zStatus = z.enum(TICKET_STATUSES, {
  errorMap: () => ({ message: `status must be one of: ${list(TICKET_STATUSES)}` }),
});
/** Accept 1..4 or "p1".."p4". */
export const zPriority = z
  .union([z.number(), z.string()])
  .transform((v, ctx) => {
    const n = typeof v === 'number' ? v : Number(String(v).trim().toLowerCase().replace(/^p/, ''));
    if (!PRIORITIES.includes(n as 1)) {
      ctx.addIssue({ code: 'custom', message: 'priority must be p1, p2, p3 or p4 (p1 = most urgent)' });
      return z.NEVER;
    }
    return n as 1 | 2 | 3 | 4;
  });

/** "gmail:<msgId>", "wa:<msgId>", "calendar:<id>", "url:<…>", "other:<…>" */
export const zSourceRefString = z
  .string()
  .trim()
  .refine((s) => {
    const i = s.indexOf(':');
    return i > 0 && SOURCE_KINDS.includes(s.slice(0, i) as 'gmail') && s.length > i + 1;
  }, { message: `source ref must look like "<kind>:<id>" with kind one of: ${list(SOURCE_KINDS)} (e.g. "gmail:18c2f…", "wa:3EB0…")` });

export const zSource = z.object({
  ref: zSourceRefString,
  url: z.string().url().optional(),
  note: z.string().max(500).optional(),
});

export const zRequester = z
  .union([z.object({ actor: z.string().min(1) }), z.object({ external: z.string().min(1).max(200) })])
  .describe('Who asked for this: {"actor":"ido"|"sorter"|<bot id>} or {"external":"free text, e.g. plumber Avi"}');

const zWhenInput = z
  .string()
  .describe('"YYYY-MM-DD" (date only), "YYYY-MM-DDTHH:mm" (Asia/Jerusalem), or ISO with Z/±hh:mm');

export const zCreateTicket = z.object({
  board: z.string().min(1).describe(`Board id (your own bot id${TRIAGE_OWNER ? `, or "triage" for ${TRIAGE_OWNER}` : ''})`),
  area: z.string().optional().describe('Area id or name path inside the board, e.g. "Home/Garden"'),
  title: z.string().trim().min(1).max(300),
  description: z.string().max(20000).default(''),
  type: zType,
  status: zStatus,
  priority: zPriority,
  do_at: zWhenInput.optional(),
  duration_min: z.number().int().positive().max(24 * 60).optional(),
  deadline: zWhenInput.optional(),
  next_step: z.string().trim().max(200).describe(`One short sentence: the very next thing to do. Required when status is wait-ido (what ${OWNER_NAME} must do).`).optional(),
  requester: zRequester.optional(),
  labels: z.array(z.string().trim().min(1).max(50)).max(20).optional(),
  checklist: z.array(z.string().trim().min(1).max(300)).max(100).optional(),
  sources: z.array(zSource).max(20).optional(),
  legacy_todoist_id: z.string().optional(),
});
export type CreateTicketInput = z.input<typeof zCreateTicket>;

/** Partial update. `null` clears a field; leaving it out keeps it. */
export const zUpdateTicket = z.object({
  title: z.string().trim().min(1).max(300).optional(),
  description: z.string().max(20000).optional(),
  type: zType.optional(),
  priority: zPriority.optional(),
  area: z.string().nullable().optional(),
  do_at: zWhenInput.nullable().optional(),
  duration_min: z.number().int().positive().max(24 * 60).nullable().optional(),
  deadline: zWhenInput.nullable().optional(),
  next_step: z.string().trim().max(200).describe(`One short sentence: the very next thing to do. Required when status is wait-ido (what ${OWNER_NAME} must do).`).nullable().optional(),
  requester: zRequester.nullable().optional(),
  labels: z.array(z.string().trim().min(1).max(50)).max(20).optional(),
});
export type UpdateTicketInput = z.input<typeof zUpdateTicket>;

export const zFindTickets = z.object({
  owner: z.string().optional().describe('Bot id that owns the board'),
  board: z.string().optional(),
  area: z.string().optional().describe('Area id or path; includes nested areas'),
  status: z.array(zStatus).optional(),
  type: z.array(zType).optional(),
  priority: z.array(zPriority).optional(),
  due_before: zWhenInput.optional().describe('do_at before this'),
  due_after: zWhenInput.optional().describe('do_at at or after this'),
  overdue: z.boolean().optional().describe('Open and past its do-date or deadline'),
  undated: z.boolean().optional().describe('No do-date and no deadline'),
  deadline_before: zWhenInput.optional(),
  text: z.string().optional().describe('Words to find in id, title, next step, description, checklist or labels (Hebrew-aware)'),
  source_ref: zSourceRefString.optional(),
  closed_since_days: z.number().int().min(0).max(365).optional().describe('Only tickets closed in the last N days'),
  include_closed: z.boolean().optional().describe('Default false: open tickets only (unless status or closed_since_days asks for closed)'),
  limit: z.number().int().min(1).max(200).default(50),
  cursor: z.string().optional(),
});
export type FindTicketsInput = z.input<typeof zFindTickets>;
