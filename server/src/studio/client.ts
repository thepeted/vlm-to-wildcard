import { AbortedError, withTimeout } from '../abort.ts';
import type { ServiceSettings } from '../env.ts';
import { dataUrl, type ModelImage } from '../images.ts';

// Client for Unsloth Studio's OpenAI-compatible API (adapted from pose-vision-to-prompt).
// The API key is never logged or written to disk.

export class StudioError extends Error {}

export interface StudioModel {
  id: string;
  quant: string | null;
}

export interface LoadInfo {
  model: string;
  quant: string | null;
  /** Load time in ms, or null when the model was already active. */
  loadMs: number | null;
  warnings: string[];
}

export interface Sampling {
  temperature: number;
  top_p?: number;
  top_k?: number;
  max_tokens: number;
  seed?: number;
}

export interface ChatRequest {
  system?: string;
  text: string;
  image: ModelImage;
  sampling: Sampling;
  signal?: AbortSignal;
}

export interface ChatResult {
  content: string;
  /** The model Studio says answered (another session may have switched it). */
  model: string | null;
  finishReason: string | null;
}

type Json = Record<string, unknown>;
const str = (v: unknown) => (typeof v === 'string' && v ? v : null);

const CONNECT_CODES = new Set(['ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH', 'EADDRNOTAVAIL', 'ENOTFOUND', 'UND_ERR_CONNECT_TIMEOUT']);
const errCode = (err: unknown) => {
  const c = (err as { cause?: { code?: string; errors?: { code?: string }[] } }).cause;
  return c?.code ?? c?.errors?.[0]?.code;
};
const describeErr = (err: unknown) =>
  (err as Error).name === 'TimeoutError' ? 'timed out' : (errCode(err) ?? (err as Error).message ?? 'request failed');

export class StudioClient {
  private base: string | null = null;

  constructor(private readonly cfg: ServiceSettings['studio']) {
    if (!cfg.apiKey) throw new StudioError('UNSLOTH_API_KEY is not set in .env (see .env.example)');
  }

  private headers(extra: Json = {}) {
    return { Authorization: `Bearer ${this.cfg.apiKey}`, ...extra } as Record<string, string>;
  }

  /**
   * First candidate that answers GET /v1/models with 200 using our key. The other macOS account's
   * Studio may hold one of the ports and answer 401, so connecting is not enough.
   */
  private async probe(): Promise<string> {
    const candidates = this.cfg.baseUrl ? [this.cfg.baseUrl] : this.cfg.probePorts.map((p) => `http://127.0.0.1:${p}`);
    const attempts: string[] = [];
    for (const base of candidates) {
      try {
        const res = await fetch(`${base}/v1/models`, { headers: this.headers(), signal: AbortSignal.timeout(3000) });
        await res.body?.cancel();
        if (res.status === 200) return base;
        attempts.push(`${base} -> HTTP ${res.status}`);
      } catch (err) {
        attempts.push(`${base} -> ${describeErr(err)}`);
      }
    }
    throw new StudioError(`no Unsloth Studio accepted the API key (${attempts.join('; ')}). Is Studio running for this account?`);
  }

  async baseUrl(): Promise<string> {
    this.base ??= await this.probe();
    return this.base;
  }

  /** Re-probe once if the cached instance refuses the connection or the key (Studio may have moved port). */
  private async fetch(path: string, init: RequestInit = {}, timeoutMs = 6000, signal?: AbortSignal): Promise<Response> {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const base = await this.baseUrl();
      let res: Response;
      try {
        res = await fetch(`${base}${path}`, { ...init, headers: this.headers((init.headers ?? {}) as Json), signal: withTimeout(timeoutMs, signal) });
      } catch (err) {
        if (signal?.aborted) throw new AbortedError();
        const reason = describeErr(err);
        if (reason === 'timed out') throw new StudioError(`Studio did not answer ${path} within ${Math.round(timeoutMs / 1000)} s`);
        this.base = null;
        if (attempt === 0 && CONNECT_CODES.has(errCode(err) ?? '')) continue;
        throw new StudioError(`could not reach Studio at ${base} (${reason})`);
      }
      if (res.status === 401 && attempt === 0) {
        await res.body?.cancel();
        this.base = null;
        continue;
      }
      return res;
    }
    throw new StudioError('could not reach Studio');
  }

  private async errorOf(res: Response): Promise<StudioError> {
    const text = await res.text().catch(() => '');
    let detail = text;
    try {
      const p = JSON.parse(text) as Json;
      const d = p.detail ?? (p.error as Json | undefined)?.message ?? p.error ?? p.message;
      if (d) detail = typeof d === 'string' ? d : JSON.stringify(d);
    } catch {
      // not JSON
    }
    return new StudioError(`Studio HTTP ${res.status}${detail ? `: ${detail.trim().slice(0, 500)}` : ''}`);
  }

  async models(): Promise<StudioModel[]> {
    const res = await this.fetch('/v1/models');
    if (!res.ok) throw await this.errorOf(res);
    const body = (await res.json()) as { data?: Json[] };
    return (body.data ?? []).map((m) => ({ id: String(m.id), quant: str(m.quant) }));
  }

  async activeModel(): Promise<string | null> {
    const res = await this.fetch('/v1/status');
    if (!res.ok) throw await this.errorOf(res);
    return str(((await res.json()) as Json).active_model);
  }

  /** Load a model unless it is already active. Only models Studio advertises (never downloads). */
  async ensureLoaded(modelId: string): Promise<LoadInfo> {
    const models = await this.models();
    const entry = models.find((m) => m.id === modelId);
    if (!entry) {
      throw new StudioError(`Studio does not advertise model ${modelId} (available: ${models.map((m) => m.id).join(', ') || 'none'})`);
    }
    if ((await this.activeModel()) === modelId) return { model: modelId, quant: entry.quant, loadMs: null, warnings: [] };
    const started = Date.now();
    const request = {
      model_path: entry.id,
      ...(entry.quant ? { gguf_variant: entry.quant } : {}),
      max_seq_length: this.cfg.contextLength,
      n_parallel: 1,
      speculative_type: 'off',
    };
    const res = await this.fetch('/v1/load', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(request) }, this.cfg.loadTimeoutMs);
    if (!res.ok) throw await this.errorOf(res);
    const r = JSON.parse(await res.text()) as Json; // Studio pads long responses with whitespace
    const warnings: string[] = [];
    for (const key of ['memory_warning', 'mmproj_fallback_reason', 'cpu_fallback_reason']) {
      const v = r[key];
      if (typeof v === 'string' && v) warnings.push(`${key}: ${v}`);
    }
    if (r.is_vision === false) warnings.push(`${modelId} loaded without vision support`);
    return { model: str(r.model) ?? entry.id, quant: entry.quant, loadMs: Date.now() - started, warnings };
  }

  async chat(req: ChatRequest): Promise<ChatResult> {
    const messages: unknown[] = [];
    if (req.system?.trim()) messages.push({ role: 'system', content: req.system });
    messages.push({
      role: 'user',
      content: [
        { type: 'text', text: req.text },
        { type: 'image_url', image_url: { url: dataUrl(req.image) } },
      ],
    });
    const body = { model: 'default', messages, stream: false, enable_tools: false, enable_thinking: false, ...req.sampling };
    const res = await this.fetch('/v1/chat/completions', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }, this.cfg.timeoutMs, req.signal);
    if (!res.ok) throw await this.errorOf(res);
    const data = (await res.json()) as { model?: unknown; choices?: { message?: { content?: unknown }; finish_reason?: string | null }[] };
    const choice = data.choices?.[0];
    const content = choice?.message?.content;
    if (typeof content !== 'string') throw new StudioError('Studio returned no message content');
    return { content, model: str(data.model), finishReason: choice?.finish_reason ?? null };
  }
}
