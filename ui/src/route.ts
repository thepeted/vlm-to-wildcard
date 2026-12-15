import { useEffect, useState } from 'react';

/**
 * Hash routes, one segment per id (each URI-encoded):
 *   #/                          image folders
 *   #/f/<folder>                runs of a folder
 *   #/r/<folder>/<run>          run overview (grid)
 *   #/r/<folder>/<run>/<file>   one item
 *   #/s/<session>               a review session: approvals and commit
 */
export type Route =
  | { page: 'folders' }
  | { page: 'runs'; folder: string }
  | { page: 'run'; folder: string; run: string; item: string | null }
  | { page: 'session'; name: string };

export function parseRoute(hash: string): Route {
  const parts = hash.replace(/^#\/?/, '').split('/').filter(Boolean).map((p) => {
    try {
      return decodeURIComponent(p);
    } catch {
      return p;
    }
  });
  if (parts[0] === 'f' && parts[1]) return { page: 'runs', folder: parts[1] };
  if (parts[0] === 's' && parts[1]) return { page: 'session', name: parts[1] };
  if (parts[0] === 'r' && parts[1] && parts[2]) return { page: 'run', folder: parts[1], run: parts[2], item: parts[3] ?? null };
  return { page: 'folders' };
}

const e = encodeURIComponent;

export const href = {
  folders: () => '#/',
  runs: (folder: string) => `#/f/${e(folder)}`,
  run: (folder: string, run: string) => `#/r/${e(folder)}/${e(run)}`,
  item: (folder: string, run: string, file: string) => `#/r/${e(folder)}/${e(run)}/${e(file)}`,
  session: (name: string) => `#/s/${e(name)}`,
};

export function useRoute(): Route {
  const [hash, setHash] = useState(location.hash);
  useEffect(() => {
    const h = () => setHash(location.hash);
    window.addEventListener('hashchange', h);
    return () => window.removeEventListener('hashchange', h);
  }, []);
  return parseRoute(hash);
}

/** Replace the current history entry (item-to-item navigation shouldn't flood Back). */
export function replaceHash(h: string): void {
  history.replaceState(null, '', h);
  window.dispatchEvent(new HashChangeEvent('hashchange'));
}
