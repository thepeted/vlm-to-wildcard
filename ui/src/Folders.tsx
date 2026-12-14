import { api } from './api.ts';
import { ErrorBox, fmtDate, Header, useLoad } from './common.tsx';
import { href } from './route.ts';

export function Folders() {
  const { data, error, reload } = useLoad(api.folders, []);
  return (
    <>
      <Header crumbs={[{ label: 'Image folders' }]}>
        <button onClick={reload}>Refresh</button>
      </Header>
      <main className="page">
        {error && <ErrorBox error={error} />}
        {data && !data.length && <p className="muted">No runs yet. Start one with <code>pnpm run-batch &lt;input-folder&gt;</code>.</p>}
        {data && data.length > 0 && (
          <ul className="cards">
            {data.map((f) => (
              <li key={f.name}>
                <a className="card" href={href.runs(f.name)}>
                  <div className="card-title">{f.name}</div>
                  <div className="muted">
                    {f.runs} run{f.runs === 1 ? '' : 's'} · latest {fmtDate(f.latest)}
                  </div>
                  {f.sourceDir && <div className="path">{f.sourceDir}</div>}
                </a>
              </li>
            ))}
          </ul>
        )}
      </main>
    </>
  );
}
