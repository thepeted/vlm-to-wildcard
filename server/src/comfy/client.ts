import { randomUUID } from 'node:crypto';
import type { ComfyWorkflow } from './workflow.ts';

// ComfyUI HTTP client (adapted from pose-vision-to-prompt): submit /prompt, poll /history, fetch /view.

export class ComfyError extends Error {
  constructor(
    message: string,
    readonly kind: 'connection' | 'validation' | 'execution' | 'timeout' | 'output',
  ) {
    super(message);
  }
}

export interface RenderResult {
  png: Buffer;
  promptId: string;
  /** Submit to image fetched, including any queue wait. */
  wallMs: number;
}

type Json = Record<string, unknown>;
const isRecord = (v: unknown): v is Json => v !== null && typeof v === 'object' && !Array.isArray(v);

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

/** The error text from a failed /history status (execution_error message). */
export function historyErrorText(status: Json): string {
  const messages = Array.isArray(status.messages) ? status.messages : [];
  for (const m of messages) {
    if (Array.isArray(m) && m[0] === 'execution_error' && isRecord(m[1])) {
      const d = m[1];
      return [d.node_type ? `node ${String(d.node_id)} (${String(d.node_type)})` : null, d.exception_type, d.exception_message]
        .filter((s) => typeof s === 'string' && s)
        .join(': ')
        .trim()
        .slice(0, 800);
    }
  }
  return String(status.status_str ?? 'unknown error');
}

export class ComfyClient {
  readonly clientId = randomUUID();

  constructor(
    readonly baseUrl: string,
    private readonly opts: { pollMs: number; timeoutMs: number },
  ) {}

  private url(path: string): string {
    return new URL(path.replace(/^\//, ''), this.baseUrl).toString();
  }

  private async getJson(path: string): Promise<unknown> {
    let res: Response;
    try {
      res = await fetch(this.url(path), { signal: AbortSignal.timeout(15000) });
    } catch (error) {
      const cause = (error as { cause?: { code?: string } }).cause?.code;
      throw new ComfyError(`cannot reach ComfyUI at ${this.baseUrl} (${cause ?? (error as Error).message}). Is it running? (\`comfyctl\` can start it)`, 'connection');
    }
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new ComfyError(`ComfyUI GET ${path}: HTTP ${res.status}${text ? `: ${text.slice(0, 300)}` : ''}`, 'connection');
    }
    return res.json();
  }

  async systemStats(): Promise<{ version: string; devices: string[] }> {
    const d = (await this.getJson('/system_stats')) as Json;
    const system = isRecord(d.system) ? d.system : {};
    const devices = Array.isArray(d.devices) ? d.devices.map((x) => String((x as Json).name)) : [];
    return { version: String(system.comfyui_version ?? '?'), devices };
  }

  async submit(wf: ComfyWorkflow): Promise<string> {
    let res: Response;
    try {
      res = await fetch(this.url('/prompt'), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ prompt: wf, client_id: this.clientId }),
        signal: AbortSignal.timeout(30000),
      });
    } catch (error) {
      throw new ComfyError(`cannot submit to ComfyUI at ${this.baseUrl} (${(error as Error).message})`, 'connection');
    }
    const body = (await res.json().catch(() => ({}))) as Json;
    if (!res.ok) {
      throw new ComfyError(`ComfyUI rejected the workflow (HTTP ${res.status}): ${comfyErrorText(body)}`, res.status === 400 ? 'validation' : 'connection');
    }
    if (typeof body.prompt_id !== 'string') throw new ComfyError('ComfyUI returned no prompt_id', 'connection');
    return body.prompt_id;
  }

  async waitForHistory(promptId: string): Promise<Json> {
    const deadline = Date.now() + this.opts.timeoutMs;
    for (;;) {
      const d = (await this.getJson(`/history/${encodeURIComponent(promptId)}`)) as Json;
      const record = d[promptId];
      if (isRecord(record)) {
        const status = isRecord(record.status) ? record.status : {};
        const s = String(status.status_str ?? '').toLowerCase();
        if (s.includes('error') || s.includes('fail') || s.includes('cancel')) {
          throw new ComfyError(`ComfyUI failed: ${historyErrorText(status)}`, 'execution');
        }
        if (status.completed === true || s === 'success') return record;
      }
      if (Date.now() > deadline) throw new ComfyError(`timed out waiting for ComfyUI prompt ${promptId}`, 'timeout');
      await new Promise((r) => setTimeout(r, this.opts.pollMs));
    }
  }

  /**
   * Submit, wait, and fetch the single image from the output node. The output is a PreviewImage
   * (ComfyUI temp/), so it is fetched as soon as the history entry completes.
   */
  async render(wf: ComfyWorkflow, outputNode: string): Promise<RenderResult> {
    const started = Date.now();
    const promptId = await this.submit(wf);
    const record = await this.waitForHistory(promptId);

    const outputs = isRecord(record.outputs) ? record.outputs : {};
    const out = outputs[outputNode];
    const images = isRecord(out) && Array.isArray(out.images) ? out.images : [];
    if (images.length !== 1 || !isRecord(images[0])) {
      throw new ComfyError(`ComfyUI prompt ${promptId} gave ${images.length} images at node ${outputNode}; expected 1`, 'output');
    }
    const desc = images[0];
    const params = new URLSearchParams({ filename: String(desc.filename), type: String(desc.type || 'output') });
    if (desc.subfolder) params.set('subfolder', String(desc.subfolder));
    let res: Response;
    try {
      res = await fetch(`${this.url('/view')}?${params}`, { signal: AbortSignal.timeout(30000) });
    } catch (error) {
      throw new ComfyError(`cannot fetch image for ${promptId} (${(error as Error).message})`, 'connection');
    }
    if (!res.ok) throw new ComfyError(`fetching image for ${promptId}: HTTP ${res.status}`, 'output');
    const png = Buffer.from(await res.arrayBuffer());
    return { png, promptId, wallMs: Date.now() - started };
  }
}
