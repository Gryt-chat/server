import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, it } from "node:test";

import express from "express";

import { getSqliteDb, initSqlite } from "../db/sqlite/connection";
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
  dir = mkdtempSync(join(tmpdir(), "gryt-upload-name-"));
  process.env.DATA_DIR = dir;
  process.env.S3_BUCKET = "gryt-test";
  process.env.STORAGE_BACKEND = "filesystem";
  await initSqlite();
  initStorage();
  await createServerConfigIfNotExists();
  const user = await upsertUser("acct-upload-name", "Nora");
  await setServerRole(user.server_user_id, "member");

  const app = express();
  app.use("/api/uploads", uploadsRouter);
  app.use(apiErrorHandler);
  server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", () => resolve()));
  const host = `127.0.0.1:${(server.address() as AddressInfo).port}`;
  base = `http://${host}`;
  const token = generateAccessToken({ serverUserId: user.server_user_id, grytUserId: "acct-upload-name", nickname: "Nora", serverHost: host, tokenVersion: 0 });
  auth = { Authorization: `Bearer ${token}` };
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  rmSync(dir, { recursive: true, force: true });
});

it("keeps a non-ASCII file name as the browser sent it", async () => {
  const form = new FormData();
  form.append("file", new Blob(["hei"], { type: "text/plain" }), "blåbær ø.txt");
  const res = await fetch(`${base}/api/uploads`, { method: "POST", headers: auth, body: form });
  const body = (await res.json()) as { fileId?: string };
  assert.equal(res.status, 201, JSON.stringify(body));
  const row = getSqliteDb().prepare("SELECT original_name FROM files WHERE file_id = ?").get(body.fileId!) as { original_name: string };
  assert.equal(row.original_name, "blåbær ø.txt");
});
