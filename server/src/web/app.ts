import express, { type NextFunction, type Request, type Response } from 'express';
import { ImageDecodeError, isVariant, PreviewCache, previewEtag } from './previews.ts';
import { fsRunLookup, SessionError, SessionStore } from '../sessions.ts';
import { defaultLiveness, HttpError, type Liveness, RunsStore } from './runs.ts';

export interface AppOptions {
  runsDir: string;
  /** Session files and wildcard outputs (SPEC §7, §8). */
  outputsDir: string;
  /** How output file paths are shown in the UI (default: as is). */
  showPath?: (p: string) => string;
  /** For tests: the clock used for session timestamps. */
  now?: () => Date;
  /** For tests: clock, hostname and pid check used for the "stale" flag. */
  liveness?: Partial<Liveness>;
}

const str = (v: unknown) => (typeof v === 'string' ? v : '');

const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost']);

/**
 * Only answer requests addressed to this server by a loopback name and its own port. A page on
 * another site can't use DNS rebinding to read the API, because its Host header names that site.
 */
function hostGuard(req: Request, res: Response, next: NextFunction): void {
  const m = /^(.+):(\d+)$/.exec(req.headers.host ?? '');
  if (m && LOCAL_HOSTS.has(m[1]!.toLowerCase()) && Number(m[2]) === req.socket.localPort) return next();
  res.status(403).json({ error: 'forbidden host' });
}

/**
 * Requests that change state must be JSON: a cross-site form post can't send that content type
 * without a CORS preflight, which this server never approves.
 */
function jsonOnlyWrites(req: Request, res: Response, next: NextFunction): void {
  if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return next();
  if (req.is('application/json')) return next();
  res.status(415).json({ error: 'requests that change state must be application/json' });
}

/**
 * JSON API for the review UI. Run ids are path params (`/api/runs/:folder/:run`) so later
 * milestones can address several runs at once; items are addressed by source filename.
 */
export function createApp(opts: AppOptions) {
  const store = new RunsStore(opts.runsDir, { ...defaultLiveness, ...opts.liveness });
  const previews = new PreviewCache();
  const sessions = new SessionStore(opts.outputsDir, fsRunLookup(opts.runsDir), opts.now, opts.showPath);
  const app = express();
  app.disable('x-powered-by');
  app.use(hostGuard);
  app.use('/api', jsonOnlyWrites);
  app.use(express.json({ limit: '256kb' }));

  const h =
    (fn: (req: Request, res: Response) => Promise<unknown> | unknown) =>
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const out = await fn(req, res);
        if (out !== undefined) res.json(out);
      } catch (e) {
        next(e);
      }
    };

  app.get('/api/folders', h(() => store.listFolders()));
  app.get('/api/folders/:folder/runs', h((req) => store.listRuns(str(req.params.folder))));
  app.get('/api/runs/:folder/:run', h((req) => store.getRun(str(req.params.folder), str(req.params.run))));

  // ?size=thumb|view (JPEG preview, default view) or full (original file). With ?v=<version> (from
  // the run detail) a successful response is immutable: a rewritten file gets a new version and URL.
  app.get(
    '/api/runs/:folder/:run/:kind/:filename',
    h(async (req, res) => {
      const kind = str(req.params.kind);
      if (kind !== 'source' && kind !== 'image') throw new HttpError(404, 'not found');
      const size = req.query.size ?? 'view';
      if (!isVariant(size)) throw new HttpError(400, 'size must be thumb, view or full');
      const path = await store.filePath(str(req.params.folder), str(req.params.run), str(req.params.filename), kind);
      const cacheControl = req.query.v ? 'private, max-age=31536000, immutable' : 'no-cache';
      if (size === 'full') {
        await new Promise<void>((resolve, reject) =>
          res.sendFile(path, { dotfiles: 'allow', cacheControl: false, headers: { 'Cache-Control': cacheControl } }, (err) => (err ? reject(err) : resolve())),
        );
        return undefined;
      }
      const etag = await previewEtag(path, size);
      res.setHeader('ETag', etag);
      if (req.fresh) {
        res.setHeader('Cache-Control', cacheControl);
        res.status(304).end();
        return undefined;
      }
      const data = await previews.get(path, size, etag);
      res.setHeader('Cache-Control', cacheControl);
      res.type('jpeg').send(data);
      return undefined;
    }),
  );

  // Review sessions (A3). Approve and revert are single operations applied to the session file on the
  // server, so two tabs never overwrite each other.
  const body = (req: Request) => (req.body && typeof req.body === 'object' ? (req.body as Record<string, unknown>) : {});
  app.get('/api/sessions', h(() => sessions.list()));
  app.post(
    '/api/sessions',
    h(async (req, res) => {
      const view = await sessions.create(str(body(req).name));
      res.status(201);
      return view;
    }),
  );
  app.get('/api/sessions/:name', h((req) => sessions.get(str(req.params.name))));
  app.post(
    '/api/sessions/:name/approve',
    h(async (req) => {
      const b = body(req);
      const name = str(req.params.name);
      await sessions.get(name); // 404 for an unknown session before looking at the run
      const item = await store.approvable(str(b.folder), str(b.run), str(b.filename));
      return sessions.approve(name, item);
    }),
  );
  app.post('/api/sessions/:name/revert', h((req) => sessions.revert(str(req.params.name), str(body(req).key))));
  app.post('/api/sessions/:name/commit', h((req) => sessions.commit(str(req.params.name))));

  app.use('/api', (_req: Request, res: Response) => {
    res.status(404).json({ error: 'not found' });
  });
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    const e = err as { status?: unknown; statusCode?: unknown; code?: unknown; message?: string };
    const given = typeof e.status === 'number' ? e.status : typeof e.statusCode === 'number' ? e.statusCode : null;
    const status =
      err instanceof HttpError || err instanceof SessionError ? err.status
      : err instanceof ImageDecodeError ? 422
      : e.code === 'ENOENT' ? 404
      : given !== null && given >= 400 && given < 600 ? given
      : 500;
    if (status >= 500) console.error(err);
    if (res.headersSent) return void res.end();
    res.removeHeader('Cache-Control');
    res.removeHeader('ETag');
    res.status(status).json({ error: status < 500 || err instanceof HttpError || err instanceof SessionError ? (e.message ?? String(err)) : 'internal error (see server log)' });
  });
  return app;
}
