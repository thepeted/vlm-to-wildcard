import { afterEach, describe, expect, it, vi } from 'vitest';
import { ComfyClient } from '../src/comfy/client.ts';
import { StudioClient } from '../src/studio/client.ts';

const studioCfg = { probePorts: [8888, 8889], baseUrl: null, apiKey: 'k', contextLength: 4096, timeoutMs: 1000, loadTimeoutMs: 1000 };
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

afterEach(() => vi.unstubAllGlobals());

describe('StudioClient', () => {
  it('skips a Studio that rejects the key and uses the next port', async () => {
    const fetchMock = vi.fn(async (url: string) => (url.startsWith('http://127.0.0.1:8888') ? json({}, 401) : json({ data: [] })));
    vi.stubGlobal('fetch', fetchMock);
    expect(await new StudioClient(studioCfg).baseUrl()).toBe('http://127.0.0.1:8889');
  });

  it('loads the model with contextLength 4096 when it is not active', async () => {
    const bodies: Record<string, unknown>[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url.endsWith('/v1/models')) return json({ data: [{ id: 'unsloth/x', quant: 'Q4_K_M' }] });
        if (url.endsWith('/v1/status')) return json({ active_model: null });
        if (url.endsWith('/v1/load')) {
          bodies.push(JSON.parse(String(init!.body)));
          return json({ model: 'unsloth/x', is_vision: true });
        }
        throw new Error(url);
      }),
    );
    const info = await new StudioClient(studioCfg).ensureLoaded('unsloth/x');
    expect(info?.model).toBe('unsloth/x');
    expect(bodies[0]).toMatchObject({ model_path: 'unsloth/x', gguf_variant: 'Q4_K_M', max_seq_length: 4096 });
  });

  it('refuses models Studio does not advertise', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => json({ data: [{ id: 'a' }] })));
    await expect(new StudioClient(studioCfg).ensureLoaded('b')).rejects.toThrow(/does not advertise model b/);
  });

  it('requires an API key', () => {
    expect(() => new StudioClient({ ...studioCfg, apiKey: '' })).toThrow(/UNSLOTH_API_KEY/);
  });
});

describe('ComfyClient', () => {
  it('submits, polls history and fetches the preview image', async () => {
    let polls = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.endsWith('/prompt')) return json({ prompt_id: 'p1' });
        if (url.includes('/history/p1')) {
          polls += 1;
          if (polls === 1) return json({});
          return json({ p1: { status: { status_str: 'success', completed: true }, outputs: { '85': { images: [{ filename: 'x.png', subfolder: '', type: 'temp' }] } } } });
        }
        if (url.includes('/view?')) {
          expect(url).toContain('type=temp');
          return new Response(Buffer.from('PNGDATA'));
        }
        throw new Error(url);
      }),
    );
    const res = await new ComfyClient('http://comfy:8189/', { pollMs: 1, timeoutMs: 1000 }).render({}, '85');
    expect(res.png.toString()).toBe('PNGDATA');
    expect(polls).toBe(2);
  });

  it('includes ComfyUI error text when a workflow is rejected', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => json({ error: { message: 'Prompt outputs failed validation' }, node_errors: {} }, 400)));
    await expect(new ComfyClient('http://comfy:8189/', { pollMs: 1, timeoutMs: 1000 }).submit({})).rejects.toThrow(/rejected the workflow \(HTTP 400\): Prompt outputs failed validation/);
  });

  it('reports an unreachable ComfyUI clearly', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } }); }));
    await expect(new ComfyClient('http://comfy:8189/', { pollMs: 1, timeoutMs: 1000 }).systemStats()).rejects.toThrow(/cannot reach ComfyUI at http:\/\/comfy:8189\/ \(ECONNREFUSED\)/);
  });
});
