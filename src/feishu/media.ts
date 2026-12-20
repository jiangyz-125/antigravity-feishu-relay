import { randomUUID } from "node:crypto";
import { chmod, mkdir, open, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { addAbortSignal, type Readable } from "node:stream";
import type { ImageAttachment } from "../types.js";

export const MAX_IMAGE_BYTES = 15 * 1024 * 1024;
export const MAX_UPLOAD_IMAGE_BYTES = 10 * 1024 * 1024;

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const JPEG_MAGIC = Buffer.from([0xff, 0xd8, 0xff]);
const GIF_MAGIC = Buffer.from("GIF8");
const RIFF_MAGIC = Buffer.from("RIFF");
const WEBP_MAGIC = Buffer.from("WEBP");

export function detectImageFormat(data: Buffer): [mimeType: string, extension: string] | undefined {
  if (data.length >= PNG_MAGIC.length && data.subarray(0, PNG_MAGIC.length).equals(PNG_MAGIC)) {
    return ["image/png", "png"];
  }
  if (data.length >= JPEG_MAGIC.length && data.subarray(0, JPEG_MAGIC.length).equals(JPEG_MAGIC)) {
    return ["image/jpeg", "jpg"];
  }
  if (data.length >= 4 && data.subarray(0, 4).equals(GIF_MAGIC)) {
    return ["image/gif", "gif"];
  }
  if (data.length >= 12 && data.subarray(0, 4).equals(RIFF_MAGIC) && data.subarray(8, 12).equals(WEBP_MAGIC)) {
    return ["image/webp", "webp"];
  }
  return undefined;
}

export interface LocalImageFileMeta {
  size: number;
  mtimeMs: number;
  mimeType: string;
  extension: string;
}

export async function inspectLocalImageFile(
  filePath: string,
  maxBytes = MAX_UPLOAD_IMAGE_BYTES,
): Promise<LocalImageFileMeta | undefined> {
  try {
    const info = await stat(filePath);
    if (!info.isFile() || info.size <= 0 || info.size > maxBytes) {
      return undefined;
    }
    const fh = await open(filePath, "r");
    try {
      const header = Buffer.alloc(16);
      const { bytesRead } = await fh.read(header, 0, header.length, 0);
      const format = detectImageFormat(header.subarray(0, bytesRead));
      if (!format) return undefined;
      return {
        size: info.size,
        mtimeMs: info.mtimeMs,
        mimeType: format[0],
        extension: format[1],
      };
    } finally {
      await fh.close();
    }
  } catch {
    return undefined;
  }
}

export async function saveImage(
  stream: Readable,
  destDir: string,
  messageId: string,
  index: number,
  imageKey: string,
  timeoutMs = 15_000,
): Promise<ImageAttachment | undefined> {
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    for await (const chunk of addAbortSignal(AbortSignal.timeout(timeoutMs), stream)) {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += bytes.length;
      if (size > MAX_IMAGE_BYTES) return undefined;
      chunks.push(bytes);
    }
  } finally {
    stream.destroy();
  }

  const data = Buffer.concat(chunks, size);
  const format = detectImageFormat(data);
  if (!format) return undefined;

  const [mimeType, extension] = format;
  await mkdir(destDir, { recursive: true, mode: 0o700 });
  await chmod(destDir, 0o700);

  const filePath = join(destDir, `${messageId}_${index}.${extension}`);
  const tempPath = join(destDir, `.${randomUUID()}.part`);
  try {
    await writeFile(tempPath, data, { flag: "wx", mode: 0o600 });
    await chmod(tempPath, 0o600);
    await rename(tempPath, filePath);
    await chmod(filePath, 0o600);
  } finally {
    await rm(tempPath, { force: true }).catch(() => undefined);
  }

  return { path: filePath, mimeType, imageKey };
}
