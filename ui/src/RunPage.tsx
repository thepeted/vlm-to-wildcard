import { useEffect } from 'react';
import { api, fileUrl, type ItemView, type RunDetail } from './api.ts';
import { ago, Counts, ErrorBox, Header, StatusBadge, useLoad } from './common.tsx';
import { ItemPage } from './ItemPage.tsx';
import { ItemStatus, RunConfig } from './parts.tsx';
import { href } from './route.ts';
import { useSession } from './session.tsx';

/** Re-read a running run's manifest this often; slower when it looks stale (it may still resume). */
const POLL_MS = 3000;
const STALE_POLL_MS = 15_000;

export function RunPage({ folder, run, item }: { folder: string; run: string; item: string | null }) {
  const { data, error, reload } = useLoad(() => api.run(folder, run), [folder, run]);

  // A run in progress: re-read the manifest while the tab is visible.
  const running = data?.status === 'running';
  const live = running && !data.stale;
  useEffect(() => {
    if (!running) return;
    const tick = () => {
      if (!document.hidden) reload();
    };
    const t = setInterval(tick, live ? POLL_MS : STALE_POLL_MS);
    document.addEventListener('visibilitychange', tick);
    return () => {
      clearInterval(t);
      document.removeEventListener('visibilitychange', tick);
    };
  }, [running, live, reload]);

  const index = data && item !== null ? data.items.findIndex((i) => i.filename === item) : -1;

  return (
    <>
      <Header
        crumbs={[
          { label: 'Image folders', href: href.folders() },
          { label: folder, href: href.runs(folder) },
          { label: <span className="mono">{run}</span>, href: item !== null ? href.run(folder, run) : undefined },
          ...(item !== null ? [{ label: item }] : []),
        ]}
      >
        {data && (
          <>
            <StatusBadge run={data} />
            <Counts counts={data.counts} />
            {live && <span className="muted small">updated {ago(data.updatedAt)}</span>}
          </>
        )}
        <button onClick={reload} title="Re-read the manifest">
          Refresh
        </button>
      </Header>
      {error && (
        <main className="page">
          <ErrorBox error={error} />
        </main>
      )}
      {data && item === null && <Overview run={data} />}
      {data && item !== null && index < 0 && (
        <main className="page">
          <ErrorBox error={`No item "${item}" in this run.`} />
        </main>
      )}
      {data && index >= 0 && <ItemPage run={data} index={index} />}
    </>
  );
}

function Overview({ run }: { run: RunDetail }) {
  return (
    <main className="page">
      {!run.sourceAvailable && (
        <div className="warnbox">
          Source folder not found: <span className="mono">{run.sourceDir}</span>. Source images are shown as placeholders.
        </div>
      )}
      <RunConfig run={run} open />
      <ul className="grid">
        {run.items.map((it) => (
          <li key={it.key}>
            <GridCard run={run} item={it} />
          </li>
        ))}
      </ul>
    </main>
  );
}

function GridCard({ run, item }: { run: RunDetail; item: ItemView }) {
  const { approved } = useSession();
  const isApproved = approved.has(item.key);
  const img = fileUrl(run, item, 'image', 'thumb');
  const src = fileUrl(run, item, 'source', 'thumb');
  return (
    <a className={`gcard s-${item.status}${isApproved ? ' approved' : ''}`} href={href.item(run.folder, run.run, item.filename)} title={item.fragment ?? item.error ?? item.filename}>
      <div className="gthumbs">
        <div className="gsrc">{src ? <img src={src} alt="" loading="lazy" /> : <div className="ph small">no source</div>}</div>
        <div className="gimg">
          {img ? (
            <img src={img} alt="" loading="lazy" />
          ) : (
            <div className={`ph ${item.status === 'error' ? 'err' : ''}`}>{item.status === 'error' ? `${item.errorStage ?? ''} error` : item.status}</div>
          )}
        </div>
      </div>
      <div className="gname">
        <ItemStatus item={item} />
        <span className="fname">{item.filename}</span>
        {isApproved && <span className="badge ok tiny">approved</span>}
      </div>
    </a>
  );
}
