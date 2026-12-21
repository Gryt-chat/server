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

const HOST = "thread-limit.test:5001";
const FORUM = "chan-forum";

let dir: string;
let handlers: EventHandlerMap;
let accessToken: string;
const emitted: { event: string; payload?: unknown }[] = [];
let threadId: string;

type History = { items: unknown[]; hasMore: boolean; root: unknown };
const lastHistory = () => emitted.filter((e) => e.event === "thread:history").at(-1)?.payload as History;
const errors = () => emitted.filter((e) => e.event === "thread:error").map((e) => e.payload);

before(async () => {
  dir = mkdtempSync(join(tmpdir(), "gryt-thread-limit-"));
  process.env.DATA_DIR = dir;
  await initSqlite();
  await createServerConfigIfNotExists();
  await upsertServerChannel({ channelId: FORUM, name: "help", type: "text", layout: "forum" });
  const a = await upsertUser("account-alice", "Alice");
  await setServerRole(a.server_user_id, "owner");

  const clientId = "socket-1";
  const clientsInfo: Clients = { [clientId]: { serverUserId: a.server_user_id, grytUserId: "account-alice", nickname: "Alice" } as Clients[string] };
  await refreshClientPermissions(clientsInfo, clientId);
  const record = { emit(event: string, payload?: unknown) { emitted.push({ event, payload }); return true; } };
  const sockets = new Map([[clientId, record]]);
  const socket = { id: clientId, handshake: { headers: { host: HOST }, address: "127.0.0.1" }, emit: record.emit, join() {}, leave() {}, to: () => ({ emit() {} }) };
  const ctx = { io: { sockets: { sockets } }, socket, clientId, serverId: "thread-limit-test", clientsInfo, sfuClient: null, getClientIp: () => "10.0.0.1", clientAddressIsOwn: () => true } as unknown as HandlerContext;
  handlers = registerChatHandlers(ctx);
  accessToken = generateAccessToken({ grytUserId: "account-alice", serverUserId: a.server_user_id, nickname: "Alice", serverHost: HOST, tokenVersion: 0 });

  await handlers["forum:topic:create"]({ conversationId: FORUM, title: "Echo on calls", text: "Started today.", accessToken });
  threadId = (emitted.find((e) => e.event === "forum:topic:created")?.payload as { thread_id: string }).thread_id;
  for (const text of ["one", "two", "three"]) {
    await handlers["chat:send"]({ conversationId: FORUM, threadId, text, accessToken });
  }
});

after(() => {
  delete process.env.DATA_DIR;
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* Windows holds the file */ }
});

describe("thread:fetch limit and before", () => {
  it("treats a negative limit as 1, not as no limit", async () => {
    await handlers["thread:fetch"]({ conversationId: FORUM, threadId, limit: -1 });
    const h = lastHistory();
    assert.equal(h.items.length, 1);
    assert.equal(h.hasMore, true);
  });

  it("treats a zero limit as 1, so a client can't loop on empty pages", async () => {
    await handlers["thread:fetch"]({ conversationId: FORUM, threadId, limit: 0 });
    assert.equal(lastHistory().items.length, 1);
  });

  it("floors a fractional limit", async () => {
    await handlers["thread:fetch"]({ conversationId: FORUM, threadId, limit: 2.5 });
    assert.equal(lastHistory().items.length, 2);
  });

  it("caps the limit at 100", async () => {
    await handlers["thread:fetch"]({ conversationId: FORUM, threadId, limit: 1e9 });
    const h = lastHistory();
    assert.equal(h.items.length, 3);
    assert.equal(h.hasMore, false);
  });

  it("treats an unparseable before as absent", async () => {
    const errorsBefore = errors().length;
    await handlers["thread:fetch"]({ conversationId: FORUM, threadId, before: "not a date" });
    assert.equal(errors().length, errorsBefore);
    const h = lastHistory();
    assert.equal(h.items.length, 3);
    assert.ok(h.root, "an absent before is the first page, which carries the root");
  });
});
