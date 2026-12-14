import { readdir, stat } from 'node:fs/promises';
import { extname, join } from 'node:path';
import sharp from 'sharp';

export const IMAGE_EXTENSIONS = new Set(['.jpg', '.jpeg', '.png', '.webp', '.tif', '.tiff', '.avif', '.gif']);

export const isImageFile = (name: string) => !name.startsWith('.') && IMAGE_EXTENSIONS.has(extname(name).toLowerCase());

/** Code-point order, so the sequence never depends on locale. */
export const sortFilenames = (names: string[]) => [...names].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

/** Image filenames in a flat folder (symlinks followed), sorted deterministically. */
export async function listImages(dir: string): Promise<string[]> {
  const entries = await readdir(dir);
  const files: string[] = [];
  for (const name of entries) {
    if (!isImageFile(name)) continue;
    if ((await stat(join(dir, name))).isFile()) files.push(name);
  }
  return sortFilenames(files);
}

export interface ModelImage {
  data: Buffer;
  mime: string;
  width: number;
  height: number;
}

/**
 * The image as sent to the VLM: EXIF orientation applied, downsized to `maxSide` on the long side
 * (aspect kept, no crop, never enlarged), PNG so no new compression artefacts. Never written back.
 */
export async function prepareForModel(input: string | Buffer, maxSide = 1024): Promise<ModelImage> {
  const { data, info } = await sharp(input)
    .rotate()
    .resize({ width: maxSide, height: maxSide, fit: 'inside', withoutEnlargement: true })
    .png()
    .toBuffer({ resolveWithObject: true });
  return { data, mime: 'image/png', width: info.width, height: info.height };
}

export const dataUrl = (img: ModelImage) => `data:${img.mime};base64,${img.data.toString('base64')}`;
