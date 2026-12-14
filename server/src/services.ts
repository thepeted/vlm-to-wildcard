import { ComfyClient } from './comfy/client.ts';
import { type Bucket, loadBaseWorkflow, patchForRender } from './comfy/workflow.ts';
import type { ResolvedConfig } from './config.ts';
import type { ServiceSettings } from './env.ts';
import { prepareForModel } from './images.ts';
import { StudioClient } from './studio/client.ts';

/** What the pipeline needs from the outside world. Faked in tests. */
export interface Services {
  /** Check both services answer and load the VLM if needed. Throws with a clear message if not. Returns info lines. */
  preflight(config: ResolvedConfig): Promise<string[]>;
  describe(imagePath: string, config: ResolvedConfig): Promise<{ raw: string; finishReason: string | null }>;
  render(prompt: string, seed: number, bucket: Bucket): Promise<Buffer>;
}

export function createServices(settings: ServiceSettings): Services {
  const studio = new StudioClient(settings.studio);
  const comfy = new ComfyClient(settings.comfy.url, settings.comfy);
  const base = loadBaseWorkflow(settings.comfy.workflow);

  return {
    async preflight(config) {
      const info: string[] = [];
      const stats = await comfy.systemStats().catch((err: Error) => {
        throw new Error(`ComfyUI unavailable: ${err.message}`);
      });
      info.push(`ComfyUI ${stats.version} at ${settings.comfy.url} (${stats.devices.join(', ') || 'no devices listed'})`);
      try {
        const url = await studio.baseUrl();
        const load = await studio.ensureLoaded(config.model);
        info.push(load ? `Studio at ${url}: loaded ${load.model} in ${(load.ms / 1000).toFixed(1)}s` : `Studio at ${url}: ${config.model} already loaded`);
        for (const w of load?.warnings ?? []) info.push(`Studio warning: ${w}`);
      } catch (err) {
        throw new Error(`Unsloth Studio unavailable: ${(err as Error).message}`);
      }
      return info;
    },

    async describe(imagePath, config) {
      const image = await prepareForModel(imagePath, 1024);
      const sampling = {
        temperature: config.temperature,
        max_tokens: config.max_tokens,
        ...(config.top_p !== undefined ? { top_p: config.top_p } : {}),
        ...(config.top_k !== undefined ? { top_k: config.top_k } : {}),
        ...(config.seed !== undefined ? { seed: config.seed } : {}),
      };
      const res = await studio.chat({ system: config.systemPrompt, text: config.instruction, image, sampling });
      return { raw: res.content, finishReason: res.finishReason };
    },

    async render(prompt, seed, bucket) {
      const wf = patchForRender(base, { prompt, seed, bucket });
      return (await comfy.render(wf, base.bindings.output)).png;
    },
  };
}
