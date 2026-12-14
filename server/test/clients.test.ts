import { afterEach, describe, expect, it, vi } from 'vitest';
import { AbortedError } from '../src/abort.ts';
import { ComfyClient } from '../src/comfy/client.ts';
import { StudioClient } from '../src/studio/client.ts';

const studioCfg = { probePorts: [8888, 8889], baseUrl: null, apiKey: 'k', contextLength: 4096, timeoutMs: 1000, loadTimeoutMs: 1000 };
const PNG = Buffer.from('89504e470d0a1a0a00000000', 'hex');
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

  it('returns the model Studio reports for a chat, and aborts promptly', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url.endsWith('/v1/models')) return json({ data: [] });
        if (init?.signal?.aborted) throw new DOMException('aborted', 'AbortError');
        return json({ model: 'unsloth/x', choices: [{ message: { content: 'hi' }, finish_reason: 'length' }] });
      }),
    );
    const client = new StudioClient(studioCfg);
    const image = { data: Buffer.from(''), mime: 'image/png', width: 1, height: 1 };
    const req = { text: 't', image, sampling: { temperature: 0, max_tokens: 5 } };
    expect(await client.chat(req)).toEqual({ content: 'hi', model: 'unsloth/x', finishReason: 'length' });
    const ac = new AbortController();
    ac.abort();
    await expect(client.chat({ ...req, signal: ac.signal })).rejects.toBeInstanceOf(AbortedError);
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
          return new Response(PNG);
        }
        throw new Error(url);
      }),
    );
    const res = await new ComfyClient('http://comfy:8189/', { pollMs: 1, timeoutMs: 1000 }).render({}, '85');
    expect(res.png.equals(PNG)).toBe(true);
    expect(res.promptId).toBe('p1');
    expect(polls).toBe(2);
  });

  const done = json({ p1: { status: { status_str: 'success', completed: true }, outputs: { '85': { images: [{ filename: 'x.png', type: 'temp' }] } } } });

  it('rejects /view bytes that are not a PNG, keeping the prompt id', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.endsWith('/prompt')) return json({ prompt_id: 'p1' });
        if (url.includes('/history/p1')) return done.clone();
        return new Response('<html>oops</html>', { headers: { 'content-type': 'text/html' } });
      }),
    );
    const err = await new ComfyClient('http://comfy:8189/', { pollMs: 1, timeoutMs: 1000 }).render({}, '85').catch((e) => e);
    expect(err.message).toMatch(/did not return a PNG \(text\/html/);
    expect(err.promptId).toBe('p1');
  });

  it('on abort while polling, removes the prompt from the queue and interrupts it', async () => {
    const posts: { url: string; body: unknown }[] = [];
    const ac = new AbortController();
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url.endsWith('/prompt')) return json({ prompt_id: 'p1' });
        if (url.includes('/history/p1')) {
          setTimeout(() => ac.abort(), 1);
          return json({});
        }
        posts.push({ url, body: JSON.parse(String(init?.body)) });
        return json({});
      }),
    );
    const started = Date.now();
    await expect(new ComfyClient('http://comfy:8189/', { pollMs: 10_000, timeoutMs: 60_000 }).render({}, '85', ac.signal)).rejects.toBeInstanceOf(AbortedError);
    expect(Date.now() - started).toBeLessThan(1000); // did not sit out the poll interval
    expect(posts).toEqual([
      { url: 'http://comfy:8189/queue', body: { delete: ['p1'] } },
      { url: 'http://comfy:8189/interrupt', body: { prompt_id: 'p1' } },
    ]);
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
