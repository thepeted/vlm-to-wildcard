import { type ReactNode, useCallback, useEffect, useState } from 'react';
import type { RunInfo } from './api.ts';
import { href } from './route.ts';
import { SessionPicker } from './session.tsx';

/** Fetch on mount (and on `reload`); keeps the last good data while reloading. */
export function useLoad<T>(load: () => Promise<T>, deps: unknown[]): { data: T | null; error: string | null; reload: () => void } {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  useEffect(() => {
    let live = true;
    load().then(
      (d) => {
        if (!live) return;
        setData(d);
        setError(null);
      },
      (e: Error) => live && setError(e.message),
    );
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, tick]);
  const reload = useCallback(() => setTick((t) => t + 1), []);
  return { data, error, reload };
}

export interface Crumb {
  label: ReactNode;
  href?: string;
}

export function Header({ crumbs, children }: { crumbs: Crumb[]; children?: ReactNode }) {
  return (
    <header className="top">
      <nav className="crumbs">
        <a href={href.folders()} className="brand">
          vlm-to-wildcard
        </a>
        {crumbs.map((c, i) => (
          <span key={i}>
            <span className="sep">›</span>
            {c.href ? <a href={c.href}>{c.label}</a> : <span className="here">{c.label}</span>}
          </span>
        ))}
      </nav>
      <div className="tools">
        {children}
        <SessionPicker />
      </div>
    </header>
  );
}

export function StatusBadge({ run }: { run: Pick<RunInfo, 'status' | 'stale'> }) {
  if (run.status === 'running' && run.stale) {
    return (
      <span className="badge warn" title="The manifest says running but hasn't been updated for a while: the process probably stopped. Resume it from the CLI.">
        running (stale)
      </span>
    );
  }
  const cls = run.status === 'complete' ? 'ok' : run.status === 'running' ? 'live' : 'warn';
  return <span className={`badge ${cls}`}>{run.status}</span>;
}

export function Counts({ counts }: { counts: RunInfo['counts'] }) {
  return (
    <span className="counts">
      <span className="c-ok">{counts.ok} ok</span>
      {counts.error > 0 && <span className="c-err">{counts.error} error{counts.error === 1 ? '' : 's'}</span>}
      {counts.pending > 0 && <span className="c-pend">{counts.pending} pending</span>}
      <span className="muted">of {counts.total}</span>
    </span>
  );
}

export const fmtDate = (iso: string | null) => {
  if (!iso) return '–';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
};

export const fmtMs = (ms: number | null) => (ms === null ? '–' : `${(ms / 1000).toFixed(1)} s`);

export function ago(iso: string): string {
  const s = Math.max(0, (Date.now() - Date.parse(iso)) / 1000);
  if (s < 60) return `${Math.round(s)}s ago`;
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86400)}d ago`;
}

export function ErrorBox({ error }: { error: string }) {
  return <div className="errorbox">{error}</div>;
}
