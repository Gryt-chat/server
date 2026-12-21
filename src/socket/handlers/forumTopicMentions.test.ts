/* eslint-disable @typescript-eslint/no-restricted-types -- records loose socket payloads and fakes the handler context */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";

import { upsertServerChannel } from "../../db/sqlite/channels";
import { initSqlite } from "../../db/sqlite/connection";
import { createServerConfigIfNotExists, setServerRole } from "../../db/sqlite/servers";
import { upsertUser } from "../../db/sqlite/users";
import type { Clients } from "../../types";
import { generateAccessToken } from "../../utils/jwt";
import { refreshClientPermissions } from "../utils/standing";
import { registerChatHandlers } from "./chat";
import type { EventHandlerMap, HandlerContext } from "./types";

const HOST = "topic-mentions.test:5001";
const FORUM = "chan-forum";

let dir: string;
let handlers: EventHandlerMap;
let accessToken: string;
const emitted: { event: string; payload?: unknown }[] = [];

before(async () => {
  dir = mkdtempSync(join(tmpdir(), "gryt-topic-mentions-"));
  process.env.DATA_DIR = dir;
  await initSqlite();
  await createServerConfigIfNotExists();
  await upsertServerChannel({ channelId: FORUM, name: "help", type: "text", layout: "forum" });
  const m = await upsertUser("account-mia", "Mia");
  await setServerRole(m.server_user_id, "member");

  const clientId = "socket-1";
  const clientsInfo: Clients = { [clientId]: { serverUserId: m.server_user_id, grytUserId: "account-mia", nickname: "Mia" } as Clients[string] };
  await refreshClientPermissions(clientsInfo, clientId);
  const record = { emit(event: string, payload?: unknown) { emitted.push({ event, payload }); return true; } };
  const sockets = new Map([[clientId, record]]);
  const socket = { id: clientId, handshake: { headers: { host: HOST }, address: "127.0.0.1" }, emit: record.emit, join() {}, leave() {}, to: () => ({ emit() {} }) };
  const ctx = { io: { sockets: { sockets }, to: () => ({ emit() {} }) }, socket, clientId, serverId: "topic-mentions-test", clientsInfo, sfuClient: null, getClientIp: () => "10.0.0.1", clientAddressIsOwn: () => true } as unknown as HandlerContext;
  handlers = registerChatHandlers(ctx);
  accessToken = generateAccessToken({ grytUserId: "account-mia", serverUserId: m.server_user_id, nickname: "Mia", serverHost: HOST, tokenVersion: 0 });
});

after(() => {
  delete process.env.DATA_DIR;
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* Windows holds the file */ }
});

describe("a new forum topic's first message", () => {
  it("drops an @everyone link the member may not use", async () => {
    await handlers["forum:topic:create"]({ conversationId: FORUM, title: "Help", text: "[@everyone](mention:everyone) look here", accessToken });
    const created = emitted.find((e) => e.event === "forum:topic:created")?.payload as { root: { text: string } } | undefined;
    assert.ok(created, JSON.stringify(emitted.map((e) => e.event)));
    assert.ok(!created.root.text.includes("(mention:everyone)"), created.root.text);
  });
});
