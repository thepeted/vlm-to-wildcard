import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { type ComfyWorkflow, loadBaseWorkflow, patchForRender, prepareBase } from '../src/comfy/workflow.ts';
import { comfyErrorText, historyErrorText } from '../src/comfy/client.ts';

const WORKFLOW = join(import.meta.dirname, '..', '..', 'worflow', 'krea2-simple.json');

describe('workflow', () => {
  it('binds the real workflow nodes by title', () => {
    const base = loadBaseWorkflow(WORKFLOW);
    expect(base.bindings).toEqual({ prompt: '4', sampler: '6', rotate: '86', output: '85' });
  });

  it('patches prompt, seed and rotation and leaves everything else unchanged', () => {
    const base = loadBaseWorkflow(WORKFLOW);
    const before = structuredClone(base.wf);
    const wf = patchForRender(base, { prompt: 'NEW PROMPT', seed: 123, bucket: 'portrait' });
    expect(wf['4']!.inputs.text).toBe('NEW PROMPT');
    expect(wf['6']!.inputs.seed).toBe(123);
    expect(wf['86']!.inputs.rotation).toBe('none');
    expect(base.wf).toEqual(before); // base not mutated
    const strip = (w: ComfyWorkflow) => {
      const c = structuredClone(w);
      delete c['4']!.inputs.text;
      delete c['6']!.inputs.seed;
      delete c['86']!.inputs.rotation;
      return c;
    };
    expect(strip(wf)).toEqual(strip(before));
  });

  it('rejects bad seeds and unsupported buckets', () => {
    const base = loadBaseWorkflow(WORKFLOW);
    expect(() => patchForRender(base, { prompt: 'p', seed: -1, bucket: 'portrait' })).toThrow(/seed/);
    expect(() => patchForRender(base, { prompt: 'p', seed: 1, bucket: 'landscape' })).toThrow(/not supported/);
  });

  it('requires exactly one node per title', () => {
    const wf: ComfyWorkflow = { '1': { class_type: 'KSampler', inputs: {}, _meta: { title: 'KSampler' } } };
    expect(() => prepareBase(wf)).toThrow(/"CLIP Text Encode \(Prompt\)", found 0/);
  });
});

describe('comfy error text', () => {
  it('summarises /prompt validation errors', () => {
    const body = {
      error: { type: 'prompt_outputs_failed_validation', message: 'Prompt outputs failed validation', details: '' },
      node_errors: { '1': { class_type: 'UNETLoader', errors: [{ message: 'Value not in list', details: "unet_name: 'x' not in []" }] } },
    };
    expect(comfyErrorText(body)).toBe("Prompt outputs failed validation; node 1 (UNETLoader): Value not in list: unet_name: 'x' not in []");
  });

  it('extracts the execution error from a history status', () => {
    const status = {
      status_str: 'error',
      messages: [
        ['execution_start', {}],
        ['execution_error', { node_id: '6', node_type: 'KSampler', exception_type: 'torch.OutOfMemoryError', exception_message: 'CUDA out of memory' }],
      ],
    };
    expect(historyErrorText(status)).toBe('node 6 (KSampler): torch.OutOfMemoryError: CUDA out of memory');
  });

  it('reports an interrupted execution', () => {
    const status = { status_str: 'error', messages: [['execution_interrupted', { node_id: '6', node_type: 'KSampler', executed: [] }]] };
    expect(historyErrorText(status)).toBe('execution interrupted at node 6 (KSampler)');
  });
});
