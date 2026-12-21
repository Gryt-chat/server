import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";

import express from "express";

import { upsertServerChannel } from "../db/sqlite/channels";
import { initSqlite } from "../db/sqlite/connection";
import { createServerConfigIfNotExists, setServerRole } from "../db/sqlite/servers";
import { upsertUser } from "../db/sqlite/users";
import { generateAccessToken } from "../utils/jwt";
import { messagesRouter, pageLimit } from "./messages";

let dir: string;
let server: Server;
let host = "";
let token = "";

before(async () => {
  dir = mkdtempSync(join(tmpdir(), "gryt-messages-route-"));
  process.env.DATA_DIR = dir;
  await initSqlite();
  await createServerConfigIfNotExists();
  await upsertServerChannel({ channelId: "lounge", name: "lounge", type: "voice", textInVoice: true });
  await upsertServerChannel({ channelId: "quiet", name: "quiet", type: "voice", textInVoice: false });
  const user = await upsertUser("acct-kari", "Kari");
  await setServerRole(user.server_user_id, "owner");

  const app = express();
  app.use("/api/messages", messagesRouter);
  server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", () => resolve()));
  host = `127.0.0.1:${(server.address() as AddressInfo).port}`;
  token = generateAccessToken({ grytUserId: "acct-kari", serverUserId: user.server_user_id, nickname: "Kari", serverHost: host, tokenVersion: 0 });
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  delete process.env.DATA_DIR;
  rmSync(dir, { recursive: true, force: true });
});

const get = (id: string) => fetch(`http://${host}/api/messages/${id}`, { headers: { Authorization: `Bearer ${token}` } });

describe("GET /api/messages in a voice channel", () => {
  it("refuses history when the channel has text off, as the socket does", async () => {
    assert.equal((await get("quiet")).status, 403);
    assert.equal((await get("lounge")).status, 200);
  });
});

describe("REST message page size", () => {
  it("defaults to 50 and caps at 200", () => {
    assert.equal(pageLimit(undefined), 50);
    assert.equal(pageLimit("20"), 20);
    assert.equal(pageLimit("5000"), 200);
  });

  it("never goes below 1, since SQLite reads a negative LIMIT as no limit", () => {
    assert.equal(pageLimit("-1"), 1);
    assert.equal(pageLimit("0"), 1);
    assert.equal(pageLimit("-Infinity"), 1);
  });
});
