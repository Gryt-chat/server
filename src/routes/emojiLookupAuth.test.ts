import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, it } from "node:test";

import express from "express";

import { initSqlite } from "../db/sqlite/connection";
import { createServerConfigIfNotExists, setServerOwner, setServerRole } from "../db/sqlite/servers";
import { upsertUser } from "../db/sqlite/users";
import { generateAccessToken } from "../utils/jwt";
import { emojisRouter } from "./emojis";

const LOOKUPS = [
  "/bttv/file/0123456789abcdef01234567",
  "/bttv/emote/0123456789abcdef01234567",
  "/bttv/user/0123456789abcdef01234567",
  "/bttv/twitch/somechannel",
  "/emojigg/user/someone",
  "/emojigg/pack/some-pack",
  "/emojigg/emoji/some-emoji",
  "/emojigg/file?url=https%3A%2F%2Fcdn3.emoji.gg%2Femojis%2F1-a.png",
];

let dir: string;
let server: Server;
let base = "";
let member: Record<string, string> = {};
let owner: Record<string, string> = {};
const outbound: string[] = [];
const signals: (AbortSignal | null | undefined)[] = [];
const realFetch = globalThis.fetch;

before(async () => {
  dir = mkdtempSync(join(tmpdir(), "gryt-emoji-lookup-"));
  process.env.DATA_DIR = dir;
  await initSqlite();
  await createServerConfigIfNotExists();
  const user = await upsertUser("acct-emoji-member", "Nora");
  await setServerRole(user.server_user_id, "member");
  const boss = await upsertUser("acct-emoji-owner", "Kari");
  await setServerOwner("acct-emoji-owner");
  await setServerRole(boss.server_user_id, "owner");

  const app = express();
  app.use("/api/emojis", emojisRouter);
  server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", () => resolve()));
  const host = `127.0.0.1:${(server.address() as AddressInfo).port}`;
  base = `http://${host}`;
  owner = { Authorization: `Bearer ${generateAccessToken({ serverUserId: boss.server_user_id, grytUserId: "acct-emoji-owner", nickname: "Kari", serverHost: host, tokenVersion: 0 })}` };
  member = { Authorization: `Bearer ${generateAccessToken({ serverUserId: user.server_user_id, grytUserId: "acct-emoji-member", nickname: "Nora", serverHost: host, tokenVersion: 0 })}` };

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.startsWith(base)) return realFetch(input, init);
    outbound.push(url);
    signals.push(init?.signal);
    return new Response("nope", { status: 404 });
  }) as typeof fetch;
});

after(async () => {
  globalThis.fetch = realFetch;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  rmSync(dir, { recursive: true, force: true });
});

it("refuses the import lookups without a sign-in, before fetching anything", async () => {
  for (const path of LOOKUPS) {
    const res = await fetch(`${base}/api/emojis${path}`);
    assert.equal(res.status, 401, path);
  }
  assert.deepEqual(outbound, []);
});

it("refuses them to a member without manage_emojis", async () => {
  for (const path of LOOKUPS) {
    const res = await fetch(`${base}/api/emojis${path}`, { headers: member });
    assert.equal(res.status, 403, path);
  }
  assert.deepEqual(outbound, []);
});

it("lets someone with manage_emojis through, with a timeout on the outbound call", async () => {
  outbound.length = 0;
  signals.length = 0;
  await fetch(`${base}/api/emojis/emojigg/pack/some-pack`, { headers: owner });
  assert.equal(outbound.length, 1);
  assert.ok(signals[0] instanceof AbortSignal);
});
