import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, it } from "node:test";

import express from "express";

import { initSqlite } from "../db/sqlite/connection";
import { createServerConfigIfNotExists, setServerRole } from "../db/sqlite/servers";
import { upsertUser } from "../db/sqlite/users";
import { initStorage } from "../storage";
import { apiErrorHandler } from "../utils/httpErrors";
import { generateAccessToken } from "../utils/jwt";
import { uploadsRouter } from "./uploads";

let dir: string;
let server: Server;
let base = "";
let auth: Record<string, string> = {};

before(async () => {
  dir = mkdtempSync(join(tmpdir(), "gryt-upload-field-"));
  process.env.DATA_DIR = dir;
  process.env.S3_BUCKET = "gryt-test";
  process.env.STORAGE_BACKEND = "filesystem";
  await initSqlite();
  initStorage();
  await createServerConfigIfNotExists();
  const user = await upsertUser("acct-upload-field", "Nora");
  await setServerRole(user.server_user_id, "member");

  const app = express();
  app.use("/api/uploads", uploadsRouter);
  app.use(apiErrorHandler);
  server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", () => resolve()));
  const host = `127.0.0.1:${(server.address() as AddressInfo).port}`;
  base = `http://${host}`;
  const token = generateAccessToken({ serverUserId: user.server_user_id, grytUserId: "acct-upload-field", nickname: "Nora", serverHost: host, tokenVersion: 0 });
  auth = { Authorization: `Bearer ${token}` };
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  rmSync(dir, { recursive: true, force: true });
});

it("answers a file under the wrong field name with a 400, not a 500", async () => {
  const form = new FormData();
  form.append("upload", new Blob(["hei"], { type: "text/plain" }), "notes.txt");
  const res = await fetch(`${base}/api/uploads`, { method: "POST", headers: auth, body: form });
  assert.equal(res.status, 400);
  assert.equal(((await res.json()) as { error?: string }).error, "invalid_upload");
});

it("answers two files where one is expected with a 400", async () => {
  const form = new FormData();
  form.append("file", new Blob(["a"], { type: "text/plain" }), "a.txt");
  form.append("file", new Blob(["b"], { type: "text/plain" }), "b.txt");
  const res = await fetch(`${base}/api/uploads`, { method: "POST", headers: auth, body: form });
  assert.equal(res.status, 400);
});
