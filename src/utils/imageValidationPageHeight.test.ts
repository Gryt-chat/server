import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";

import { initSqlite } from "../db/sqlite/connection";
import { getFile } from "../db/sqlite/messages";
import { storeAvatarPicture } from "../services/avatarImage";
import { initStorage, uploadsFolder } from "../storage";
import { validateImage } from "./imageValidation";

let dir: string;
before(async () => {
  dir = mkdtempSync(join(tmpdir(), "gryt-page-height-"));
  process.env.DATA_DIR = dir;
  process.env.S3_BUCKET = "gryt-test";
  process.env.STORAGE_BACKEND = "filesystem";
  await initSqlite();
  initStorage();
});
after(() => rmSync(dir, { recursive: true, force: true }));

function animatedGif(frames: number): Buffer {
  const b: number[] = [];
  const push = (...bytes: number[]) => b.push(...bytes);

  push(0x47, 0x49, 0x46, 0x38, 0x39, 0x61); // GIF89a
  push(1, 0, 1, 0, 0xf0, 0, 0); // 1x1, global colour table of 2
  push(0, 0, 0, 255, 255, 255); // black, white

  push(0x21, 0xff, 0x0b);
  for (const ch of "NETSCAPE2.0") push(ch.charCodeAt(0));
  push(0x03, 0x01, 0x00, 0x00, 0x00); // loop forever

  for (let i = 0; i < frames; i++) {
    push(0x21, 0xf9, 0x04, 0x00, 0x02, 0x00, 0x00, 0x00); // 2/100s delay
    push(0x2c, 0, 0, 0, 0, 1, 0, 1, 0, 0x00);
    push(0x02, 0x02, i % 2 ? 0x4c : 0x44, 0x01, 0x00); // LZW: clear, pixel, EOI
  }

  push(0x3b);
  return Buffer.from(b);
}

test("an animation reports one frame's height, not every frame stacked", async () => {
  const result = await validateImage(animatedGif(3), { animated: true });
  assert.ok(result.valid);
  assert.deepEqual({ width: result.width, height: result.height, pages: result.pages }, { width: 1, height: 1, pages: 3 });
});

test("an animated avatar that fits its box is kept, and stored at one frame's size", async () => {
  const stored = await storeAvatarPicture({
    folder: uploadsFolder(),
    bytes: animatedGif(3),
    mime: "image/gif",
    originalName: "wave.gif",
    uploadedBy: "someone",
    maxBytes: 1024 * 1024,
    what: "Avatar",
    box: { width: 2, height: 2, thumbWidth: 1, thumbHeight: 1 },
  });
  assert.ok(stored.ok);
  assert.equal(stored.processing, false);
  const row = await getFile(stored.fileId);
  assert.deepEqual({ width: row?.width, height: row?.height }, { width: 1, height: 1 });
});
