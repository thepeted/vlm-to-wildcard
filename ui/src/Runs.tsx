import { api, isBroken } from './api.ts';
import { Counts, ErrorBox, fmtDate, Header, StatusBadge, useLoad } from './common.tsx';
import { href } from './route.ts';

export function Runs({ folder }: { folder: string }) {
  const { data, error, reload } = useLoad(() => api.runs(folder), [folder]);
  return (
    <>
      <Header crumbs={[{ label: 'Image folders', href: href.folders() }, { label: folder }]}>
        <button onClick={reload}>Refresh</button>
      </Header>
      <main className="page">
        {error && <ErrorBox error={error} />}
        {data && !data.length && <p className="muted">No runs in this folder.</p>}
        {data && data.length > 0 && (
          <table className="runs">
            <thead>
              <tr>
                <th>Run</th>
                <th>Label</th>
                <th>Started</th>
                <th>Status</th>
                <th>Items</th>
                <th>Model</th>
              </tr>
            </thead>
            <tbody>
              {data.map((r) =>
                isBroken(r) ? (
                  <tr key={r.id} className="broken">
                    <td className="mono">{r.run}</td>
                    <td colSpan={5} className="c-err">
                      {r.error}
                    </td>
                  </tr>
                ) : (
                  <tr key={r.id} onClick={() => (location.hash = href.run(r.folder, r.run))}>
                    <td className="mono">
                      <a href={href.run(r.folder, r.run)}>{r.run}</a>
                    </td>
                    <td>{r.label ?? <span className="muted">–</span>}</td>
                    <td>{fmtDate(r.createdAt)}</td>
                    <td>
                      <StatusBadge run={r} />
                      {!r.sourceAvailable && (
                        <span className="badge warn" title={r.sourceDir}>
                          source missing
                        </span>
                      )}
                    </td>
                    <td>
                      <Counts counts={r.counts} />
                    </td>
                    <td className="mono small">{r.model}</td>
                  </tr>
                ),
              )}
            </tbody>
          </table>
        )}
      </main>
    </>
  );
}
