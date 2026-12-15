import { useEffect, useState } from 'react';
import { api, type ApprovalView, type CommitResult, type OutputView, type SessionView } from './api.ts';
import { ErrorBox, fmtDate, Header, useLoad } from './common.tsx';
import { href } from './route.ts';
import { useSession } from './session.tsx';

const seg = encodeURIComponent;

/** A review session: its approvals, what a commit would write, and the Commit button (SPEC §6, §7). */
export function SessionPage({ name }: { name: string }) {
  const { data, error, reload } = useLoad(() => api.session(name), [name]);
  const active = useSession();
  const [view, setView] = useState<SessionView | null>(null);
  const [result, setResult] = useState<CommitResult | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // An action's result shows at once; the reload that follows replaces it.
  useEffect(() => setView(null), [data]);
  const s = view ?? data;

  const run = async (fn: () => Promise<SessionView | CommitResult>) => {
    setBusy(true);
    setActionError(null);
    try {
      const out = await fn();
      if ('written' in out) {
        setResult(out);
        setView(out.session);
      } else {
        setResult(null);
        setView(out);
      }
      reload();
      if (active.name === name) active.reload();
    } catch (e) {
      setActionError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <Header crumbs={[{ label: 'Image folders', href: href.folders() }, { label: <>Session {name}</> }]}>
        <button onClick={reload}>Refresh</button>
      </Header>
      <main className="page">
        {error && <ErrorBox error={error} />}
        {s && (
          <>
            <section className="session-head">
              <div>
                <div className="strong">
                  {s.approvals.length} approval{s.approvals.length === 1 ? '' : 's'}
                </div>
                <div className="muted small">
                  created {fmtDate(s.createdAt)} · {s.committedAt ? `last committed ${fmtDate(s.committedAt)}` : 'never committed'}
                </div>
              </div>
              <span className="spacer" />
              {active.name !== name && <button onClick={() => active.select(name)}>Make active session</button>}
              <span className={`badge ${s.upToDate ? 'ok' : 'warn'}`}>{s.upToDate ? 'files up to date' : s.committedAt ? 'changed since last commit' : 'not committed'}</span>
              <button className="primary" disabled={busy} onClick={() => run(() => api.commit(name))} title="Write the wildcard files from this session">
                Commit
              </button>
            </section>
            {actionError && <ErrorBox error={actionError} />}
            {result && <CommitNote result={result} />}
            {s.dropped > 0 && (
              <div className="warnbox">
                {s.dropped} approval{s.dropped === 1 ? ' belongs' : 's belong'} to a deleted run and will be dropped from the session at the next commit.
              </div>
            )}
            <section className="outputs">
              {s.outputs.map((o) => (
                <OutputCard key={o.bucket} o={o} />
              ))}
            </section>
            <h3>Approvals</h3>
            {s.approvals.length === 0 ? (
              <p className="muted">Nothing approved yet. Open a run, then approve items with the button or the <kbd>a</kbd> key.</p>
            ) : (
              <ul className="approvals">
                {s.approvals.map((a) => (
                  <ApprovalRow key={a.key} a={a} busy={busy} onRevert={() => run(() => api.revert(name, a.key))} />
                ))}
              </ul>
            )}
          </>
        )}
      </main>
    </>
  );
}

function CommitNote({ result }: { result: CommitResult }) {
  const parts = [
    ...result.written.map((p) => `wrote ${p}`),
    ...result.removed.map((p) => `removed ${p} (no approvals)`),
    ...(result.dropped ? [`dropped ${result.dropped} approval${result.dropped === 1 ? '' : 's'} from deleted runs`] : []),
  ];
  return <div className="okbox">Committed: {parts.length ? parts.join('; ') : 'nothing to write'}.</div>;
}

function OutputCard({ o }: { o: OutputView }) {
  return (
    <details className="output">
      <summary>
        <span className="strong">{o.bucket}</span> <span className="path">{o.path}</span>{' '}
        <span className="muted small">
          {o.lines.length ? `${o.lines.length} line${o.lines.length === 1 ? '' : 's'}` : 'no file (no approvals)'}
          {o.duplicates > 0 && ` · ${o.duplicates} duplicate${o.duplicates === 1 ? '' : 's'} removed`}
        </span>{' '}
        {!o.upToDate && <span className="badge warn tiny">differs on disk</span>}
      </summary>
      {o.lines.length > 0 && <pre className="block">{o.lines.join('\n')}</pre>}
    </details>
  );
}

function ApprovalRow({ a, busy, onRevert }: { a: ApprovalView; busy: boolean; onRevert: () => void }) {
  const [failed, setFailed] = useState(false);
  const thumb = `/api/runs/${seg(a.folder)}/${seg(a.run)}/image/${seg(a.filename)}?size=thumb`;
  return (
    <li className={a.runExists ? '' : 'gone'}>
      <div className="athumb">{a.runExists && !failed ? <img src={thumb} alt="" loading="lazy" onError={() => setFailed(true)} /> : <div className="ph small">{a.runExists ? 'missing' : 'run deleted'}</div>}</div>
      <div className="abody">
        <div className="small">
          {a.runExists ? <a href={href.item(a.folder, a.run, a.filename)}>{a.filename}</a> : <span>{a.filename}</span>}
          <span className="muted">
            {' '}
            · {a.folder} / <span className="mono">{a.run}</span> · {a.bucket} · approved {fmtDate(a.approvedAt)}
          </span>
          {!a.runExists && <span className="badge warn tiny">run deleted</span>}
        </div>
        <p className="fragment">{a.fragment}</p>
      </div>
      <button disabled={busy} onClick={onRevert}>
        Revert
      </button>
    </li>
  );
}
