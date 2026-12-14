import { randomUUID } from 'node:crypto';
import { AbortedError, sleep, withTimeout } from '../abort.ts';
import type { ComfyWorkflow } from './workflow.ts';

// ComfyUI HTTP client (adapted from pose-vision-to-prompt): submit /prompt, poll /history, fetch /view.

export class ComfyError extends Error {
  /** Set once a prompt was accepted, so a failed item can still be traced in ComfyUI. */
  promptId?: string;
}

export interface RenderResult {
  png: Buffer;
  promptId: string;
}

type Json = Record<string, unknown>;
const isRecord = (v: unknown): v is Json => v !== null && typeof v === 'object' && !Array.isArray(v);

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
export const isPng = (buf: Buffer) => buf.length > PNG_SIGNATURE.length && buf.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE);

/** The most useful text from a ComfyUI error body: error.message/details plus per-node errors. */
export function comfyErrorText(body: unknown): string {
  if (!isRecord(body)) return String(body ?? '').slice(0, 800);
  const parts: string[] = [];
  const e = body.error;
  if (isRecord(e)) parts.push([e.message, e.details].filter((x) => typeof x === 'string' && x).join(': '));
  else if (e !== undefined) parts.push(String(e));
  if (isRecord(body.node_errors)) {
    for (const [id, ne] of Object.entries(body.node_errors)) {
      const errs = isRecord(ne) && Array.isArray(ne.errors) ? ne.errors : [];
      const title = isRecord(ne) && typeof ne.class_type === 'string' ? ne.class_type : '';
      for (const x of errs) {
        if (isRecord(x)) parts.push(`node ${id}${title ? ` (${title})` : ''}: ${[x.message, x.details].filter((s) => typeof s === 'string' && s).join(': ')}`);
      }
    }
  }
  const text = parts.filter(Boolean).join('; ');
  return (text || JSON.stringify(body)).slice(0, 800);
}

/** The error text from a failed /history status (execution_error or execution_interrupted). */
export function historyErrorText(status: Json): string {
  const messages = Array.isArray(status.messages) ? status.messages : [];
  const node = (d: Json) => (d.node_type ? `node ${String(d.node_id)} (${String(d.node_type)})` : d.node_id ? `node ${String(d.node_id)}` : null);
  for (const m of messages) {
    if (!Array.isArray(m) || !isRecord(m[1])) continue;
    const d = m[1];
    if (m[0] === 'execution_error') {
      return [node(d), d.exception_type, d.exception_message]
        .filter((s) => typeof s === 'string' && s)
        .join(': ')
        .trim()
        .slice(0, 800);
    }
    if (m[0] === 'execution_interrupted') return `execution interrupted${node(d) ? ` at ${node(d)}` : ''}`;
  }
  return String(status.status_str ?? 'unknown error');
}

export class ComfyClient {
  /** Identifies this tool's prompts to ComfyUI. */
  readonly clientId = randomUUID();

  constructor(
    readonly baseUrl: string,
    private readonly opts: { pollMs: number; timeoutMs: number },
  ) {}

  private url(path: string): string {
    return new URL(path.replace(/^\//, ''), this.baseUrl).toString();
  }

  /** fetch() that turns a caller abort into AbortedError and anything else into a ComfyError. */
  private async request(path: string, init: RequestInit, timeoutMs: number, what: string, signal?: AbortSignal): Promise<Response> {
    try {
      return await fetch(path.startsWith('http') ? path : this.url(path), { ...init, signal: withTimeout(timeoutMs, signal) });
    } catch (error) {
      if (signal?.aborted) throw new AbortedError();
      const e = error as Error & { cause?: { code?: string } };
      const reason = e.name === 'TimeoutError' ? `timed out after ${Math.round(timeoutMs / 1000)} s` : (e.cause?.code ?? e.message);
      throw new ComfyError(`${what} (${reason}). Is ComfyUI running at ${this.baseUrl}? (\`comfyctl\` can start it)`);
    }
  }

  private async getJson(path: string, signal?: AbortSignal): Promise<unknown> {
    const res = await this.request(path, {}, 15000, `cannot reach ComfyUI at ${this.baseUrl}`, signal);
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new ComfyError(`ComfyUI GET ${path}: HTTP ${res.status}${text ? `: ${text.slice(0, 300)}` : ''}`);
    }
    return res.json();
  }

  async systemStats(signal?: AbortSignal): Promise<{ version: string; devices: string[] }> {
    const d = (await this.getJson('/system_stats', signal)) as Json;
    const system = isRecord(d.system) ? d.system : {};
    const devices = Array.isArray(d.devices) ? d.devices.map((x) => String((x as Json).name)) : [];
    return { version: String(system.comfyui_version ?? '?'), devices };
  }

  async submit(wf: ComfyWorkflow, signal?: AbortSignal): Promise<string> {
    const init = { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ prompt: wf, client_id: this.clientId }) };
    const res = await this.request('/prompt', init, 30000, 'cannot submit to ComfyUI', signal);
    const body = (await res.json().catch(() => ({}))) as Json;
    if (!res.ok) throw new ComfyError(`ComfyUI rejected the workflow (HTTP ${res.status}): ${comfyErrorText(body)}`);
    if (typeof body.prompt_id !== 'string') throw new ComfyError('ComfyUI returned no prompt_id');
    return body.prompt_id;
  }

  async waitForHistory(promptId: string, signal?: AbortSignal): Promise<Json> {
    const deadline = Date.now() + this.opts.timeoutMs;
    for (;;) {
      const d = (await this.getJson(`/history/${encodeURIComponent(promptId)}`, signal)) as Json;
      const record = d[promptId];
      if (isRecord(record)) {
        const status = isRecord(record.status) ? record.status : {};
        const s = String(status.status_str ?? '').toLowerCase();
        if (s.includes('error') || s.includes('fail') || s.includes('cancel') || s.includes('interrupt')) {
          throw new ComfyError(`ComfyUI failed: ${historyErrorText(status)}`);
        }
        if (status.completed === true || s === 'success') return record;
      }
      if (Date.now() > deadline) throw new ComfyError(`timed out waiting for ComfyUI prompt ${promptId}`);
      await sleep(this.opts.pollMs, signal);
    }
  }

  /**
   * Best effort: drop the prompt from the queue if still pending, and interrupt it if running.
   * `prompt_id` limits the interrupt to our prompt on ComfyUI versions that support it.
   */
  async cancel(promptId: string): Promise<void> {
    const post = (path: string, body: unknown) =>
      fetch(this.url(path), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(5000) })
        .then((r) => r.body?.cancel())
        .catch(() => {});
    await post('/queue', { delete: [promptId] });
    await post('/interrupt', { prompt_id: promptId });
  }

  /**
   * Submit, wait, and fetch the single image from the output node. The output is a PreviewImage
   * (ComfyUI temp/), so it is fetched as soon as the history entry completes. On abort the prompt
   * is cancelled in ComfyUI before AbortedError is rethrown.
   */
  async render(wf: ComfyWorkflow, outputNode: string, signal?: AbortSignal): Promise<RenderResult> {
    const promptId = await this.submit(wf, signal);
    try {
      const record = await this.waitForHistory(promptId, signal);
      const outputs = isRecord(record.outputs) ? record.outputs : {};
      const out = outputs[outputNode];
      const images = isRecord(out) && Array.isArray(out.images) ? out.images : [];
      if (images.length !== 1 || !isRecord(images[0])) {
        throw new ComfyError(`ComfyUI prompt ${promptId} gave ${images.length} images at node ${outputNode}; expected 1`);
      }
      const desc = images[0];
      const params = new URLSearchParams({ filename: String(desc.filename), type: String(desc.type || 'output') });
      if (desc.subfolder) params.set('subfolder', String(desc.subfolder));
      const res = await this.request(`${this.url('/view')}?${params}`, {}, 30000, `cannot fetch image for ${promptId}`, signal);
      if (!res.ok) throw new ComfyError(`fetching image for ${promptId}: HTTP ${res.status}`);
      const png = Buffer.from(await res.arrayBuffer());
      if (!isPng(png)) throw new ComfyError(`ComfyUI /view for ${promptId} did not return a PNG (${res.headers.get('content-type') ?? 'unknown type'}, ${png.length} bytes)`);
      return { png, promptId };
    } catch (err) {
      if (err instanceof AbortedError) await this.cancel(promptId);
      if (err instanceof ComfyError) err.promptId ??= promptId;
      throw err;
    }
  }
}
