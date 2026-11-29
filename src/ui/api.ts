import { OWNER_ID, OWNER_NAME } from '../instance.js';
import { Router, type NextFunction, type Request, type Response } from 'express';
import { getAuth } from 'firebase-admin/auth';
import { RuleError } from '../domain/errors.js';
import type { TicketService } from '../service/tickets.js';
import type { PushService } from '../push/service.js';

/**
 * The web app's API. Every call needs a Firebase ID token for
 * one of the allowed Google accounts, and acts as the human actor "ido".
 */
export interface UiOptions {
  allowedEmails: string[];
  push?: PushService;
  /** Test hook: verify tokens some other way. */
  verifyToken?: (token: string) => Promise<{ email?: string; email_verified?: boolean }>;
}

const IDO = OWNER_ID;
const H = { allowHuman: true };

export function uiRouter(svc: TicketService, opts: UiOptions) {
  const allowed = new Set(opts.allowedEmails.map((e) => e.trim().toLowerCase()).filter(Boolean));
  if (!allowed.size) throw new Error('ALLOWED_EMAILS is empty: nobody could sign in');
  const verify = opts.verifyToken ?? ((t: string) => getAuth().verifyIdToken(t));

  const r = Router();

  r.use(async (req: Request, res: Response, next: NextFunction) => {
    const h = req.header('authorization') ?? '';
    const token = h.startsWith('Bearer ') ? h.slice(7) : '';
    if (!token) return void res.status(401).json({ error: 'sign in first' });
    try {
      const claims = await verify(token);
      const email = claims.email?.toLowerCase();
      if (!email || !claims.email_verified || !allowed.has(email)) {
        return void res.status(403).json({ error: 'this Google account is not allowed' });
      }
      next();
    } catch {
      res.status(401).json({ error: 'sign-in expired, sign in again' });
    }
  });

  // Wrap handlers: JSON out, RuleError → 4xx with the rule's message.
  const h =
    (fn: (req: Request) => Promise<unknown>) =>
    async (req: Request, res: Response) => {
      try {
        res.set('Cache-Control', 'no-store').json(await fn(req));
      } catch (e) {
        if (e instanceof RuleError) {
          const code = { invalid: 400, not_found: 404, forbidden: 403, conflict: 409, unauthenticated: 401 }[e.code];
          return void res.status(code).json({ error: e.message });
        }
        console.error('ui error', e);
        res.status(500).json({ error: 'something went wrong' });
      }
    };
  const id = (req: Request) => String(req.params.id);
  const b = (req: Request) => (req.body ?? {}) as Record<string, any>;

  r.get('/me', h(async () => ({ actor: IDO, name: OWNER_NAME })));
  r.get('/boards', h(() => svc.listBoards()));
  r.get('/areas', h((req) => svc.listAreas(String(req.query.board ?? ''))));
  r.get('/board', h((req) => svc.boardView(Number(req.query.closed_days ?? 2))));
  r.get('/tree', h(() => svc.tree()));
  r.get('/avatars', h(() => svc.avatarImages()));
  r.put('/boards/:id/avatar', h((req) => svc.setAvatar(IDO, { board: id(req) }, b(req).clear ? null : { emoji: b(req).emoji, image: b(req).image })));
  r.put('/areas/:id/avatar', h((req) => svc.setAvatar(IDO, { area: id(req) }, b(req).clear ? null : { emoji: b(req).emoji, image: b(req).image })));
  r.get('/calendar', h((req) => svc.calendar({ from: String(req.query.from ?? ''), to: String(req.query.to ?? ''), board: req.query.board ? String(req.query.board) : undefined, area: req.query.area ? String(req.query.area) : undefined })));
  r.post('/find', h((req) => svc.findTickets(b(req))));
  r.get('/tickets/:id', h((req) => svc.getTicket(id(req), { events: 50 })));
  r.post('/tickets', h((req) => svc.createTicket(IDO, b(req) as never, H)));
  r.patch('/tickets/:id', h((req) => svc.updateTicket(IDO, id(req), b(req), undefined, H)));
  r.post('/tickets/:id/status', h((req) => svc.setStatus(IDO, id(req), b(req).status, b(req).note, undefined, { ...H, nextStep: b(req).next_step })));
  r.post('/tickets/:id/close', h((req) => svc.closeTicket(IDO, id(req), b(req).note, undefined, H)));
  r.post('/tickets/:id/reopen', h((req) => svc.reopenTicket(IDO, id(req), b(req).note, undefined, H)));
  r.post('/tickets/:id/move', h((req) => svc.moveTicket(IDO, id(req), { owner: b(req).to_owner, area: b(req).to_area }, b(req).note, undefined, H)));
  r.post('/tickets/:id/comments', h((req) => svc.addComment(IDO, id(req), b(req).body, H)));
  r.post('/tickets/:id/checklist', h((req) => svc.checklistAdd(IDO, id(req), b(req).items ?? [], undefined, H)));
  r.post('/tickets/:id/checklist/:item', h((req) => svc.checklistSet(IDO, id(req), String(req.params.item), !!b(req).done, undefined, H)));
  r.post('/tickets/:id/reminders', h((req) => svc.addReminder(IDO, id(req), { at: b(req).at, offset_min: b(req).offset_min }, undefined, H)));
  r.delete('/tickets/:id/reminders/:rid', h((req) => svc.removeReminder(IDO, id(req), String(req.params.rid), undefined, H)));
  r.delete('/tickets/:id', h((req) => svc.deleteTicket(IDO, id(req), undefined, H)));

  // Push subscriptions for this phone.
  r.get('/push/key', h(async () => ({ publicKey: opts.push?.publicKey ?? null })));
  r.post('/push/subscribe', h(async (req) => {
    if (!opts.push) throw new RuleError('invalid', 'push is not configured on this server');
    return opts.push.subscribe(b(req).subscription, String(req.header('user-agent') ?? ''));
  }));
  r.post('/push/test', h(async () => {
    if (!opts.push) throw new RuleError('invalid', 'push is not configured on this server');
    return opts.push.sendToAll({ title: 'Ticket board', body: 'Notifications work ✓', url: '/' });
  }));

  return r;
}
