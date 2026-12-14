import { ComfyClient } from './comfy/client.ts';
import { type Bucket, loadBaseWorkflow, patchForRender } from './comfy/workflow.ts';
import type { ResolvedConfig } from './config.ts';
import type { ServiceSettings } from './env.ts';
import { prepareForModel } from './images.ts';
import { StudioClient } from './studio/client.ts';

export interface Preflight {
  /** Lines worth showing the user. */
  info: string[];
  studio: { model: string; quant: string | null } | null;
}

/** What the pipeline needs from the outside world. Faked in tests. */
export interface Services {
  /** Absolute path of the ComfyUI workflow file used for renders. */
  readonly workflowFile: string;
  /** Check both services answer and load the VLM if needed. Throws with a clear message if not. */
  preflight(config: ResolvedConfig, signal?: AbortSignal): Promise<Preflight>;
  describe(imagePath: string, config: ResolvedConfig, signal?: AbortSignal): Promise<{ raw: string; finishReason: string | null; model: string | null }>;
  /** Throws AbortedError on abort (after cancelling the ComfyUI prompt); ComfyError carries the promptId if one was issued. */
  render(prompt: string, seed: number, bucket: Bucket, signal?: AbortSignal): Promise<{ png: Buffer; promptId: string }>;
}

export function createServices(settings: ServiceSettings): Services {
  const studio = new StudioClient(settings.studio);
  const comfy = new ComfyClient(settings.comfy.url, settings.comfy);
  const base = loadBaseWorkflow(settings.comfy.workflow);

  return {
    workflowFile: settings.comfy.workflow,

    async preflight(config, signal) {
      const info: string[] = [];
      const stats = await comfy.systemStats(signal).catch((err: Error) => {
        throw err.name === 'AbortedError' ? err : new Error(`ComfyUI unavailable: ${err.message}`);
      });
      info.push(`ComfyUI ${stats.version} at ${settings.comfy.url} (${stats.devices.join(', ') || 'no devices listed'})`);
      try {
        const url = await studio.baseUrl();
        const load = await studio.ensureLoaded(config.model);
        const what = `${load.model}${load.quant ? ` (${load.quant})` : ''}`;
        info.push(load.loadMs === null ? `Studio at ${url}: ${what} already loaded` : `Studio at ${url}: loaded ${what} in ${(load.loadMs / 1000).toFixed(1)}s`);
        for (const w of load.warnings) info.push(`Studio warning: ${w}`);
        return { info, studio: { model: load.model, quant: load.quant } };
      } catch (err) {
        throw new Error(`Unsloth Studio unavailable: ${(err as Error).message}`);
      }
    },

    async describe(imagePath, config, signal) {
      const image = await prepareForModel(imagePath, 1024);
      const sampling = {
        temperature: config.temperature,
        max_tokens: config.max_tokens,
        ...(config.top_p !== undefined ? { top_p: config.top_p } : {}),
        ...(config.top_k !== undefined ? { top_k: config.top_k } : {}),
        ...(config.seed !== undefined ? { seed: config.seed } : {}),
      };
      const res = await studio.chat({ system: config.systemPrompt, text: config.instruction, image, sampling, signal });
      return { raw: res.content, finishReason: res.finishReason, model: res.model };
    },

    async render(prompt, seed, bucket, signal) {
      const wf = patchForRender(base, { prompt, seed, bucket });
      return comfy.render(wf, base.bindings.output, signal);
    },
  };
}
