import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";

import express from "express";

import { initSqlite } from "../db/sqlite/connection";
import { upsertServerChannel } from "../db/sqlite/channels";
import { createPermissionScope, replacePermissionRules, setChannelPermissionScope } from "../db/sqlite/channelScopes";
import { createRoleDefinition } from "../db/sqlite/roleDefinitions";
import { createServerConfigIfNotExists, setServerRole } from "../db/sqlite/servers";
import { upsertUser } from "../db/sqlite/users";
import { resetChannelPermissionCache } from "../services/channelPermissions";
import { generateAccessToken } from "../utils/jwt";
import { webhooksRouter } from "./webhooks";

interface Member { serverUserId: string; grytUserId: string; nickname: string }

let dir: string;
let server: Server;
let base = "";
let host = "";
let owner: Member;
let hooker: Member;

async function member(nickname: string, role: string): Promise<Member> {
  const grytUserId = `acct-${nickname}`;
  const user = await upsertUser(grytUserId, nickname);
  await setServerRole(user.server_user_id, role);
  return { serverUserId: user.server_user_id, grytUserId, nickname };
}

async function call(who: Member, method: string, path: string, body?: unknown) {
  const token = generateAccessToken({ ...who, serverHost: host, tokenVersion: 0 });
  const res = await fetch(`${base}/api/webhooks${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

before(async () => {
  dir = mkdtempSync(join(tmpdir(), "gryt-webhookgates-"));
  process.env.DATA_DIR = dir;
  await initSqlite();
  await createServerConfigIfNotExists();
  await createRoleDefinition("hooks", { name: "Hooks", rank: 10, permissions: ["read_messages", "send_messages", "manage_webhooks"] });
  owner = await member("boss", "owner");
  hooker = await member("hooks", "hooks");
  await upsertServerChannel({ channelId: "general", name: "General", type: "text" });
  await upsertServerChannel({ channelId: "staff", name: "Staff", type: "text" });
  const hidden = await createPermissionScope({ isTemplate: false });
  await replacePermissionRules(hidden, [{ roleId: "hooks", permission: "read_messages", effect: "deny" }]);
  await setChannelPermissionScope("staff", hidden);
  resetChannelPermissionCache();

  const app = express();
  app.use("/api/webhooks", webhooksRouter);
  server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", () => resolve()));
  host = `127.0.0.1:${(server.address() as AddressInfo).port}`;
  base = `http://${host}`;
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  delete process.env.DATA_DIR;
  rmSync(dir, { recursive: true, force: true });
});

describe("a webhook in a channel the caller can't see", () => {
  it("can't be read, changed or deleted by them", async () => {
    const staff = await call(owner, "POST", "/", { channel_id: "staff", display_name: "Staff" });
    assert.equal(staff.status, 201, JSON.stringify(staff.body));
    const id = staff.body.webhook_id as string;
    assert.equal((await call(hooker, "GET", `/${id}`)).status, 404);
    assert.equal((await call(hooker, "PATCH", `/${id}`, { display_name: "x" })).status, 404);
    assert.equal((await call(hooker, "DELETE", `/${id}`)).status, 404);
    assert.equal((await call(owner, "GET", `/${id}`)).status, 200);
  });

  it("can't be created or moved there by them", async () => {
    assert.equal((await call(hooker, "POST", "/", { channel_id: "staff" })).status, 403);
    const own = await call(hooker, "POST", "/", { channel_id: "general", display_name: "Mine" });
    assert.equal(own.status, 201, JSON.stringify(own.body));
    assert.equal((await call(hooker, "PATCH", `/${own.body.webhook_id as string}`, { channel_id: "staff" })).status, 403);
    assert.equal((await call(hooker, "PATCH", `/${own.body.webhook_id as string}`, { display_name: "Renamed" })).status, 200);
  });
});
