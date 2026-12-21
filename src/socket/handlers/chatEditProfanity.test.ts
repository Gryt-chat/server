/* eslint-disable @typescript-eslint/no-restricted-types -- records loose socket payloads and fakes the handler context */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";

import { upsertServerChannel } from "../../db/sqlite/channels";
import { initSqlite } from "../../db/sqlite/connection";
import { getMessageById } from "../../db/sqlite/messages";
import { createServerConfigIfNotExists, setServerRole, updateServerConfig } from "../../db/sqlite/servers";
import { upsertUser } from "../../db/sqlite/users";
import type { Clients } from "../../types";
import { generateAccessToken } from "../../utils/jwt";
import { refreshClientPermissions } from "../utils/standing";
import { registerChatHandlers } from "./chat";
import type { EventHandlerMap, HandlerContext } from "./types";

const HOST = "edit-profanity.test:5001";
const CHANNEL = "chan-general";

let dir: string;
let handlers: EventHandlerMap;
let accessToken: string;
const emitted: { event: string; payload?: unknown }[] = [];

async function sendClean(): Promise<string> {
  await handlers["chat:send"]({ conversationId: CHANNEL, text: "nice weather today", accessToken });
  return (emitted.filter((e) => e.event === "chat:new").at(-1)?.payload as { message_id: string }).message_id;
}

before(async () => {
  dir = mkdtempSync(join(tmpdir(), "gryt-edit-profanity-"));
  process.env.DATA_DIR = dir;
  await initSqlite();
  await createServerConfigIfNotExists();
  await upsertServerChannel({ channelId: CHANNEL, name: "general", type: "text" });
  const a = await upsertUser("account-alice", "Alice");
  await setServerRole(a.server_user_id, "owner");

  const clientId = "socket-1";
  const clientsInfo: Clients = { [clientId]: { serverUserId: a.server_user_id, grytUserId: "account-alice", nickname: "Alice" } as Clients[string] };
  await refreshClientPermissions(clientsInfo, clientId);
  const record = { emit(event: string, payload?: unknown) { emitted.push({ event, payload }); return true; } };
  const sockets = new Map([[clientId, record]]);
  const socket = { id: clientId, handshake: { headers: { host: HOST }, address: "127.0.0.1" }, emit: record.emit, join() {}, leave() {}, to: () => ({ emit() {} }) };
  const ctx = { io: { sockets: { sockets }, to: () => ({ emit() {} }) }, socket, clientId, serverId: "edit-profanity-test", clientsInfo, sfuClient: null, getClientIp: () => "10.0.0.1", clientAddressIsOwn: () => true } as unknown as HandlerContext;
  handlers = registerChatHandlers(ctx);
  accessToken = generateAccessToken({ grytUserId: "account-alice", serverUserId: a.server_user_id, nickname: "Alice", serverHost: HOST, tokenVersion: 0 });
});

after(() => {
  delete process.env.DATA_DIR;
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* Windows holds the file */ }
});

describe("chat:edit runs the profanity filter", () => {
  it("censors an edit the way it censors a send", async () => {
    await updateServerConfig({ profanityMode: "censor", profanityCensorStyle: "asterisks" });
    const messageId = await sendClean();
    await handlers["chat:edit"]({ conversationId: CHANNEL, messageId, text: "this is shit", accessToken });
    assert.equal((await getMessageById(CHANNEL, messageId))?.text, "this is ****");
  });

  it("refuses an edit in block mode and keeps the old text", async () => {
    await updateServerConfig({ profanityMode: "block" });
    const messageId = await sendClean();
    const errorsBefore = emitted.filter((e) => e.event === "chat:error").length;
    await handlers["chat:edit"]({ conversationId: CHANNEL, messageId, text: "this is shit", accessToken });
    const errors = emitted.filter((e) => e.event === "chat:error").slice(errorsBefore).map((e) => e.payload);
    assert.deepEqual(errors, ["Message blocked: contains profanity."]);
    assert.equal((await getMessageById(CHANNEL, messageId))?.text, "nice weather today");
  });
});
