import { useState } from 'react';
import type { ItemView, RunDetail } from './api.ts';
import { fmtDate } from './common.tsx';
import { useSession } from './session.tsx';

export const APPROVE_BUTTON_ID = 'approve-button';

/** Why an item can't be approved, or null if it can (the server checks the same rules). */
export function notApprovable(item: ItemView): string | null {
  if (item.status === 'pending') return 'Not processed yet';
  if (item.status === 'error') return 'Errored items have no result to approve';
  if (!item.fragment) return 'No fragment';
  if (!item.imageVersion) return 'The generated image is missing from the run folder';
  return null;
}

/** Approve the item into the active session, or revert an existing approval. */
export function ApproveButton({ run, item }: { run: RunDetail; item: ItemView }) {
  const session = useSession();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ key: string; msg: string } | null>(null);
  const approved = session.approved.has(item.key);
  const blocked = approved ? null : !session.name ? 'Choose or create a review session (top right) first' : !session.session ? 'Session not loaded' : notApprovable(item);

  const act = async () => {
    if (busy || blocked) return;
    setBusy(true);
    setError(null);
    try {
      if (approved) await session.revert(item.key);
      else await session.approve({ folder: run.folder, run: run.run, filename: item.filename });
    } catch (e) {
      setError({ key: item.key, msg: (e as Error).message });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="approve">
      <button id={APPROVE_BUTTON_ID} className={approved ? 'approved' : 'primary'} onClick={act} disabled={busy || Boolean(blocked)} title={blocked ?? (approved ? 'Remove from the session (a)' : 'Add the fragment to the session (a)')}>
        {approved ? '✓ Approved — revert' : 'Approve'}
      </button>
      {session.name && (
        <span className="muted small">
          session <a href={`#/s/${encodeURIComponent(session.name)}`}>{session.name}</a>
        </span>
      )}
      {blocked && <span className="muted small">{blocked}</span>}
      {error?.key === item.key && <span className="c-err small">{error.msg}</span>}
    </div>
  );
}

export function ItemStatus({ item }: { item: ItemView }) {
  const truncated = item.finishReason === 'length';
  return (
    <>
      <span className={`dot s-${item.status}`} title={item.status} />
      {truncated && (
        <span className="badge warn tiny" title="The VLM stopped at max_tokens">
          truncated
        </span>
      )}
    </>
  );
}

export function RunConfig({ run, open = false }: { run: RunDetail; open?: boolean }) {
  const c = run.config;
  const sampling = [
    ['temperature', c.temperature],
    ['top_p', c.top_p],
    ['top_k', c.top_k],
    ['max_tokens', c.max_tokens],
    ['seed', c.seed],
  ].filter(([, v]) => v !== undefined);
  return (
    <details className="config" open={open}>
      <summary>
        Run config <span className="muted">· {run.model} · renderSeed {c.renderSeed}</span>
      </summary>
      <dl className="kv">
        <dt>Instruction</dt>
        <dd className="prose">{c.instruction}</dd>
        {c.systemPrompt && (
          <>
            <dt>System prompt</dt>
            <dd className="prose">{c.systemPrompt}</dd>
          </>
        )}
        <dt>Model</dt>
        <dd className="mono">
          {c.model}
          {run.studio && (run.studio.model !== c.model || run.studio.quant) && (
            <span className="muted">
              {' '}
              (Studio: {run.studio.model}
              {run.studio.quant ? `, ${run.studio.quant}` : ''})
            </span>
          )}
        </dd>
        <dt>Sampling</dt>
        <dd className="mono">{sampling.map(([k, v]) => `${k} ${v}`).join(' · ')}</dd>
        <dt>Render seed</dt>
        <dd className="mono">{c.renderSeed}</dd>
        <dt>Template</dt>
        <dd>
          <pre className="block">{c.promptTemplateText}</pre>
          <div className="path">{c.promptTemplateSource}</div>
        </dd>
        <dt>Source folder</dt>
        <dd className="path">{run.sourceDir}</dd>
        <dt>Config file</dt>
        <dd className="path">{run.configFile ?? '–'}</dd>
        <dt>Workflow</dt>
        <dd className="path">{run.workflow}</dd>
        <dt>Times</dt>
        <dd className="small">
          started {fmtDate(run.createdAt)} · updated {fmtDate(run.updatedAt)}
          {run.finishedAt && ` · finished ${fmtDate(run.finishedAt)}`}
        </dd>
      </dl>
    </details>
  );
}
