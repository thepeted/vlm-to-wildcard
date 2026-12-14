import express, { type NextFunction, type Request, type Response } from 'express';
import { HttpError, RunsStore } from './runs.ts';
import { isVariant, PreviewCache } from './previews.ts';

export interface AppOptions {
  runsDir: string;
  /** For tests: fixed clock for the "stale" flag. */
  now?: () => number;
}

const str = (v: unknown) => (typeof v === 'string' ? v : '');

/**
 * JSON API for the review UI. Run ids are path params (`/api/runs/:folder/:run`) so later
 * milestones can address several runs at once; items are addressed by source filename.
 */
export function createApp(opts: AppOptions) {
  const store = new RunsStore(opts.runsDir, opts.now);
  const previews = new PreviewCache();
  const app = express();
  app.disable('x-powered-by');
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
  // the run detail) the response is immutable: a rewritten file gets a new version and so a new URL.
  app.get(
    '/api/runs/:folder/:run/:kind/:filename',
    h(async (req, res) => {
      const kind = str(req.params.kind);
      if (kind !== 'source' && kind !== 'image') throw new HttpError(404, 'not found');
      const size = req.query.size ?? 'view';
      if (!isVariant(size)) throw new HttpError(400, 'size must be thumb, view or full');
      const path = await store.filePath(str(req.params.folder), str(req.params.run), str(req.params.filename), kind);
      res.setHeader('Cache-Control', req.query.v ? 'private, max-age=31536000, immutable' : 'no-cache');
      if (size === 'full') {
        res.sendFile(path, { dotfiles: 'allow' });
        return undefined;
      }
      const p = await previews.get(path, size);
      res.setHeader('ETag', p.etag);
      if (req.fresh) {
        res.status(304).end();
        return undefined;
      }
      res.type('jpeg').send(p.data);
      return undefined;
    }),
  );

  app.use('/api', (_req: Request, res: Response) => {
    res.status(404).json({ error: 'not found' });
  });
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    const status = err instanceof HttpError ? err.status : 500;
    if (status === 500) console.error(err);
    res.status(status).json({ error: (err as Error).message ?? String(err) });
  });
  return app;
}
