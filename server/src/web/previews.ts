import { stat } from 'node:fs/promises';
import sharp from 'sharp';

/** Long edge in px of each downscaled variant. `full` is the original file, untouched. */
export const PREVIEW_SIZES = { thumb: 320, view: 1024 } as const;
export type PreviewSize = keyof typeof PREVIEW_SIZES;
export type Variant = PreviewSize | 'full';

export const isVariant = (v: unknown): v is Variant => v === 'thumb' || v === 'view' || v === 'full';

/** The image could not be decoded (corrupt, unsupported, or over sharp's pixel limit). */
export class ImageDecodeError extends Error {}

/** ETag of a preview: changes whenever the file is rewritten. Cheap (one stat), so callers can answer 304 before rendering. */
export async function previewEtag(path: string, size: PreviewSize): Promise<string> {
  const s = await stat(path);
  return `"${Math.round(s.mtimeMs).toString(36)}-${s.size.toString(36)}-${size}"`;
}

/**
 * EXIF-rotated, downscaled JPEG previews, kept in a small in-memory LRU (by bytes) keyed by path
 * and ETag, so a rewritten file (e.g. re-rendered on --resume) gets a fresh preview.
 */
export class PreviewCache {
  private readonly entries = new Map<string, Promise<Buffer>>();
  private readonly sizes = new Map<string, number>();
  private bytes = 0;

  constructor(private readonly maxBytes = 128 * 1024 * 1024) {}

  /** The preview for `etag` (from previewEtag). Throws ImageDecodeError if sharp can't read the file. */
  async get(path: string, size: PreviewSize, etag: string): Promise<Buffer> {
    const key = `${path}\0${etag}`;
    let entry = this.entries.get(key);
    if (entry) {
      // Refresh LRU position.
      this.entries.delete(key);
      this.entries.set(key, entry);
    } else {
      entry = render(path, PREVIEW_SIZES[size]);
      this.entries.set(key, entry);
      entry.then(
        (buf) => {
          if (!this.entries.has(key)) return;
          this.sizes.set(key, buf.length);
          this.bytes += buf.length;
          this.evict();
        },
        () => this.entries.delete(key),
      );
    }
    return entry;
  }

  private evict(): void {
    for (const key of this.entries.keys()) {
      if (this.bytes <= this.maxBytes) break;
      const n = this.sizes.get(key);
      if (n === undefined) continue; // still rendering
      this.entries.delete(key);
      this.sizes.delete(key);
      this.bytes -= n;
    }
  }
}

async function render(path: string, side: number): Promise<Buffer> {
  try {
    return await sharp(path).rotate().resize({ width: side, height: side, fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 86, mozjpeg: true }).toBuffer();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') throw err;
    throw new ImageDecodeError(`cannot decode image: ${(err as Error).message}`);
  }
}
