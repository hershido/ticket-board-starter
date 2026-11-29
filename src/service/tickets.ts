import { OWNER_NAME } from '../instance.js';
import { randomUUID } from 'node:crypto';
import type { Firestore } from 'firebase-admin/firestore';
import { z } from 'zod';
import { BOARD_SECTIONS, compareInSection, compareTickets, isOverdue, sectionOf, type BoardSection } from '../domain/board.js';
import { invalid, notFound, RuleError, conflict, forbidden } from '../domain/errors.js';
import { authorize, type Action } from '../domain/permissions.js';
import {
  zCreateTicket,
  zFindTickets,
  zSource,
  zStatus,
  zUpdateTicket,
  type CreateTicketInput,
  type FindTicketsInput,
  type UpdateTicketInput,
} from '../domain/schemas.js';
import { matchesText, normalizeText } from '../domain/text.js';
import { parseWhen, renderWhen, whenSortKey } from '../domain/time.js';
import {
  isClosedStatus,
  sourceKey,
  type Actor,
  type Area,
  type Avatar,
  type Board,
  type ChecklistItem,
  type Comment,
  type Reminder,
  type Requester,
  type SourceKind,
  type SourceRef,
  type Ticket,
  type TicketEvent,
  type TicketStatus,
} from '../domain/types.js';
import {
  col,
  encodeKey,
  getActor,
  listActors,
  listAreas,
  listBoards,
  loadComments,
  loadEvents,
  loadReminders,
  loadTickets,
  type Tx,
} from '../store/firestore.js';

export interface ServiceOptions {
  now?: () => Date;
  /** Base URL of the web UI, used for ticket links. */
  publicUrl?: string;
}

/** Fields that are tracked one-by-one in the event history. */
const TRACKED: (keyof Ticket)[] = [
  'boardId',
  'areaId',
  'title',
  'descriptionMd',
  'type',
  'status',
  'priority',
  'doAt',
  'durationMin',
  'deadline',
  'nextStep',
  'requester',
  'labels',
  'checklist',
  'sources',
  'deleted',
];

function parse<T extends z.ZodTypeAny>(schema: T, input: unknown): z.output<T> {
  const r = schema.safeParse(input);
  if (r.success) return r.data;
  const msg = r.error.issues
    .map((i) => (i.path.length ? `${i.path.join('.')}: ${i.message}` : i.message))
    .join('; ');
  throw invalid(msg);
}

const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
const shortId = () => randomUUID().replace(/-/g, '').slice(0, 8);

function splitRef(ref: string): { kind: SourceKind; externalId: string } {
  const i = ref.indexOf(':');
  return { kind: ref.slice(0, i) as SourceKind, externalId: ref.slice(i + 1) };
}

export class TicketService {
  private readonly now: () => Date;
  readonly publicUrl: string;

  constructor(readonly db: Firestore, opts: ServiceOptions = {}) {
    this.now = opts.now ?? (() => new Date());
    this.publicUrl = (opts.publicUrl ?? '').replace(/\/$/, '');
  }

  // ───────────────────────── actors, boards, areas ─────────────────────────

  async requireActor(actorId: string, opts: { allowHuman?: boolean } = {}): Promise<Actor> {
    if (!actorId?.trim()) throw invalid('actor is required: pass your own bot id (e.g. "errol")');
    const a = await getActor(this.db, actorId.trim().toLowerCase());
    if (!a || !a.active) {
      const known = (await listActors(this.db)).filter((x) => x.active && x.kind === 'bot').map((x) => x.id);
      throw new RuleError('unauthenticated', `unknown actor "${actorId}". Known bots: ${known.join(', ')}`);
    }
    if (a.kind === 'human' && !opts.allowHuman) {
      throw new RuleError('unauthenticated', `actor "${a.id}" is a human account and can only act through the web app`);
    }
    return a;
  }

  async listBoards() {
    const [boards, actors] = await Promise.all([listBoards(this.db), listActors(this.db)]);
    const names = new Map(actors.map((a) => [a.id, a.name]));
    return boards
      .map((b) => ({ id: b.id, name: b.name, owner: b.ownerActorId, owner_name: names.get(b.ownerActorId) ?? b.ownerActorId, prefix: b.prefix, is_triage: !!b.isTriage }))
      .sort((a, b) => a.id.localeCompare(b.id));
  }

  async listAreas(boardRef: string, includeArchived = false) {
    const board = await this.resolveBoard(boardRef);
    const areas = await listAreas(this.db, board.id);
    const paths = areaPaths(areas);
    return areas
      .filter((a) => includeArchived || !a.archived)
      .map((a) => ({ id: a.id, name: a.name, path: paths.get(a.id)!, parent: a.parentAreaId, archived: a.archived }))
      .sort((a, b) => a.path.localeCompare(b.path));
  }

  async createArea(actorId: string, input: { board: string; name: string; parent?: string; approval_ref?: string }) {
    const actor = await this.requireActor(actorId, { allowHuman: true });
    const board = await this.resolveBoard(input.board);
    await this.guard({ actor, action: 'manage_areas', board, approvalRef: input.approval_ref }, null);
    const name = input.name?.trim();
    if (!name) throw invalid('name is required');
    const areas = await listAreas(this.db, board.id);
    const parent = input.parent ? resolveArea(areas, input.parent, board) : null;
    if (parent && depth(areas, parent.id) >= 5) throw invalid('areas nest at most 5 levels deep');
    if (areas.some((a) => !a.archived && a.parentAreaId === (parent?.id ?? null) && a.name === name)) {
      throw conflict(`area "${name}" already exists there`);
    }
    const area: Area = { id: `${board.id}.${shortId()}`, boardId: board.id, parentAreaId: parent?.id ?? null, name, archived: false };
    await col.areas(this.db).doc(area.id).set(area);
    return area;
  }

  /** Board by id, by name, or by owner bot id (that bot's own, non-triage board). */
  async resolveBoard(ref: string): Promise<Board> {
    const r = ref?.trim().toLowerCase();
    if (!r) throw invalid('board is required');
    const boards = await listBoards(this.db);
    const hit =
      boards.find((b) => b.id === r) ??
      boards.find((b) => b.name.toLowerCase() === r) ??
      boards.find((b) => b.ownerActorId === r && !b.isTriage);
    if (!hit) throw notFound(`no board "${ref}". Boards: ${boards.map((b) => b.id).sort().join(', ')}`);
    return hit;
  }

  // ───────────────────────────── reads ─────────────────────────────

  async getTicket(id: string, opts: { events?: number } = {}) {
    const t = await this.loadTicket(id);
    const [comments, events, reminders] = await Promise.all([
      loadComments(this.db, t.id),
      loadEvents(this.db, t.id, opts.events ?? 20),
      loadReminders(this.db, t.id),
    ]);
    const ctx = await this.viewContext();
    return {
      ...this.present(t, ctx),
      comments: comments.map((c) => ({ id: c.id, author: c.authorActorId, body: c.bodyMd, created_at: c.createdAt, edited_at: c.editedAt })),
      reminders: reminders.map((r) => ({ id: r.id, at: r.atUtc ? renderWhen({ kind: 'datetime', utc: r.atUtc }) : null, offset_min: r.offsetMin, due: r.dueAt ? renderWhen({ kind: 'datetime', utc: r.dueAt }) : null, pending: r.pending, channel: r.channel, sent_at: r.sentAt })),
      history: events.map((e) => ({ at: e.at, actor: e.actorId, field: e.field, old: e.old, new: e.new, approval_ref: e.approvalRef })),
    };
  }

  async findTickets(raw: FindTicketsInput) {
    const f = parse(zFindTickets, raw);
    const now = this.now();
    const wantsClosed =
      !!f.include_closed || f.closed_since_days !== undefined || !!f.status?.some((s) => isClosedStatus(s));
    const [all, ctx] = await Promise.all([loadTickets(this.db, { openOnly: !wantsClosed }), this.viewContext()]);

    let boardIds: Set<string> | null = null;
    if (f.board) boardIds = new Set([(await this.resolveBoard(f.board)).id]);
    if (f.owner) {
      const owner = f.owner.trim().toLowerCase();
      const owned = new Set([...ctx.boards.values()].filter((b) => b.ownerActorId === owner).map((b) => b.id));
      boardIds = boardIds ? new Set([...boardIds].filter((x) => owned.has(x))) : owned;
    }
    let areaIds: Set<string> | null = null;
    if (f.area) {
      const scope = boardIds && boardIds.size === 1 ? ctx.boards.get([...boardIds][0]!) : undefined;
      const area = resolveArea([...ctx.areas.values()], f.area, scope);
      areaIds = new Set([area.id, ...descendants([...ctx.areas.values()], area.id)]);
    }
    const dueBefore = f.due_before ? whenSortKey(parseWhen(f.due_before, 'due_before')) : null;
    const dueAfter = f.due_after ? whenSortKey(parseWhen(f.due_after, 'due_after')) : null;
    const deadlineBefore = f.deadline_before ? whenSortKey(parseWhen(f.deadline_before, 'deadline_before')) : null;
    const closedSince = f.closed_since_days !== undefined ? now.getTime() - f.closed_since_days * 86400000 : null;

    const hits = all.filter((t) => {
      if (boardIds && !boardIds.has(t.boardId)) return false;
      if (areaIds && (!t.areaId || !areaIds.has(t.areaId))) return false;
      if (f.status && !f.status.includes(t.status)) return false;
      if (!f.status && !wantsClosed && isClosedStatus(t.status)) return false;
      if (f.type && !f.type.includes(t.type)) return false;
      if (f.priority && !f.priority.includes(t.priority)) return false;
      if (dueBefore !== null && (!t.doAt || whenSortKey(t.doAt) >= dueBefore)) return false;
      if (dueAfter !== null && (!t.doAt || whenSortKey(t.doAt) < dueAfter)) return false;
      if (deadlineBefore !== null && (!t.deadline || whenSortKey(t.deadline) >= deadlineBefore)) return false;
      if (f.overdue !== undefined && isOverdue(t, now) !== f.overdue) return false;
      if (f.undated !== undefined && (!t.doAt && !t.deadline) !== f.undated) return false;
      if (f.source_ref && !t.sourceKeys.includes(f.source_ref)) return false;
      if (closedSince !== null && (!t.closedAt || Date.parse(t.closedAt) < closedSince)) return false;
      if (f.text && !matchesText([t.id, t.title, t.nextStep ?? '', t.descriptionMd, ...t.checklist.map((c) => c.text), ...t.labels].join(' \n '), f.text)) return false;
      return true;
    });
    hits.sort(compareTickets);
    const offset = f.cursor ? Number.parseInt(f.cursor, 10) || 0 : 0;
    const page = hits.slice(offset, offset + f.limit);
    return {
      total: hits.length,
      tickets: page.map((t) => this.present(t, ctx)),
      next_cursor: offset + f.limit < hits.length ? String(offset + f.limit) : null,
    };
  }

  /** The overview of every board, grouped by owner inside each section. */
  async boardView(includeClosedDays = 2) {
    const now = this.now();
    const [all, ctx] = await Promise.all([loadTickets(this.db, { openOnly: includeClosedDays <= 0 }), this.viewContext()]);
    const since = now.getTime() - includeClosedDays * 86400000;
    const visible = all.filter((t) => !isClosedStatus(t.status) || (t.closedAt && Date.parse(t.closedAt) >= since));
    const sections = BOARD_SECTIONS.map((name) => {
      const tickets = visible.filter((t) => sectionOf(t, now) === name);
      tickets.sort(name === 'recently-closed' ? compareTickets : compareInSection);
      const byOwner = new Map<string, ReturnType<TicketService['present']>[]>();
      for (const t of tickets) {
        const owner = ctx.boards.get(t.boardId)?.ownerActorId ?? '?';
        byOwner.set(owner, [...(byOwner.get(owner) ?? []), this.present(t, ctx)]);
      }
      return {
        section: name as BoardSection,
        count: tickets.length,
        owners: [...byOwner.entries()].map(([owner, ts]) => ({ owner, tickets: ts })),
      };
    });
    return { generated_at: renderWhen({ kind: 'datetime', utc: now.toISOString() }), sections };
  }

  /**
   * The web app's sidebar: every board with its folders (areas) nested, and
   * open-ticket counts. A folder's `open` includes its sub-folders.
   */
  async tree() {
    const [boards, actors, areas, open] = await Promise.all([listBoards(this.db), listActors(this.db), listAreas(this.db), loadTickets(this.db, { openOnly: true })]);
    const names = new Map(actors.map((a) => [a.id, a.name]));
    const own = new Map<string, number>();
    const perBoard = new Map<string, number>();
    for (const t of open) {
      perBoard.set(t.boardId, (perBoard.get(t.boardId) ?? 0) + 1);
      if (t.areaId) own.set(t.areaId, (own.get(t.areaId) ?? 0) + 1);
    }
    type Folder = { id: string; name: string; avatar: Avatar | null; own: number; open: number; children: Folder[] };
    const live = areas.filter((a) => !a.archived);
    const build = (boardId: string, parent: string | null, guard = 0): Folder[] =>
      guard > 6
        ? []
        : live
            .filter((a) => a.boardId === boardId && a.parentAreaId === parent)
            .map((a) => {
              const children = build(boardId, a.id, guard + 1);
              const mine = own.get(a.id) ?? 0;
              return { id: a.id, name: a.name, avatar: a.avatar ?? null, own: mine, open: mine + children.reduce((s, c) => s + c.open, 0), children };
            })
            .sort((x, y) => x.name.localeCompare(y.name));
    return boards
      .map((b) => ({ id: b.id, name: b.name, owner: b.ownerActorId, owner_name: names.get(b.ownerActorId) ?? b.ownerActorId, is_triage: !!b.isTriage, avatar: b.avatar ?? null, open: perBoard.get(b.id) ?? 0, folders: build(b.id, null) }))
      .sort((a, b) => a.id.localeCompare(b.id));
  }

  /**
   * The web app's calendar for local days from..to (inclusive, "YYYY-MM-DD", Jerusalem).
   * Tickets whose do-date or deadline falls in range (done ones too, so they show with ✓),
   * plus the open tickets with no do-date (the "No date" tray). Optional board/folder scope.
   */
  async calendar(q: { from: string; to: string; board?: string; area?: string }) {
    const day = /^\d{4}-\d{2}-\d{2}$/;
    if (!day.test(q.from ?? '') || !day.test(q.to ?? '') || q.from > q.to) throw invalid('from and to must be YYYY-MM-DD, from ≤ to');
    if (Date.parse(q.to) - Date.parse(q.from) > 62 * 86400000) throw invalid('at most 62 days at a time');
    const [all, ctx] = await Promise.all([loadTickets(this.db, { openOnly: false }), this.viewContext()]);
    const board = q.board ? await this.resolveBoard(q.board) : null;
    let areaIds: Set<string> | null = null;
    if (q.area) {
      const area = resolveArea([...ctx.areas.values()], q.area, board ?? undefined);
      areaIds = new Set([area.id, ...descendants([...ctx.areas.values()], area.id)]);
    }
    const inScope = (t: Ticket) => (!board || t.boardId === board.id) && (!areaIds || (!!t.areaId && areaIds.has(t.areaId)));
    const localDay = (w: Ticket['doAt']) => renderWhen(w)?.slice(0, 10) ?? null;
    const inRange = (d: string | null) => !!d && d >= q.from && d <= q.to;
    const scoped = all.filter(inScope);
    const dated = scoped.filter((t) => inRange(localDay(t.doAt)) || inRange(localDay(t.deadline)));
    const undated = scoped.filter((t) => !t.doAt && !isClosedStatus(t.status)).sort(compareTickets);
    return {
      from: q.from,
      to: q.to,
      tickets: dated.sort(compareTickets).map((t) => this.present(t, ctx)),
      undated: undated.slice(0, 200).map((t) => this.present(t, ctx)),
      undated_total: undated.length,
    };
  }

  /**
   * Set or clear the avatar of a bot's board or a folder: an emoji, or a small picture
   * (a PNG, JPEG or WebP data URL up to 80 KB, which the web app resizes first). the owner only.
   */
  async setAvatar(actorId: string, target: { board?: string; area?: string }, input: { emoji?: string; image?: string } | null) {
    const actor = await this.requireActor(actorId, { allowHuman: true });
    if (actor.kind !== 'human') throw forbidden(`only ${OWNER_NAME} sets avatars, from the web app`);
    let ref: FirebaseFirestore.DocumentReference;
    let key: string;
    if (target.area) {
      const snap = await col.areas(this.db).doc(target.area).get();
      if (!snap.exists) throw notFound(`no folder ${target.area}`);
      ref = snap.ref;
      key = `area:${target.area}`;
    } else {
      const board = await this.resolveBoard(target.board ?? '');
      ref = col.boards(this.db).doc(board.id);
      key = `board:${board.id}`;
    }
    let avatar: Avatar | null = null;
    if (input?.emoji !== undefined) {
      const e = String(input.emoji).trim();
      if (!e || [...new Intl.Segmenter().segment(e)].length !== 1 || e.length > 16 || !/\p{Extended_Pictographic}|\p{Regional_Indicator}/u.test(e)) throw invalid('emoji must be one emoji');
      avatar = { kind: 'emoji', value: e };
    } else if (input?.image !== undefined) {
      const img = String(input.image);
      if (!/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(img)) throw invalid('image must be a PNG, JPEG or WebP data URL');
      if (img.length > 110_000) throw invalid('image is too big (resize it to about 128×128 first)');
      avatar = { kind: 'image', v: shortId() };
      await col.avatars(this.db).doc(key).set({ key, dataUrl: img, v: avatar.v });
    }
    if (avatar?.kind !== 'image') await col.avatars(this.db).doc(key).delete();
    await ref.update({ avatar });
    return { key, avatar };
  }

  /** All avatar pictures, keyed "board:<id>" / "area:<id>". The web app caches them by version. */
  async avatarImages() {
    const docs = (await col.avatars(this.db).get()).docs.map((d) => d.data() as { key: string; dataUrl: string; v: string });
    return Object.fromEntries(docs.map((d) => [d.key, { v: d.v, dataUrl: d.dataUrl }]));
  }

  async findBySource(ref: string) {
    const r = parse(z.object({ ref: zSource.shape.ref }), { ref }).ref;
    const idx = await col.sourceIndex(this.db).doc(encodeKey(r)).get();
    if (!idx.exists) return null;
    const t = await this.loadTicket(idx.get('ticketId'));
    if (t.deleted) return null;
    return this.present(t, await this.viewContext());
  }

  // ───────────────────────────── writes ─────────────────────────────

  async createTicket(actorId: string, raw: CreateTicketInput & { approval_ref?: string }, opts: { allowHuman?: boolean } = {}) {
    const actor = await this.requireActor(actorId, opts);
    const input = parse(zCreateTicket, raw);
    const board = await this.resolveBoard(input.board);
    const perm = await this.guard({ actor, action: 'create', board, approvalRef: raw.approval_ref }, null);
    const areas = await listAreas(this.db, board.id);
    const area = input.area ? resolveArea(areas, input.area, board) : null;
    const requester = input.requester ? await this.toRequester(input.requester) : null;
    const nowIso = this.now().toISOString();
    const sources = (input.sources ?? []).map(toSource);

    const ticket = await this.db.runTransaction(async (tx) => {
      const boardRef = col.boards(this.db).doc(board.id);
      const fresh = (await tx.get(boardRef)).data() as Board;
      const idxRefs = sources.map((s) => col.sourceIndex(this.db).doc(encodeKey(sourceKey(s.kind, s.externalId))));
      const idxSnaps = idxRefs.length ? await tx.getAll(...idxRefs) : [];
      const taken = idxSnaps.find((s) => s.exists);
      if (taken) throw conflict(`source ${decodeURIComponent(taken.id)} is already on ticket ${taken.get('ticketId')}. Use find_by_source and comment there instead.`);

      const n = (fresh.counter ?? 0) + 1;
      const t: Ticket = {
        id: `${fresh.prefix}-${n}`,
        boardId: board.id,
        areaId: area?.id ?? null,
        title: input.title,
        descriptionMd: input.description,
        type: input.type,
        status: input.status,
        priority: input.priority,
        doAt: input.do_at ? parseWhen(input.do_at, 'do_at') : null,
        durationMin: input.duration_min ?? null,
        deadline: input.deadline ? parseWhen(input.deadline, 'deadline') : null,
        nextStep: input.next_step || null,
        requester,
        labels: dedupe(input.labels ?? []),
        checklist: (input.checklist ?? []).map((text) => ({ id: shortId(), text, done: false, doneBy: null, doneAt: null })),
        sources,
        sourceKeys: sources.map((s) => sourceKey(s.kind, s.externalId)),
        createdBy: actor.id,
        createdAt: nowIso,
        updatedAt: nowIso,
        closedAt: isClosedStatus(input.status) ? nowIso : null,
        closedBy: isClosedStatus(input.status) ? actor.id : null,
        statusSince: nowIso,
        deleted: false,
        legacyTodoistId: input.legacy_todoist_id ?? null,
        calEventId: null,
        normTitle: normalizeText(input.title),
        seq: 1,
        lastActorId: actor.id,
      };
      checkInvariants(t);
      tx.update(boardRef, { counter: n });
      tx.create(col.tickets(this.db).doc(t.id), t);
      idxRefs.forEach((r) => tx.create(r, { ticketId: t.id }));
      this.writeEvent(tx, t.id, 1, actor.id, nowIso, 'created', null, { board: t.boardId, status: t.status }, perm.usedApprovalRef);
      return t;
    });
    return this.present(ticket, await this.viewContext());
  }

  /**
   * Idempotent create (M16). match_by "source_ref": the first source in `sources`
   * decides; a ticket that already has it is returned as-is. match_by "title":
   * an open ticket on the same board with the same normalized title is returned.
   */
  async findOrCreateTicket(actorId: string, matchBy: 'source_ref' | 'title', raw: CreateTicketInput & { approval_ref?: string }) {
    const actor = await this.requireActor(actorId);
    if (matchBy === 'source_ref') {
      const first = raw.sources?.[0]?.ref;
      if (!first) throw invalid('match_by "source_ref" needs at least one entry in sources');
      const existing = await this.findBySource(first);
      if (existing) return { created: false, ticket: existing };
      try {
        return { created: true, ticket: await this.createTicket(actor.id, raw) };
      } catch (e) {
        // Lost a race with a concurrent create of the same source: return the winner.
        if (e instanceof RuleError && e.code === 'conflict') {
          const won = await this.findBySource(first);
          if (won) return { created: false, ticket: won };
        }
        throw e;
      }
    }
    const board = await this.resolveBoard(raw.board);
    const norm = normalizeText(String(raw.title ?? ''));
    const open = await loadTickets(this.db, { openOnly: true });
    const hit = open.find((t) => t.boardId === board.id && t.normTitle === norm);
    if (hit) return { created: false, ticket: this.present(hit, await this.viewContext()) };
    return { created: true, ticket: await this.createTicket(actor.id, raw) };
  }

  async updateTicket(actorId: string, id: string, raw: UpdateTicketInput, approvalRef?: string, opts: { allowHuman?: boolean } = {}) {
    const input = parse(zUpdateTicket, raw);
    if (Object.keys(input).length === 0) throw invalid('nothing to update: pass at least one field');
    const requester = input.requester ? await this.toRequester(input.requester) : input.requester;
    return this.mutate(actorId, id, 'edit', approvalRef, opts, async (t) => {
      const patch: Partial<Ticket> = {};
      if (input.title !== undefined) Object.assign(patch, { title: input.title, normTitle: normalizeText(input.title) });
      if (input.description !== undefined) patch.descriptionMd = input.description;
      if (input.type !== undefined) patch.type = input.type;
      if (input.priority !== undefined) patch.priority = input.priority;
      if (input.area !== undefined) {
        patch.areaId = input.area === null ? null : resolveArea(await listAreas(this.db, t.boardId), input.area, { id: t.boardId } as Board).id;
      }
      if (input.do_at !== undefined) patch.doAt = input.do_at === null ? null : parseWhen(input.do_at, 'do_at');
      if (input.duration_min !== undefined) patch.durationMin = input.duration_min;
      if (input.deadline !== undefined) patch.deadline = input.deadline === null ? null : parseWhen(input.deadline, 'deadline');
      if (input.next_step !== undefined) patch.nextStep = input.next_step || null;
      if (requester !== undefined) patch.requester = requester;
      if (input.labels !== undefined) patch.labels = dedupe(input.labels);
      return { patch };
    });
  }

  async setStatus(actorId: string, id: string, status: TicketStatus, note?: string, approvalRef?: string, opts: { allowHuman?: boolean; nextStep?: string | null } = {}) {
    const s = parse(zStatus, status);
    const step = opts.nextStep === undefined ? undefined : opts.nextStep?.trim().slice(0, 200) || null;
    return this.mutate(actorId, id, 'edit', approvalRef, opts, () => ({ patch: { status: s, ...(step !== undefined ? { nextStep: step } : {}) }, comment: note }));
  }

  async closeTicket(actorId: string, id: string, note?: string, approvalRef?: string, opts: { allowHuman?: boolean } = {}) {
    return this.setStatus(actorId, id, 'done', note, approvalRef, opts);
  }

  async reopenTicket(actorId: string, id: string, note?: string, approvalRef?: string, opts: { allowHuman?: boolean } = {}) {
    return this.mutate(actorId, id, 'edit', approvalRef, opts, (t) => {
      if (!isClosedStatus(t.status)) throw invalid(`${t.id} is not closed (status ${t.status})`);
      return { patch: { status: 'assigned' }, comment: note };
    });
  }

  /** Handoff (M6): same id, history, comments and sources; new board (and area). */
  async moveTicket(
    actorId: string,
    id: string,
    to: { owner: string; area?: string; status?: TicketStatus },
    note: string,
    approvalRef?: string,
    opts: { allowHuman?: boolean } = {},
  ) {
    if (!note?.trim()) throw invalid('note is required: say why you are handing this over');
    const toBoard = await this.resolveBoard(to.owner);
    const toAreas = await listAreas(this.db, toBoard.id);
    const toArea = to.area ? resolveArea(toAreas, to.area, toBoard) : null;
    const status = to.status ? parse(zStatus, to.status) : undefined;
    return this.mutate(actorId, id, 'move', approvalRef, opts, (t) => {
      if (t.boardId === toBoard.id && (toArea?.id ?? null) === t.areaId) throw invalid(`${t.id} is already there`);
      const patch: Partial<Ticket> = { boardId: toBoard.id, areaId: toArea?.id ?? null };
      if (status) patch.status = status;
      else if (t.status === 'new' && toBoard.id !== t.boardId) patch.status = 'assigned';
      return { patch, comment: `Handed to ${toBoard.name}${toArea ? ` / ${toArea.name}` : ''}: ${note.trim()}` };
    });
  }

  async addComment(actorId: string, id: string, body: string, opts: { allowHuman?: boolean } = {}) {
    if (!body?.trim()) throw invalid('comment body is empty');
    if (body.length > 20000) throw invalid('comment is too long (max 20000 characters)');
    return this.mutate(actorId, id, 'comment', undefined, opts, () => ({ patch: {}, comment: body }));
  }

  async checklistAdd(actorId: string, id: string, items: string[], approvalRef?: string, opts: { allowHuman?: boolean } = {}) {
    const texts = items.map((s) => s?.trim()).filter(Boolean) as string[];
    if (!texts.length) throw invalid('items is empty');
    return this.mutate(actorId, id, 'edit', approvalRef, opts, (t) => {
      if (t.checklist.length + texts.length > 100) throw invalid('a checklist holds at most 100 items');
      return { patch: { checklist: [...t.checklist, ...texts.map((text) => ({ id: shortId(), text, done: false, doneBy: null, doneAt: null }))] } };
    });
  }

  async checklistSet(actorId: string, id: string, itemId: string, done: boolean, approvalRef?: string, opts: { allowHuman?: boolean } = {}) {
    return this.mutate(actorId, id, 'edit', approvalRef, opts, (t, actor, nowIso) => {
      const item = findItem(t, itemId);
      const list = t.checklist.map((c): ChecklistItem => (c.id !== item.id ? c : { ...c, done, doneBy: done ? actor.id : null, doneAt: done ? nowIso : null }));
      return { patch: { checklist: list } };
    });
  }

  async checklistRemove(actorId: string, id: string, itemId: string, approvalRef?: string, opts: { allowHuman?: boolean } = {}) {
    return this.mutate(actorId, id, 'edit', approvalRef, opts, (t) => {
      const item = findItem(t, itemId);
      return { patch: { checklist: t.checklist.filter((c) => c.id !== item.id) } };
    });
  }

  async checklistReorder(actorId: string, id: string, order: string[], approvalRef?: string, opts: { allowHuman?: boolean } = {}) {
    return this.mutate(actorId, id, 'edit', approvalRef, opts, (t) => {
      const ids = t.checklist.map((c) => c.id);
      if (order.length !== ids.length || !ids.every((x) => order.includes(x))) {
        throw invalid(`order must list every checklist item id exactly once: ${ids.join(', ')}`);
      }
      return { patch: { checklist: order.map((x) => t.checklist.find((c) => c.id === x)!) } };
    });
  }

  async addSource(actorId: string, id: string, src: { ref: string; url?: string; note?: string }, approvalRef?: string, opts: { allowHuman?: boolean } = {}) {
    const s = toSource(parse(zSource, src));
    const key = sourceKey(s.kind, s.externalId);
    const idxRef = col.sourceIndex(this.db).doc(encodeKey(key));
    return this.mutate(actorId, id, 'edit', approvalRef, opts, async (t, _a, _n, tx) => {
      const idx = await tx.get(idxRef);
      if (idx.exists) {
        if (idx.get('ticketId') === t.id) throw invalid(`${key} is already on ${t.id}`);
        throw conflict(`source ${key} is already on ticket ${idx.get('ticketId')}`);
      }
      return {
        patch: { sources: [...t.sources, s], sourceKeys: [...t.sourceKeys, key] },
        extra: (w) => w.create(idxRef, { ticketId: t.id }),
      };
    });
  }

  async addReminder(actorId: string, id: string, r: { at?: string; offset_min?: number }, approvalRef?: string, opts: { allowHuman?: boolean } = {}) {
    if ((r.at === undefined) === (r.offset_min === undefined)) throw invalid('pass exactly one of at (a time) or offset_min (minutes before do_at)');
    const at = r.at !== undefined ? parseWhen(r.at, 'at') : null;
    if (at && at.kind !== 'datetime') throw invalid('reminder at needs a time, not just a date');
    let reminder: Reminder | undefined;
    const res = await this.mutate(actorId, id, 'edit', approvalRef, opts, (t, actor) => {
      if (r.offset_min !== undefined && t.doAt?.kind !== 'datetime') throw invalid(`${t.id} has no timed do_at, so offset_min has nothing to count from`);
      const ref = col.reminders(this.db, t.id).doc();
      const atUtc = at?.kind === 'datetime' ? at.utc : null;
      const dueAt = atUtc ?? offsetDue(t, r.offset_min ?? 0);
      reminder = { id: ref.id, ticketId: t.id, atUtc, offsetMin: r.offset_min ?? null, channel: 'push', sentAt: null, createdBy: actor.id, dueAt, pending: true };
      return { patch: {}, extra: (w) => w.create(ref, reminder!), events: [['reminder', null, { id: ref.id, at: r.at ?? null, offset_min: r.offset_min ?? null }]] };
    });
    return { ...res, reminder_id: reminder!.id };
  }

  async removeReminder(actorId: string, id: string, reminderId: string, approvalRef?: string, opts: { allowHuman?: boolean } = {}) {
    const ref = col.reminders(this.db, id).doc(reminderId);
    return this.mutate(actorId, id, 'edit', approvalRef, opts, async (_t, _a, _n, tx) => {
      if (!(await tx.get(ref)).exists) throw notFound(`no reminder ${reminderId} on ${id}`);
      return { patch: {}, extra: (w) => w.delete(ref), events: [['reminder', { id: reminderId }, null]] };
    });
  }

  /** Soft delete. the owner, or a bot with approval_ref. */
  async deleteTicket(actorId: string, id: string, approvalRef?: string, opts: { allowHuman?: boolean } = {}) {
    return this.mutate(actorId, id, 'delete', approvalRef, opts, (t) => {
      if (t.deleted) throw invalid(`${t.id} is already deleted`);
      return {
        patch: { deleted: true },
        // Free the source refs so a fresh ticket can claim them.
        extra: (w) => t.sourceKeys.forEach((k) => w.delete(col.sourceIndex(this.db).doc(encodeKey(k)))),
      };
    });
  }

  // ───────────────────────────── export ─────────────────────────────

  /** Full dump (M21): every collection and subcollection, deleted tickets included. */
  async exportAll() {
    const dump = async (c: FirebaseFirestore.CollectionReference) => (await c.get()).docs.map((d) => d.data());
    const tickets = (await col.tickets(this.db).get()).docs.map((d) => d.data() as Ticket);
    const perTicket = await Promise.all(
      tickets.map(async (t) => ({
        ...t,
        comments: await dump(col.comments(this.db, t.id)),
        events: await dump(col.events(this.db, t.id)),
        reminders: await dump(col.reminders(this.db, t.id)),
      })),
    );
    return {
      exported_at: this.now().toISOString(),
      actors: await dump(col.actors(this.db)),
      boards: await dump(col.boards(this.db)),
      areas: await dump(col.areas(this.db)),
      avatars: await dump(col.avatars(this.db)),
      tickets: perTicket,
    };
  }

  // ───────────────────────────── internals ─────────────────────────────

  private async loadTicket(id: string): Promise<Ticket> {
    const key = id?.trim().toUpperCase();
    if (!key) throw invalid('ticket id is required');
    const s = await col.tickets(this.db).doc(key).get();
    if (!s.exists || (s.data() as Ticket).deleted) throw notFound(`no ticket ${id}`);
    return s.data() as Ticket;
  }

  private async toRequester(r: { actor: string } | { external: string }): Promise<Requester> {
    if ('external' in r) return { kind: 'external', text: r.external.trim() };
    const a = await getActor(this.db, r.actor.trim().toLowerCase());
    if (!a) throw invalid(`requester actor "${r.actor}" is unknown; use {"external": "..."} for people outside the fleet`);
    return { kind: 'actor', actorId: a.id };
  }

  /**
   * authorize(), plus a durable record of every refusal (acceptance test 2).
   * The log is written outside any transaction, so it survives the rollback.
   */
  private async guard(check: Parameters<typeof authorize>[0], ticketId: string | null) {
    try {
      return authorize(check);
    } catch (e) {
      if (e instanceof RuleError && e.code === 'forbidden') {
        await col.denied(this.db).add({
          at: this.now().toISOString(),
          actorId: check.actor.id,
          action: check.action,
          boardId: check.board?.id ?? null,
          ticketId,
          message: e.message,
        });
      }
      throw e;
    }
  }

  async listDenied(limit = 50) {
    const s = await col.denied(this.db).orderBy('at', 'desc').limit(limit).get();
    return s.docs.map((d) => d.data());
  }

  private writeEvent(tx: Tx, ticketId: string, seq: number, actorId: string, at: string, field: string, old: unknown, nw: unknown, approvalRef: string | null) {
    const ref = col.events(this.db, ticketId).doc();
    const e: TicketEvent = { id: ref.id, ticketId, actorId, at, field, old: old ?? null, new: nw ?? null, approvalRef, seq };
    tx.create(ref, e);
  }

  /**
   * Load → authorize → apply → enforce invariants → write ticket, events, comment, extras.
   * One transaction, so the ticket and its history never disagree.
   */
  private async mutate(
    actorId: string,
    id: string,
    action: Action,
    approvalRef: string | undefined,
    opts: { allowHuman?: boolean },
    apply: (
      t: Ticket,
      actor: Actor,
      nowIso: string,
      tx: Tx,
    ) =>
      | MutationPlan
      | Promise<MutationPlan>,
  ) {
    const actor = await this.requireActor(actorId, opts);
    const key = id?.trim().toUpperCase();
    if (!key) throw invalid('ticket id is required');
    const boards = new Map((await listBoards(this.db)).map((b) => [b.id, b]));
    const nowIso = this.now().toISOString();
    const updated = await this.db.runTransaction(async (tx) => {
      const ref = col.tickets(this.db).doc(key);
      const snap = await tx.get(ref);
      if (!snap.exists || (snap.data() as Ticket).deleted) throw notFound(`no ticket ${id}`);
      const t = snap.data() as Ticket;
      // Authorize first, so a refused caller learns nothing from validation errors.
      const perm = await this.guard({ actor, action, board: boards.get(t.boardId), approvalRef }, t.id);
      const plan = await apply(t, actor, nowIso, tx);
      // A status change makes the old next step stale when the ticket closes or it stops being the owner's move.
      if (plan.patch.status && plan.patch.status !== t.status && !('nextStep' in plan.patch) && t.nextStep && (isClosedStatus(plan.patch.status) || t.status === 'wait-ido')) {
        plan.patch = { ...plan.patch, nextStep: null };
      }

      const next: Ticket = { ...t, ...plan.patch, lastActorId: actor.id };
      if (plan.patch.status && plan.patch.status !== t.status) {
        next.statusSince = nowIso;
        if (isClosedStatus(next.status)) {
          next.closedAt = nowIso;
          next.closedBy = actor.id;
        } else {
          next.closedAt = null;
          next.closedBy = null;
        }
      }
      checkInvariants(next);

      const changed = TRACKED.filter((k) => k in plan.patch && !same(t[k], next[k]));
      const hasComment = !!plan.comment?.trim();
      if (!changed.length && !hasComment && !plan.extra) {
        if (plan.patch.status) throw invalid(`${t.id} is already ${t.status}`);
        throw invalid('nothing changed');
      }
      next.updatedAt = nowIso;
      if (hasComment) next.lastCommentAt = nowIso;

      const rows: [string, unknown, unknown][] = [
        ...changed.map((k): [string, unknown, unknown] => [k, t[k], next[k]]),
        ...(plan.events ?? []),
      ];
      let seq = t.seq ?? 0;
      const evSeqs = rows.map(() => ++seq);
      const commentSeq = hasComment ? ++seq : 0;
      next.seq = seq;

      // do_at moved: offset reminders follow it. Read before any write.
      let offsetReminders: FirebaseFirestore.QueryDocumentSnapshot[] = [];
      if (changed.includes('doAt')) {
        const rs = await tx.get(col.reminders(this.db, t.id).where('pending', '==', true));
        offsetReminders = rs.docs.filter((d) => (d.data() as Reminder).offsetMin !== null);
      }

      tx.set(ref, next);
      for (const d of offsetReminders) tx.update(d.ref, { dueAt: offsetDue(next, (d.data() as Reminder).offsetMin ?? 0) });
      rows.forEach(([field, old, nw], i) => this.writeEvent(tx, t.id, evSeqs[i]!, actor.id, nowIso, field, old, nw, perm.usedApprovalRef));
      if (hasComment) {
        const cref = col.comments(this.db, t.id).doc();
        const c: Comment = { id: cref.id, ticketId: t.id, authorActorId: actor.id, bodyMd: plan.comment!.trim(), createdAt: nowIso, editedAt: null, seq: commentSeq };
        tx.create(cref, c);
      }
      plan.extra?.(tx);
      return next;
    });
    return this.present(updated, await this.viewContext());
  }

  private async viewContext() {
    const [boards, areas] = await Promise.all([listBoards(this.db), listAreas(this.db)]);
    return { boards: new Map(boards.map((b) => [b.id, b])), areas: new Map(areas.map((a) => [a.id, a])), paths: areaPaths(areas) };
  }

  /** The shape bots and the UI see. Dates render in Asia/Jerusalem. */
  present(t: Ticket, ctx: Awaited<ReturnType<TicketService['viewContext']>>) {
    const board = ctx.boards.get(t.boardId);
    return {
      id: t.id,
      url: ticketUrl(t.id, this.publicUrl),
      board: t.boardId,
      owner: board?.ownerActorId ?? null,
      area: t.areaId ? { id: t.areaId, path: ctx.paths.get(t.areaId) ?? null } : null,
      title: t.title,
      description: t.descriptionMd,
      type: t.type,
      status: t.status,
      priority: `p${t.priority}`,
      do_at: renderWhen(t.doAt),
      duration_min: t.durationMin,
      deadline: renderWhen(t.deadline),
      next_step: t.nextStep ?? null,
      requester: t.requester,
      labels: t.labels,
      checklist: t.checklist.map((c) => ({ id: c.id, text: c.text, done: c.done, done_by: c.doneBy, done_at: c.doneAt })),
      sources: t.sources.map((s) => ({ ref: sourceKey(s.kind, s.externalId), url: s.url, note: s.note })),
      created_by: t.createdBy,
      created_at: t.createdAt,
      updated_at: t.updatedAt,
      status_since: t.statusSince,
      closed_at: t.closedAt,
      closed_by: t.closedBy,
      legacy_todoist_id: t.legacyTodoistId,
    };
  }
}

interface MutationPlan {
  patch: Partial<Ticket>;
  comment?: string;
  extra?: (tx: Tx) => void;
  events?: [string, unknown, unknown][];
}

// ───────────────────────────── helpers ─────────────────────────────

/** Due time of a reminder N minutes before a timed do_at; null when do_at is untimed or empty. */
function offsetDue(t: Pick<Ticket, 'doAt'>, offsetMin: number): string | null {
  if (t.doAt?.kind !== 'datetime') return null;
  return new Date(Date.parse(t.doAt.utc) - offsetMin * 60000).toISOString();
}

function checkInvariants(t: Ticket) {
  if (t.status === 'wait-ido' && !t.descriptionMd.trim() && !t.nextStep?.trim()) {
    throw invalid(`status wait-ido needs a next_step (or a description) saying exactly what ${OWNER_NAME} must decide or do`);
  }
  if (t.durationMin !== null && t.doAt?.kind !== 'datetime') {
    throw invalid('duration_min needs a timed do_at ("YYYY-MM-DDTHH:mm")');
  }
}

function toSource(s: z.output<typeof zSource>): SourceRef {
  const { kind, externalId } = splitRef(s.ref);
  return { kind, externalId, url: s.url ?? null, note: s.note ?? null };
}

function findItem(t: Ticket, itemId: string): ChecklistItem {
  const item = t.checklist.find((c) => c.id === itemId) ?? t.checklist.find((c) => normalizeText(c.text) === normalizeText(itemId));
  if (!item) throw notFound(`no checklist item "${itemId}" on ${t.id}. Items: ${t.checklist.map((c) => `${c.id} (${c.text})`).join(', ') || 'none'}`);
  return item;
}

const dedupe = (xs: string[]) => [...new Set(xs)];

export function areaPaths(areas: Area[]): Map<string, string> {
  const byId = new Map(areas.map((a) => [a.id, a]));
  const out = new Map<string, string>();
  const path = (a: Area, guard = 0): string => {
    if (out.has(a.id)) return out.get(a.id)!;
    const parent = a.parentAreaId ? byId.get(a.parentAreaId) : undefined;
    const p = parent && guard < 10 ? `${path(parent, guard + 1)}/${a.name}` : a.name;
    out.set(a.id, p);
    return p;
  };
  areas.forEach((a) => path(a));
  return out;
}

function depth(areas: Area[], id: string): number {
  const byId = new Map(areas.map((a) => [a.id, a]));
  let d = 1;
  for (let a = byId.get(id); a?.parentAreaId && d < 10; a = byId.get(a.parentAreaId)) d++;
  return d;
}

function descendants(areas: Area[], id: string): string[] {
  const kids = areas.filter((a) => a.parentAreaId === id).map((a) => a.id);
  return kids.flatMap((k) => [k, ...descendants(areas, k)]);
}

/** Area by id, or by "/"-separated name path within the board (case- and Hebrew-normalized). */
function resolveArea(areas: Area[], ref: string, board?: Pick<Board, 'id'>): Area {
  const inBoard = board ? areas.filter((a) => a.boardId === board.id) : areas;
  const byId = inBoard.find((a) => a.id === ref.trim());
  if (byId) {
    if (byId.archived) throw invalid(`area ${byId.name} is archived`);
    return byId;
  }
  const paths = areaPaths(areas);
  const want = normalizeText(ref).replace(/ /g, '');
  const hits = inBoard.filter((a) => {
    const p = normalizeText(paths.get(a.id) ?? '').replace(/ /g, '');
    return !a.archived && (p === want || p.endsWith('/' + want) || normalizeText(a.name).replace(/ /g, '') === want);
  });
  // normalizeText turns "/" into spaces, so compare segment by segment too.
  const segHits = hits.length
    ? hits
    : inBoard.filter((a) => {
        const segs = (paths.get(a.id) ?? '').split('/').map((s) => normalizeText(s));
        const q = ref.split('/').map((s) => normalizeText(s)).filter(Boolean);
        return !a.archived && q.length > 0 && segs.slice(-q.length).join('/') === q.join('/');
      });
  if (segHits.length === 1) return segHits[0]!;
  const options = inBoard.filter((a) => !a.archived).map((a) => paths.get(a.id)).sort().join(', ');
  if (segHits.length > 1) throw invalid(`area "${ref}" is ambiguous; use the full path or id. Areas: ${options}`);
  throw notFound(`no area "${ref}"${board ? ` on board ${board.id}` : ''}. Areas: ${options || 'none'}`);
}

/** The address that opens a ticket in the board app. Bots show ticket ids as this link. */
/** Where the web app lives: PUBLIC_URL, else the Firebase project's own address. */
export const APP_URL = process.env.PUBLIC_URL || (process.env.GCLOUD_PROJECT ? `https://${process.env.GCLOUD_PROJECT}.firebaseapp.com` : '');
export function ticketUrl(id: string, base = '') {
  return `${(base || APP_URL).replace(/\/$/, '')}/#/t/${encodeURIComponent(id)}`;
}
