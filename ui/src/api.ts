import type { BrokenRun, FolderInfo, ItemView, RunDetail, RunInfo } from '../../server/src/web/runs.ts';
import type { Variant } from '../../server/src/web/previews.ts';
import type { ApprovalView, CommitResult, OutputView, SessionSummary, SessionView } from '../../server/src/sessions.ts';

export type { ApprovalView, BrokenRun, CommitResult, FolderInfo, ItemView, OutputView, RunDetail, RunInfo, SessionSummary, SessionView };

async function get<T>(url: string): Promise<T> {
  const res = await fetch(url);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error((data as { error?: string }).error ?? res.statusText);
  return data as T;
}

async function post<T>(url: string, body: unknown): Promise<T> {
  const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error((data as { error?: string }).error ?? res.statusText);
  return data as T;
}

const seg = encodeURIComponent;

export const api = {
  folders: () => get<FolderInfo[]>('/api/folders'),
  runs: (folder: string) => get<(RunInfo | BrokenRun)[]>(`/api/folders/${seg(folder)}/runs`),
  run: (folder: string, run: string) => get<RunDetail>(`/api/runs/${seg(folder)}/${seg(run)}`),
  sessions: () => get<SessionSummary[]>('/api/sessions'),
  session: (name: string) => get<SessionView>(`/api/sessions/${seg(name)}`),
  createSession: (name: string) => post<SessionView>('/api/sessions', { name }),
  approve: (name: string, item: { folder: string; run: string; filename: string }) => post<SessionView>(`/api/sessions/${seg(name)}/approve`, item),
  revert: (name: string, key: string) => post<SessionView>(`/api/sessions/${seg(name)}/revert`, { key }),
  commit: (name: string) => post<CommitResult>(`/api/sessions/${seg(name)}/commit`, {}),
};

export const isBroken = (r: RunInfo | BrokenRun): r is BrokenRun => 'error' in r;

/** URL of an item's source image or generated PNG; null when the file isn't there. */
export function fileUrl(run: { folder: string; run: string }, item: ItemView, kind: 'source' | 'image', size: Variant): string | null {
  const v = kind === 'source' ? item.sourceVersion : item.imageVersion;
  if (!v) return null;
  return `/api/runs/${seg(run.folder)}/${seg(run.run)}/${kind}/${seg(item.filename)}?size=${size}&v=${seg(v)}`;
}
