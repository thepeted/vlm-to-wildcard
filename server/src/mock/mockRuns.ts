// Fake runs/ tree for developing and testing the review UI without Studio or ComfyUI (SPEC §11).
//
//   <out>/sources/mock-poses/   source images (mixed aspect ratios, one with EXIF orientation 6)
//   <out>/runs/mock-poses/      a complete run with errors, a running run, an interrupted run
//   <out>/runs/mock-moved/      a run whose source folder no longer exists
import { existsSync } from 'node:fs';
import { mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import sharp from 'sharp';
import { type ResolvedConfig, resolveConfig } from '../config.ts';
import { ROOT } from '../env.ts';
import { fillTemplate, normaliseFragment } from '../fragment.ts';
import { imageNames, type Manifest, MANIFEST, type ManifestItem, pendingItem, type RunStatus, writeFileAtomic } from '../manifest.ts';

/** Marks a folder as a mock tree that createMockRuns may delete and rewrite. */
export const MOCK_MARKER = '.mock-tree';

/** Default location of the mock tree (gitignored). */
export const MOCK_DIR = join(ROOT, 'mock');

export const MOCK_CONFIG: ResolvedConfig = resolveConfig(
  {
    promptTemplate: 'A photograph of a woman in a modern loft apartment.\n\n{{fragment}}\n\nSoft rim lighting, misty city view.',
    model: 'mock/gemma-mock-GGUF',
    systemPrompt: 'You describe poses.',
    instruction: 'Describe only the pose of the character in the provided image. Aim for 50 words.',
    temperature: 0.2,
    top_p: 0.9,
    top_k: 40,
    max_tokens: 200,
    seed: 7,
    renderSeed: 42,
  },
  ROOT,
);

interface MockSource {
  filename: string;
  width: number;
  height: number;
  color: string;
  /** EXIF orientation to store; 6 means the stored pixels are rotated 90° from how it displays. */
  orientation?: number;
}

/** Display sizes (after EXIF orientation). */
export const MOCK_SOURCES: MockSource[] = [
  { filename: 'arms-crossed.jpg', width: 800, height: 1200, color: '#3b6ea5' },
  { filename: 'hands-on-hips.jpg', width: 900, height: 1350, color: '#a5533b' },
  { filename: 'kneeling.png', width: 1000, height: 1000, color: '#4f8a3b' },
  { filename: 'rotated-exif.jpg', width: 700, height: 1050, color: '#8a3b8a', orientation: 6 },
  { filename: 'sitting-wide.webp', width: 1400, height: 900, color: '#8a7a3b' },
  { filename: 'stretching.jpg', width: 820, height: 1240, color: '#3b8a85' },
];

const FRAGMENTS = [
  'The figure stands facing forward with arms crossed firmly over the chest, weight shifted onto the left leg, head tilted slightly to the right with a direct gaze toward the camera.',
  'Standing with feet shoulder-width apart, both hands rest on the hips with elbows pointing outward. The torso is angled slightly to the left and the chin is raised.',
  'The person kneels on one knee with the other foot planted forward, one forearm resting on the raised knee and the other hand touching the floor for balance.',
  'Leaning against a wall with one shoulder, legs crossed at the ankles, one hand in a pocket and the other holding a strap near the collarbone.',
  'Seated sideways on a low bench, legs extended and crossed at the ankles, leaning back on both straight arms with the head turned toward the camera.',
  'Arms stretched overhead with fingers interlaced, palms facing the ceiling, the body arching slightly backward while standing on tiptoes.',
];

function label(text: string, w: number, h: number, sub = ''): Buffer {
  const fs = Math.round(Math.min(w, h) / 14);
  return Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}">
      <circle cx="${w / 2}" cy="${h * 0.28}" r="${Math.min(w, h) * 0.1}" fill="#fff" fill-opacity="0.85"/>
      <rect x="${w * 0.42}" y="${h * 0.38}" width="${w * 0.16}" height="${h * 0.3}" rx="${w * 0.04}" fill="#fff" fill-opacity="0.85"/>
      <text x="50%" y="${h * 0.82}" font-family="sans-serif" font-size="${fs}" fill="#fff" text-anchor="middle">${text}</text>
      <text x="50%" y="${h * 0.82 + fs * 1.3}" font-family="sans-serif" font-size="${fs * 0.7}" fill="#ddd" text-anchor="middle">${sub}</text>
      <text x="${fs * 0.5}" y="${fs * 1.2}" font-family="sans-serif" font-size="${fs * 0.8}" fill="#fff">▲ top</text>
    </svg>`,
  );
}

async function writeSource(dir: string, s: MockSource): Promise<void> {
  // For orientation 6 the stored pixels are the display image rotated 90° counter-clockwise.
  const rotated = s.orientation === 6;
  let img = sharp({ create: { width: s.width, height: s.height, channels: 3, background: s.color } }).composite([
    { input: label(s.filename, s.width, s.height, `${s.width}×${s.height} source`) },
  ]);
  if (rotated) img = sharp(await img.png().toBuffer()).rotate(-90);
  const ext = s.filename.split('.').pop();
  if (ext === 'png') img = img.png();
  else if (ext === 'webp') img = img.webp();
  else img = img.jpeg({ quality: 85 });
  if (s.orientation) img = img.withMetadata({ orientation: s.orientation });
  await img.toFile(join(dir, s.filename));
}

async function writeRender(path: string, text: string, color: string): Promise<void> {
  const w = 832;
  const h = 1216;
  await sharp({ create: { width: w, height: h, channels: 3, background: color } })
    .composite([{ input: label(text, w, h, 'generated (mock)') }])
    .png()
    .toFile(path);
}

type Outcome = 'ok' | 'describe-error' | 'render-error' | 'pending' | 'truncated';

interface MockRun {
  folder: string;
  run: string;
  label: string | null;
  status: RunStatus;
  createdAt: Date;
  updatedAt: Date;
  sourceDir: string;
  outcomes: Outcome[];
  /** Only for the newest run of the folder: studio snapshot. */
  studioModel?: string;
}

async function writeRun(runsDir: string, r: MockRun): Promise<string> {
  const dir = join(runsDir, r.folder, r.run);
  await mkdir(dir, { recursive: true });
  const names = imageNames(MOCK_SOURCES.map((s) => s.filename));
  const items: ManifestItem[] = MOCK_SOURCES.map((s, i) => {
    const item: ManifestItem = { ...pendingItem(s.filename), width: s.width, height: s.height };
    const outcome = r.outcomes[i] ?? 'ok';
    if (outcome === 'pending') return item;
    if (outcome === 'describe-error') {
      return { ...item, status: 'error', errorStage: 'describe', error: 'Studio request failed: 500 Internal Server Error (model crashed while loading vision tower)', describeMs: 1830 };
    }
    const raw = outcome === 'truncated' ? `${FRAGMENTS[i]}\nThe left hand is` : `${FRAGMENTS[i]}\n`;
    const fragment = normaliseFragment(raw);
    const described = {
      ...item,
      raw,
      fragment,
      prompt: fillTemplate(MOCK_CONFIG.promptTemplateText, fragment),
      finishReason: outcome === 'truncated' ? 'length' : 'stop',
      model: r.studioModel ?? MOCK_CONFIG.model,
      describeMs: 5000 + i * 731,
    };
    if (outcome === 'render-error') {
      return { ...described, status: 'error', errorStage: 'render', error: 'ComfyUI error: KSampler: CUDA out of memory. Tried to allocate 2.00 GiB', promptId: `mock-${i}` };
    }
    return { ...described, status: 'ok', image: names.get(s.filename)!, promptId: `mock-${i}`, renderMs: 12000 + i * 1234 };
  });
  for (const [i, item] of items.entries()) {
    if (item.image) await writeRender(join(dir, item.image), `${r.run.slice(0, 15)} · ${item.filename}`, MOCK_SOURCES[i]!.color);
  }
  const m: Manifest = {
    version: 1,
    status: r.status,
    createdAt: r.createdAt.toISOString(),
    updatedAt: r.updatedAt.toISOString(),
    finishedAt: r.status === 'running' ? null : r.updatedAt.toISOString(),
    sourceDir: r.sourceDir,
    label: r.label,
    configFile: null,
    config: { ...MOCK_CONFIG, label: r.label ?? undefined },
    workflow: 'worflow/krea2-simple.json',
    studio: { model: r.studioModel ?? MOCK_CONFIG.model, quant: 'Q4_K_M' },
    // No process recorded: the UI falls back to the time since the last update.
    pid: null,
    hostname: null,
    items,
  };
  if (!r.label) delete m.config.label;
  await writeFileAtomic(join(dir, MANIFEST), `${JSON.stringify(m, null, 2)}\n`);
  return dir;
}

export interface MockTree {
  root: string;
  runsDir: string;
  sourceDir: string;
  runs: { complete: string; running: string; interrupted: string; moved: string };
}

/**
 * Write the mock tree under `root`. An existing `root` is replaced only if it is empty or carries
 * the MOCK_MARKER file from an earlier call, so a mistyped path can't wipe real data. `now` sets the timestamps: the
 * "running" run was updated at `now`, so it is not stale.
 */
export async function createMockRuns(root: string, now = new Date()): Promise<MockTree> {
  const entries = existsSync(root) ? await readdir(root) : [];
  if (entries.length && !entries.includes(MOCK_MARKER)) {
    throw new Error(`refusing to replace ${root}: it is not empty and has no ${MOCK_MARKER} marker, so it isn't a mock tree`);
  }
  await rm(root, { recursive: true, force: true });
  await mkdir(root, { recursive: true });
  await writeFile(join(root, MOCK_MARKER), 'Written by pnpm mock-runs; the whole folder is replaced on the next run.\n');
  const runsDir = join(root, 'runs');
  const sourceDir = join(root, 'sources', 'mock-poses');
  await mkdir(sourceDir, { recursive: true });
  for (const s of MOCK_SOURCES) await writeSource(sourceDir, s);

  const ago = (mins: number) => new Date(now.getTime() - mins * 60_000);
  const complete = await writeRun(runsDir, {
    folder: 'mock-poses',
    run: '20261201-090000-baseline',
    label: 'baseline',
    status: 'complete',
    createdAt: ago(3 * 24 * 60),
    updatedAt: ago(3 * 24 * 60 - 3),
    sourceDir,
    outcomes: ['ok', 'ok', 'describe-error', 'ok', 'render-error', 'truncated'],
  });
  const interrupted = await writeRun(runsDir, {
    folder: 'mock-poses',
    run: '20261202-100000',
    label: null,
    status: 'interrupted',
    createdAt: ago(2 * 24 * 60),
    updatedAt: ago(2 * 24 * 60 - 1),
    sourceDir,
    outcomes: ['ok', 'ok', 'pending', 'pending', 'pending', 'pending'],
  });
  const running = await writeRun(runsDir, {
    folder: 'mock-poses',
    run: '20261203-110000-live',
    label: 'live',
    status: 'running',
    createdAt: ago(1),
    updatedAt: now,
    sourceDir,
    outcomes: ['ok', 'ok', 'ok', 'pending', 'pending', 'pending'],
    studioModel: 'mock/qwen-vl-mock-GGUF',
  });
  const moved = await writeRun(runsDir, {
    folder: 'mock-moved',
    run: '20261130-080000',
    label: null,
    status: 'complete',
    createdAt: ago(5 * 24 * 60),
    updatedAt: ago(5 * 24 * 60 - 2),
    sourceDir: join(root, 'sources', 'deleted-folder'),
    outcomes: ['ok', 'ok', 'ok', 'ok', 'ok', 'ok'],
  });
  return { root, runsDir, sourceDir, runs: { complete, running, interrupted, moved } };
}
