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
import { insertMessage } from "../db/sqlite/messages";
import { createRoleDefinition } from "../db/sqlite/roleDefinitions";
import { createServerConfigIfNotExists, setServerRole } from "../db/sqlite/servers";
import { upsertUser } from "../db/sqlite/users";
import { generateAccessToken } from "../utils/jwt";
import { membersRouter } from "./members";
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
  app.use("/api/members", membersRouter);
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

describe("a poll in GET /api/messages", () => {
  it("comes as totals and your own pick, as over the socket", async () => {
    await insertMessage({
      conversation_id: "lounge", sender_server_id: "u-1", text: "Poll: Lunch?", attachments: null, reactions: null,
      poll: { question: "Lunch?", options: ["Pizza", "Sushi"], multi: false, anonymous: true, ends_at: null, allowed_roles: null, votes: { "u-2": [1] } },
    });
    const body = await (await get("lounge")).json() as { items: { kind?: string; poll?: { votes?: Record<string, number[]>; options: { text: string; count: number }[]; mine?: number[] } }[] };
    const shown = body.items.at(-1);
    assert.equal(shown?.kind, "poll");
    assert.deepEqual(shown?.poll?.options, [{ text: "Pizza", count: 0 }, { text: "Sushi", count: 1 }]);
    assert.deepEqual(shown?.poll?.mine, []);
    assert.equal(shown?.poll?.votes, undefined);
  });
});

describe("GET /api/members", () => {
  it("needs view_members, as the member list does", async () => {
    await createRoleDefinition("no-list", { name: "No list", rank: 1, permissions: ["read_messages"] });
    const user = await upsertUser("acct-nora", "Nora");
    await setServerRole(user.server_user_id, "no-list");
    const nora = generateAccessToken({ grytUserId: "acct-nora", serverUserId: user.server_user_id, nickname: "Nora", serverHost: host, tokenVersion: 0 });
    const members = (as: string) => fetch(`http://${host}/api/members`, { headers: { Authorization: `Bearer ${as}` } });

    assert.equal((await members(nora)).status, 403);
    const body = await (await members(token)).json() as { items: { nickname: string }[] };
    assert.deepEqual(body.items.map((m) => m.nickname).sort(), ["Kari", "Nora"]);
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
