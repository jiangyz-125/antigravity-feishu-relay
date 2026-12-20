import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { after, before, describe, it } from "node:test";
import { detectImageFormat, MAX_IMAGE_BYTES, saveImage } from "../src/feishu/media.js";

describe("feishu media downloader", () => {
  let dir = "";

  before(async () => {
    dir = await mkdtemp(join(tmpdir(), "agy-lark-relay-media-"));
  });

  after(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("detects PNG, JPEG, GIF, and WEBP magic bytes", () => {
    assert.deepEqual(detectImageFormat(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00])), ["image/png", "png"]);
    assert.deepEqual(detectImageFormat(Buffer.from([0xff, 0xd8, 0xff, 0xe0])), ["image/jpeg", "jpg"]);
    assert.deepEqual(detectImageFormat(Buffer.from("GIF89a")), ["image/gif", "gif"]);
    assert.deepEqual(detectImageFormat(Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(4), Buffer.from("WEBP")])), ["image/webp", "webp"]);
    assert.equal(detectImageFormat(Buffer.from("not an image")), undefined);
  });

  it("saves valid PNG with 0600 file permissions and 0700 directory permissions", async () => {
    const dest = join(dir, "media");
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xde, 0xad, 0xbe, 0xef]);
    const saved = await saveImage(Readable.from([pngBytes]), dest, "om_test123", 0, "img_key_1", 5000);
    assert.ok(saved);
    assert.equal(saved.mimeType, "image/png");
    assert.equal(saved.imageKey, "img_key_1");
    assert.ok(saved.path.endsWith("om_test123_0.png"));

    const written = await readFile(saved.path);
    assert.deepEqual(written, pngBytes);
    assert.equal((await stat(saved.path)).mode & 0o777, 0o600);
    assert.equal((await stat(dest)).mode & 0o777, 0o700);
  });

  it("rejects non-image payload", async () => {
    const saved = await saveImage(Readable.from([Buffer.from("<html>fake</html>")]), join(dir, "bad"), "om_bad1", 0, "img_bad", 5000);
    assert.equal(saved, undefined);
  });

  it("rejects payload exceeding MAX_IMAGE_BYTES", async () => {
    const oversized = Buffer.alloc(MAX_IMAGE_BYTES + 64, 0);
    oversized.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
    const saved = await saveImage(Readable.from([oversized]), join(dir, "big"), "om_big1", 0, "img_big", 5000);
    assert.equal(saved, undefined);
  });
});
