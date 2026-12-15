import { useEffect, useRef, useState } from 'react';
import { fileUrl, type ItemView, type RunDetail } from './api.ts';
import { fmtMs } from './common.tsx';
import { href, replaceHash } from './route.ts';
import { APPROVE_BUTTON_ID, ApproveButton, ItemStatus, RunConfig } from './parts.tsx';
import { useSession } from './session.tsx';

/**
 * One item of a run: source and generated image side by side, the fragment, details. Items are
 * identified by `item.key` (run id + source filename), which is also the approval key.
 */
export function ItemPage({ run, index }: { run: RunDetail; index: number }) {
  const item = run.items[index]!;
  const n = run.items.length;
  const go = (i: number) => {
    const target = run.items[(i + n) % n]!;
    replaceHash(href.item(run.folder, run.run, target.filename));
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.repeat || e.metaKey || e.ctrlKey || e.altKey) return;
      const t = e.target as HTMLElement | null;
      if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return;
      if (e.key === 'ArrowRight') go(index + 1);
      else if (e.key === 'ArrowLeft') go(index - 1);
      else if (e.key === 'Escape') location.hash = href.run(run.folder, run.run);
      else if (e.key === 'a') document.getElementById(APPROVE_BUTTON_ID)?.click(); // same rules and feedback as the button
      else return;
      e.preventDefault();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  // Warm the cache for the neighbours so ←/→ feels instant.
  useEffect(() => {
    for (const d of [1, -1]) {
      const it = run.items[(index + d + n) % n]!;
      for (const kind of ['source', 'image'] as const) {
        const u = fileUrl(run, it, kind, 'view');
        if (u) new Image().src = u;
      }
    }
  }, [run, index, n]);

  return (
    <main className="item">
      <div className="itembar">
        <button onClick={() => go(index - 1)} title="Previous (←)">
          ←
        </button>
        <span className="pos">
          {index + 1} / {n}
        </span>
        <button onClick={() => go(index + 1)} title="Next (→)">
          →
        </button>
        <ItemStatus item={item} />
        <span className="fname strong">{item.filename}</span>
        {item.width && item.height && (
          <span className="muted small">
            {item.width}×{item.height} · {item.bucket}
          </span>
        )}
        <span className="spacer" />
        <span className="muted small">
          <kbd>←</kbd> <kbd>→</kbd> navigate · <kbd>a</kbd> approve/revert · <kbd>Esc</kbd> overview
        </span>
      </div>

      <div className="itemgrid">
        <figure className="pane">
          <figcaption>Source</figcaption>
          <Picture
            key={`source:${item.key}:${item.sourceVersion}`}
            url={fileUrl(run, item, 'source', 'view')}
            full={fileUrl(run, item, 'source', 'full')}
            missing={run.sourceAvailable ? `Source image not found: ${item.filename}` : `Source folder not found: ${run.sourceDir}`}
          />
        </figure>
        <figure className="pane">
          <figcaption>Generated</figcaption>
          {item.status === 'error' ? (
            <div className="ph err big">
              <div className="strong">{item.errorStage ? `${item.errorStage} failed` : 'error'}</div>
              <div className="errtext">{item.error}</div>
            </div>
          ) : (
            <Picture
              key={`image:${item.key}:${item.imageVersion}`}
              url={fileUrl(run, item, 'image', 'view')}
              full={fileUrl(run, item, 'image', 'full')}
              missing={item.status === 'pending' ? 'Not processed yet' : 'Generated image missing from the run folder'}
            />
          )}
        </figure>

        <section className="text">
          {item.status === 'error' && (
            <div className="errorbox">
              <div className="strong">Error{item.errorStage ? ` (${item.errorStage})` : ''}</div>
              {item.error}
            </div>
          )}
          <h3>Fragment</h3>
          {item.fragment ? <p className="fragment">{item.fragment}</p> : <p className="muted">No fragment{item.status === 'pending' ? ' yet' : ''}.</p>}
          <div className="actions">
            <ApproveButton run={run} item={item} />
          </div>
          <Details item={item} />
          <RunConfig run={run} />
        </section>
      </div>

      <Filmstrip run={run} index={index} />
    </main>
  );
}

/** Keyed per item and file version by the caller, so the previous item's image never lingers while the next loads. */
function Picture({ url, full, missing }: { url: string | null; full: string | null; missing: string }) {
  const [failed, setFailed] = useState(false);
  if (!url || failed) return <div className="ph big">{missing}</div>;
  return (
    <a href={full ?? url} target="_blank" rel="noreferrer" title="Open full size">
      <img src={url} alt="" onError={() => setFailed(true)} />
    </a>
  );
}

function Details({ item }: { item: ItemView }) {
  return (
    <details className="details">
      <summary>Details</summary>
      <dl className="kv">
        <dt>Status</dt>
        <dd>
          {item.status}
          {item.finishReason && <span className="muted"> · finish reason {item.finishReason}</span>}
        </dd>
        <dt>Model</dt>
        <dd className="mono">{item.model ?? '–'}</dd>
        <dt>Timings</dt>
        <dd>
          describe {fmtMs(item.describeMs)} · render {fmtMs(item.renderMs)}
        </dd>
        {item.promptId && (
          <>
            <dt>ComfyUI prompt</dt>
            <dd className="mono small">{item.promptId}</dd>
          </>
        )}
        <dt>Final prompt</dt>
        <dd>{item.prompt ? <pre className="block">{item.prompt}</pre> : '–'}</dd>
        <dt>Raw VLM output</dt>
        <dd>{item.raw !== null ? <pre className="block">{item.raw}</pre> : '–'}</dd>
        <dt>Key</dt>
        <dd className="mono small">{item.key}</dd>
      </dl>
    </details>
  );
}

function Filmstrip({ run, index }: { run: RunDetail; index: number }) {
  const session = useSession();
  const ref = useRef<HTMLLIElement>(null);
  useEffect(() => {
    ref.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [index]);
  return (
    <ul className="strip">
      {run.items.map((it, i) => {
        const u = fileUrl(run, it, 'image', 'thumb') ?? fileUrl(run, it, 'source', 'thumb');
        return (
          <li key={it.key} ref={i === index ? ref : undefined} className={i === index ? 'cur' : ''}>
            <a href={href.item(run.folder, run.run, it.filename)} onClick={(e) => (e.preventDefault(), replaceHash(href.item(run.folder, run.run, it.filename)))} title={it.filename}>
              {u ? <img src={u} alt="" loading="lazy" /> : <div className="ph small" />}
              <span className={`dot s-${it.status}`} />
              {session.approved.has(it.key) && <span className="approved-mark" title="Approved">✓</span>}
            </a>
          </li>
        );
      })}
    </ul>
  );
}
