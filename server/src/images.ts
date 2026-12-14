import { readdir, stat } from 'node:fs/promises';
import { extname, join } from 'node:path';
import sharp from 'sharp';

export const IMAGE_EXTENSIONS = new Set(['.jpg', '.jpeg', '.png', '.webp', '.tif', '.tiff', '.avif', '.gif']);

export const isImageFile = (name: string) => !name.startsWith('.') && IMAGE_EXTENSIONS.has(extname(name).toLowerCase());

/** Code-point order, so the sequence never depends on locale. */
export const sortFilenames = (names: string[]) => [...names].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

/**
 * Image filenames in a flat folder (symlinks followed), sorted deterministically. `skipped` lists
 * the other visible entries (non-image files, subfolders) so the caller can report them.
 */
export async function listImages(dir: string): Promise<{ images: string[]; skipped: string[] }> {
  const images: string[] = [];
  const skipped: string[] = [];
  for (const name of await readdir(dir)) {
    if (name.startsWith('.')) continue;
    if (isImageFile(name) && (await stat(join(dir, name))).isFile()) images.push(name);
    else skipped.push(name);
  }
  return { images: sortFilenames(images), skipped: sortFilenames(skipped) };
}

/** Pixel size as displayed, i.e. after EXIF orientation. */
export async function orientedSize(path: string): Promise<{ width: number; height: number }> {
  const md = await sharp(path).metadata();
  const { width, height } = md.autoOrient ?? md;
  if (!width || !height) throw new Error('cannot read image size');
  return { width, height };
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
