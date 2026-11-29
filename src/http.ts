import { timingSafeEqual, createHash } from 'node:crypto';
import express, { type Request, type Response, type NextFunction } from 'express';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { TicketService } from './service/tickets.js';
import { buildMcpServer } from './mcp/server.js';
import { uiRouter, type UiOptions } from './ui/api.js';

export interface HttpOptions {
  /** The single fleet key. Required. */
  fleetKey: string;
  log?: (line: Record<string, unknown>) => void;
  /** The web app's API. Omit to serve only the bots' connector. */
  ui?: UiOptions;
  /** Local dev only: serve the built web app from this folder. In production Firebase Hosting does it. */
  staticDir?: string;
}

const digest = (s: string) => createHash('sha256').update(s).digest();

/** Constant-time bearer check. */
function bearer(fleetKey: string) {
  const want = digest(fleetKey);
  return (req: Request, res: Response, next: NextFunction) => {
    const h = req.header('authorization') ?? '';
    const got = h.startsWith('Bearer ') ? h.slice(7).trim() : '';
    if (!got || !timingSafeEqual(digest(got), want)) {
      res.status(401).set('WWW-Authenticate', 'Bearer').json({ error: 'unauthorized' });
      return;
    }
    next();
  };
}

export function buildApp(svc: TicketService, opts: HttpOptions) {
  if (!opts.fleetKey || opts.fleetKey.length < 24) throw new Error('FLEET_API_KEY must be set (at least 24 characters)');
  const log = opts.log ?? ((l) => console.log(JSON.stringify(l)));
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '1mb' }));

  app.get(['/healthz', '/api/healthz'], (_req, res) => {
    res.json({ ok: true });
  });

  if (opts.ui) {
    const ui = uiRouter(svc, opts.ui);
    // Direct function URL sees "/ui/…"; through Hosting's rewrite it sees "/api/ui/…".
    app.use(['/ui', '/api/ui'], ui);
  }
  if (opts.staticDir) app.use(express.static(opts.staticDir));

  // Stateless streamable HTTP: a fresh server and transport per request.
  app.post(['/mcp', '/api/mcp'], bearer(opts.fleetKey), async (req, res) => {
    const server = buildMcpServer(svc, log);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on('close', () => {
      void transport.close();
      void server.close();
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (e) {
      log({ error: 'mcp request failed', message: (e as Error).message });
      if (!res.headersSent) res.status(500).json({ jsonrpc: '2.0', error: { code: -32603, message: 'internal error' }, id: null });
    }
  });
  const noSessions = (_req: Request, res: Response) => {
    res.status(405).json({ jsonrpc: '2.0', error: { code: -32000, message: 'method not allowed (stateless server)' }, id: null });
  };
  app.get(['/mcp', '/api/mcp'], noSessions);
  app.delete(['/mcp', '/api/mcp'], noSessions);

  return app;
}
