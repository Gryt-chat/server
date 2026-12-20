import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, it } from "node:test";

import express from "express";
import type { Server as IoServer } from "socket.io";

import { initSqlite } from "../db/sqlite/connection";
import { createServerConfigIfNotExists, setServerOwner } from "../db/sqlite/servers";
import { upsertUser } from "../db/sqlite/users";
import { setSocketRefs } from "../socket/utils/server";
import { initStorage } from "../storage";
import type { Clients } from "../types";
import { apiErrorHandler } from "../utils/httpErrors";
import { generateAccessToken } from "../utils/jwt";
import { serverRouter } from "./server";

let dir: string;
let server: Server;
let base = "";
let auth: Record<string, string> = {};
const infos: string[] = [];

before(async () => {
  dir = mkdtempSync(join(tmpdir(), "gryt-svg-icon-"));
  process.env.DATA_DIR = dir;
  process.env.S3_BUCKET = "gryt-test";
  process.env.STORAGE_BACKEND = "filesystem";
  await initSqlite();
  initStorage();
  await createServerConfigIfNotExists();
  const owner = await upsertUser("acct-icon-owner", "Owner");
  await setServerOwner("acct-icon-owner");

  const watcher = { id: "watcher", emit(event: string) { infos.push(event); return true; } };
  const io = { sockets: { sockets: new Map([["watcher", watcher]]) }, to: () => ({ emit() {} }), emit() {} };
  setSocketRefs(io as never as IoServer, "svg-icon-test", {} as Clients);

  const app = express();
  app.use("/api/server", serverRouter);
  app.use(apiErrorHandler);
  server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", () => resolve()));
  const host = `127.0.0.1:${(server.address() as AddressInfo).port}`;
  base = `http://${host}`;
  auth = { Authorization: `Bearer ${generateAccessToken({ serverUserId: owner.server_user_id, grytUserId: "acct-icon-owner", nickname: "Owner", serverHost: host, tokenVersion: 0 })}` };
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  rmSync(dir, { recursive: true, force: true });
});

it("tells connected clients when an SVG icon replaces the old one", async () => {
  const form = new FormData();
  form.append("file", new Blob([`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="5" height="5"/></svg>`], { type: "image/svg+xml" }), "icon.svg");
  const res = await fetch(`${base}/api/server/icon`, { method: "POST", headers: auth, body: form });
  assert.equal(res.status, 201, await res.text());
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.ok(infos.includes("server:info"), JSON.stringify(infos));
});
