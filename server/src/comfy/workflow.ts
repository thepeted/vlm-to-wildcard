import { readFileSync } from 'node:fs';

/** A ComfyUI workflow in API format: node id -> node. */
export type ComfyWorkflow = Record<string, ComfyNode>;
export interface ComfyNode {
  class_type: string;
  inputs: Record<string, unknown>;
  _meta?: { title?: string };
}

export type Bucket = 'portrait' | 'landscape';

/** Node titles the tool sets per render (SPEC §5). Everything else is left as in the file. */
export const TITLES = {
  prompt: 'CLIP Text Encode (Prompt)',
  sampler: 'KSampler',
  rotate: 'Rotate Latent',
  output: 'Preview Image',
} as const;

export type Bindings = Record<keyof typeof TITLES, string>;

export interface BaseWorkflow {
  wf: ComfyWorkflow;
  bindings: Bindings;
}

export interface RenderParams {
  prompt: string;
  seed: number;
  bucket: Bucket;
}

/** LatentRotate value per bucket. Landscape arrives in milestone B. */
const ROTATION: Partial<Record<Bucket, string>> = { portrait: 'none' };

export function findByTitle(wf: ComfyWorkflow, title: string): string {
  const ids = Object.keys(wf).filter((id) => wf[id]!._meta?.title === title);
  if (ids.length !== 1) throw new Error(`workflow: expected exactly one node titled "${title}", found ${ids.length}`);
  return ids[0]!;
}

export function prepareBase(raw: ComfyWorkflow): BaseWorkflow {
  const wf = structuredClone(raw);
  const bindings = Object.fromEntries(Object.entries(TITLES).map(([k, title]) => [k, findByTitle(wf, title)])) as Bindings;
  return { wf, bindings };
}

export function loadBaseWorkflow(path: string): BaseWorkflow {
  return prepareBase(JSON.parse(readFileSync(path, 'utf8')) as ComfyWorkflow);
}

/** A copy of the base with the per-render values set. */
export function patchForRender(base: BaseWorkflow, params: RenderParams): ComfyWorkflow {
  if (!Number.isSafeInteger(params.seed) || params.seed < 0) throw new Error(`bad render seed ${params.seed}`);
  const rotation = ROTATION[params.bucket];
  if (!rotation) throw new Error(`bucket "${params.bucket}" is not supported yet`);
  const wf = structuredClone(base.wf);
  wf[base.bindings.prompt]!.inputs.text = params.prompt;
  wf[base.bindings.sampler]!.inputs.seed = params.seed;
  wf[base.bindings.rotate]!.inputs.rotation = rotation;
  return wf;
}
