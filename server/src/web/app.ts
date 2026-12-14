import express, { type NextFunction, type Request, type Response } from 'express';
import { ImageDecodeError, isVariant, PreviewCache, previewEtag } from './previews.ts';
import { defaultLiveness, HttpError, type Liveness, RunsStore } from './runs.ts';

export interface AppOptions {
  runsDir: string;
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

  app.use('/api', (_req: Request, res: Response) => {
    res.status(404).json({ error: 'not found' });
  });
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    const e = err as { status?: unknown; statusCode?: unknown; code?: unknown; message?: string };
    const given = typeof e.status === 'number' ? e.status : typeof e.statusCode === 'number' ? e.statusCode : null;
    const status =
      err instanceof HttpError ? err.status
      : err instanceof ImageDecodeError ? 422
      : e.code === 'ENOENT' ? 404
      : given !== null && given >= 400 && given < 600 ? given
      : 500;
    if (status >= 500) console.error(err);
    if (res.headersSent) return void res.end();
    res.removeHeader('Cache-Control');
    res.removeHeader('ETag');
    res.status(status).json({ error: status < 500 || err instanceof HttpError ? (e.message ?? String(err)) : 'internal error (see server log)' });
  });
  return app;
}
