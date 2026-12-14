import type { ItemView, RunDetail } from './api.ts';
import { fmtDate } from './common.tsx';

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
