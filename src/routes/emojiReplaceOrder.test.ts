import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, it } from "node:test";

import express from "express";
import sharp from "sharp";

import { initSqlite } from "../db/sqlite/connection";
import { getEmoji } from "../db/sqlite/emojis";
import { createServerConfigIfNotExists, setServerOwner, setServerRole } from "../db/sqlite/servers";
import { upsertUser } from "../db/sqlite/users";
import { getObjectAsBuffer, initStorage, uploadsFolder } from "../storage";
import { apiErrorHandler } from "../utils/httpErrors";
import { generateAccessToken } from "../utils/jwt";
import { emojisRouter } from "./emojis";

let dir: string;
let server: Server;
let base = "";
let auth: Record<string, string> = {};

before(async () => {
  dir = mkdtempSync(join(tmpdir(), "gryt-emoji-replace-"));
  process.env.DATA_DIR = dir;
  process.env.S3_BUCKET = "gryt-test";
  process.env.STORAGE_BACKEND = "filesystem";
  await initSqlite();
  initStorage();
  await createServerConfigIfNotExists();
  const user = await upsertUser("acct-emoji-owner", "Nora");
  await setServerOwner("acct-emoji-owner");
  await setServerRole(user.server_user_id, "owner");

  const app = express();
  app.use("/api/emojis", emojisRouter);
  app.use(apiErrorHandler);
  server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", () => resolve()));
  const host = `127.0.0.1:${(server.address() as AddressInfo).port}`;
  base = `http://${host}`;
  auth = { Authorization: `Bearer ${generateAccessToken({ serverUserId: user.server_user_id, grytUserId: "acct-emoji-owner", nickname: "Nora", serverHost: host, tokenVersion: 0 })}` };
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  rmSync(dir, { recursive: true, force: true });
});

async function upload(name: string, body: Uint8Array, type: string) {
  const form = new FormData();
  form.append("name", name);
  form.append("file", new Blob([new Uint8Array(body)], { type }), `${name}.${type.split("/")[1]}`);
  return fetch(`${base}/api/emojis`, { method: "POST", headers: auth, body: form });
}

const stored = async (key: string) => getObjectAsBuffer({ folder: uploadsFolder(), key }).then(() => true, () => false);

it("keeps the old emoji when its replacement fails to process", async () => {
  const png = await sharp({ create: { width: 8, height: 8, channels: 3, background: "#808" } }).png().toBuffer();
  assert.equal((await upload("wave", png, "image/png")).status, 201);
  const before = await getEmoji("wave");
  assert.ok(before && (await stored(before.s3_key)));

  const res = await upload("wave", new TextEncoder().encode("not a picture"), "image/png");
  assert.equal(res.status, 400);
  assert.equal(await stored(before.s3_key), true);
  assert.equal((await getEmoji("wave"))?.s3_key, before.s3_key);
});

it("keeps the file when the replacement lands on the same key", async () => {
  const png = await sharp({ create: { width: 8, height: 8, channels: 3, background: "#088" } }).png().toBuffer();
  assert.equal((await upload("wave", png, "image/png")).status, 201);
  const row = await getEmoji("wave");
  assert.ok(row && (await stored(row.s3_key)));
});

it("removes the old file once a replacement with another format is stored", async () => {
  const old = await getEmoji("wave");
  const gif = await sharp({ create: { width: 8, height: 8, channels: 3, background: "#880" } }).gif().toBuffer();
  assert.equal((await upload("wave", gif, "image/gif")).status, 201);
  const row = await getEmoji("wave");
  assert.ok(old && row && row.s3_key !== old.s3_key);
  assert.equal(await stored(row.s3_key), true);
  assert.equal(await stored(old.s3_key), false);
});
