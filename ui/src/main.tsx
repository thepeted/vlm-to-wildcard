import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { Folders } from './Folders.tsx';
import { Runs } from './Runs.tsx';
import { RunPage } from './RunPage.tsx';
import { useRoute } from './route.ts';
import { SessionPage } from './SessionPage.tsx';
import { SessionProvider } from './session.tsx';
import './styles.css';

function Root() {
  const r = useRoute();
  if (r.page === 'runs') return <Runs key={r.folder} folder={r.folder} />;
  if (r.page === 'session') return <SessionPage key={r.name} name={r.name} />;
  if (r.page === 'run') return <RunPage key={`${r.folder}/${r.run}`} folder={r.folder} run={r.run} item={r.item} />;
  return <Folders />;
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <SessionProvider>
      <Root />
    </SessionProvider>
  </StrictMode>,
);
