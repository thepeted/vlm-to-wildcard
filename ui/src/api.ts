import type { BrokenRun, FolderInfo, ItemView, RunDetail, RunInfo } from '../../server/src/web/runs.ts';
import type { Variant } from '../../server/src/web/previews.ts';

export type { BrokenRun, FolderInfo, ItemView, RunDetail, RunInfo };

async function get<T>(url: string): Promise<T> {
  const res = await fetch(url);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error((data as { error?: string }).error ?? res.statusText);
  return data as T;
}

const seg = encodeURIComponent;

export const api = {
  folders: () => get<FolderInfo[]>('/api/folders'),
  runs: (folder: string) => get<(RunInfo | BrokenRun)[]>(`/api/folders/${seg(folder)}/runs`),
  run: (folder: string, run: string) => get<RunDetail>(`/api/runs/${seg(folder)}/${seg(run)}`),
};

export const isBroken = (r: RunInfo | BrokenRun): r is BrokenRun => 'error' in r;

/** URL of an item's source image or generated PNG; null when the file isn't there. */
export function fileUrl(run: { folder: string; run: string }, item: ItemView, kind: 'source' | 'image', size: Variant): string | null {
  const v = kind === 'source' ? item.sourceVersion : item.imageVersion;
  if (!v) return null;
  return `/api/runs/${seg(run.folder)}/${seg(run.run)}/${kind}/${seg(item.filename)}?size=${size}&v=${seg(v)}`;
}
