/* eslint-disable @typescript-eslint/no-restricted-types -- records loose socket payloads and fakes the handler context */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";

import { createBotRegistration, getBotByRegistrationId } from "../../db/sqlite/bots";
import { initSqlite } from "../../db/sqlite/connection";
import { createServerConfigIfNotExists, setServerRole } from "../../db/sqlite/servers";
import { upsertUser } from "../../db/sqlite/users";
import type { Clients } from "../../types";
import { generateAccessToken } from "../../utils/jwt";
import { registerAdminHandlers } from "./admin";
import type { EventHandlerMap, HandlerContext } from "./types";

const HOST = "bot-update.test:5001";

let dir: string;
let token: string;
let handlers: EventHandlerMap;
const emitted: { event: string; payload?: unknown }[] = [];

before(async () => {
  dir = mkdtempSync(join(tmpdir(), "gryt-bot-update-"));
  process.env.DATA_DIR = dir;
  await initSqlite();
  await createServerConfigIfNotExists();
  const owner = await upsertUser("account-owner", "Owner");
  await setServerRole(owner.server_user_id, "owner");
  token = generateAccessToken({ grytUserId: "account-owner", serverUserId: owner.server_user_id, nickname: "Owner", serverHost: HOST, tokenVersion: 0 });
  const socket = { id: "socket-1", handshake: { headers: { host: HOST }, address: "127.0.0.1" }, emit(event: string, payload?: unknown) { emitted.push({ event, payload }); return true; }, join() {}, leave() {}, to: () => ({ emit() {} }) };
  const io = { to: () => ({ emit() {} }), emit() {}, sockets: { sockets: new Map() } };
  handlers = registerAdminHandlers({ io, socket, clientId: "socket-1", serverId: "bot-update-test", clientsInfo: {} as Clients, sfuClient: null, getClientIp: () => "127.0.0.1", clientAddressIsOwn: () => true } as unknown as HandlerContext);
});

after(() => {
  delete process.env.DATA_DIR;
  rmSync(dir, { recursive: true, force: true });
});

describe("server:bots:update", () => {
  it("keeps the bot's permissions when the update only sends a rank", async () => {
    const bot = await createBotRegistration({ nickname: "Helper", grantedPermissions: ["read_messages", "send_messages"], rank: 5, createdByServerUserId: "user-x" });
    await handlers["server:bots:update"]({ accessToken: token, registrationId: bot.registration_id, rank: 10 });
    const after = await getBotByRegistrationId(bot.registration_id);
    assert.equal(after?.rank, 10);
    assert.deepEqual(after?.granted_permissions, ["read_messages", "send_messages"]);
  });

  it("refuses a rank that isn't a number as an invalid payload", async () => {
    const bot = await createBotRegistration({ nickname: "Other", grantedPermissions: ["read_messages"], rank: 5, createdByServerUserId: "user-x" });
    const before = emitted.length;
    await handlers["server:bots:update"]({ accessToken: token, registrationId: bot.registration_id, rank: "high" });
    const errors = emitted.slice(before).filter((e) => e.event === "server:error").map((e) => (e.payload as { error: string }).error);
    assert.deepEqual(errors, ["invalid_payload"]);
    assert.equal((await getBotByRegistrationId(bot.registration_id))?.rank, 5);
  });
});
