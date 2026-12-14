import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";

import express from "express";

import { initSqlite } from "../db/sqlite/connection";
import { createServerConfigIfNotExists, setServerRole, updateServerConfig } from "../db/sqlite/servers";
import { upsertUser } from "../db/sqlite/users";
import { generateFileUrlKey, signFileUrl } from "../utils/fileUrl";
import { createPreviewImages } from "../utils/previewImages";
import { externalEmojiFileId, isExternalEmojiUrl, registerExternalEmojiRoute } from "./externalEmoji";

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
const SRC = "https://other.example/api/emojis/img/kek?v=f1";

let dir: string;
let server: Server;
let base = "";
let host = "";
let reader = { serverUserId: "", grytUserId: "acct-reader", nickname: "reader" };
const fetched: string[] = [];

function signed(src: string, signedFor = src): string {
  const fk = generateFileUrlKey({ ...reader, serverHost: host, tokenVersion: 0, userTokenVersion: 0 });
  const expires = Math.floor(Date.now() / 1000) + 300;
  const s = signFileUrl(Buffer.from(fk.key, "base64url"), externalEmojiFileId(signedFor), false, expires);
  return `${base}/api/emojis/external?${new URLSearchParams({ src, u: fk.user, k: String(fk.until), e: String(expires), s })}`;
}

before(async () => {
  dir = mkdtempSync(join(tmpdir(), "gryt-extemoji-"));
  process.env.DATA_DIR = dir;
  await initSqlite();
  await createServerConfigIfNotExists();
  const user = await upsertUser(reader.grytUserId, "reader");
  await setServerRole(user.server_user_id, "member");
  reader = { ...reader, serverUserId: user.server_user_id };

  const router = express.Router();
  registerExternalEmojiRoute(router, createPreviewImages(async (url) => {
    fetched.push(url);
    return { res: new Response(PNG, { headers: { "content-type": "image/png" } }), finalUrl: url };
  }));
  const app = express();
  app.use("/api/emojis", router);
  server = app.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  const { port } = server.address() as AddressInfo;
  host = `127.0.0.1:${port}`;
  base = `http://${host}`;
});

after(() => {
  server.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("external emoji proxy (GRYT-2715)", () => {
  it("is off until the server allows other servers' emoji", async () => {
    assert.equal((await fetch(signed(SRC))).status, 404);
    assert.deepEqual(fetched, []);
  });

  it("serves the picture to a signed reader, fetched by this server", async () => {
    await updateServerConfig({ externalEmojis: true });
    const res = await fetch(signed(SRC));
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-type"), "image/png");
    assert.equal(res.headers.get("content-security-policy"), "default-src 'none'; sandbox");
    assert.deepEqual(new Uint8Array(await res.arrayBuffer()), PNG);
    assert.deepEqual(fetched, [SRC]);
  });

  it("refuses an unsigned request, a link signed for another URL, and anything but an emoji", async () => {
    assert.equal((await fetch(`${base}/api/emojis/external?src=${encodeURIComponent(SRC)}`)).status, 401);
    assert.equal((await fetch(signed(SRC, "https://other.example/api/emojis/img/other"))).status, 401);
    assert.equal((await fetch(signed("https://other.example/api/uploads/files/abc"))).status, 404);
    assert.deepEqual(fetched, [SRC]);
  });
});

it("only another server's emoji image is proxied", () => {
  assert.equal(isExternalEmojiUrl("https://other.example/api/emojis/img/kek"), true);
  assert.equal(isExternalEmojiUrl("http://other.example:5001/api/emojis/img/kek"), true);
  assert.equal(isExternalEmojiUrl(SRC), true);
  for (const src of [
    "",
    "not a url",
    "ftp://other.example/api/emojis/img/kek",
    "https://other.example/api/emojis/img/kek/more",
    "https://other.example/api/uploads/files/abc",
    "https://other.example/api/emojis/img/kek?x=1",
    "https://user:pass@other.example/api/emojis/img/kek",
    "https://other.example/anything.png",
  ]) assert.equal(isExternalEmojiUrl(src), false, src);
});
