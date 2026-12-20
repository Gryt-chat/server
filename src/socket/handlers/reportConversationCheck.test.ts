/* eslint-disable @typescript-eslint/no-restricted-types -- records loose socket payloads and fakes the handler context */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";

import type { Permission } from "../../constants/permissions";
import { upsertServerChannel } from "../../db/sqlite/channels";
import { initSqlite } from "../../db/sqlite/connection";
import { openDirectConversation } from "../../db/sqlite/conversations";
import { getMessageById, insertMessage } from "../../db/sqlite/messages";
import { listReports } from "../../db/sqlite/reports";
import { createRoleDefinition } from "../../db/sqlite/roleDefinitions";
import { createServerConfigIfNotExists, setServerRole } from "../../db/sqlite/servers";
import { upsertUser } from "../../db/sqlite/users";
import type { Clients } from "../../types";
import { generateAccessToken } from "../../utils/jwt";
import { refreshClientPermissions } from "../utils/standing";
import { registerReportHandlers } from "./reports";
import type { HandlerContext } from "./types";

const HOST = "report-check.test:5001";
const GENERAL = "chan-general";

type Seen = { event: string; payload?: unknown }[];
const sockets = new Map<string, { emit: (e: string, p?: unknown) => boolean; disconnect: () => void }>();
const clientsInfo: Clients = {};
const io = { to: () => ({ emit() {} }), emit() {}, sockets: { sockets } };

let dir: string;
let seq = 0;

async function connect(name: string, permissions: Permission[], rank: number) {
  seq += 1;
  const clientId = `socket-${seq}`;
  const grytUserId = `account-${name}`;
  await createRoleDefinition(`role-${seq}`, { name: `Role ${seq}`, rank, permissions });
  const user = await upsertUser(grytUserId, name);
  await setServerRole(user.server_user_id, `role-${seq}`);
  const seen: Seen = [];
  sockets.set(clientId, { emit(event, payload) { seen.push({ event, payload }); return true; }, disconnect() {} });
  clientsInfo[clientId] = { serverUserId: user.server_user_id, grytUserId, nickname: name } as Clients[string];
  await refreshClientPermissions(clientsInfo, clientId);
  const socket = { id: clientId, handshake: { headers: { host: HOST }, address: "127.0.0.1" }, emit(event: string, payload?: unknown) { seen.push({ event, payload }); return true; }, join() {}, leave() {}, to: () => ({ emit() {} }), disconnect() {} };
  const ctx = { io, socket, clientId, serverId: "report-check-test", clientsInfo, sfuClient: null, getClientIp: () => `10.2.0.${seq}`, clientAddressIsOwn: () => true } as unknown as HandlerContext;
  return {
    serverUserId: user.server_user_id,
    accessToken: generateAccessToken({ grytUserId, serverUserId: user.server_user_id, nickname: name, serverHost: HOST, tokenVersion: 0 }),
    handlers: registerReportHandlers(ctx),
    seen: (event: string) => seen.filter((e) => e.event === event).map((e) => e.payload),
    errors: () => seen.filter((e) => e.event === "chat:error").map((e) => e.payload),
  };
}

const MEMBER: Permission[] = ["read_messages", "send_messages", "view_members", "report_messages"];
const post = (conversation_id: string, sender_server_id: string, text: string) =>
  insertMessage({ conversation_id, sender_server_id, text, attachments: null, reactions: null } as Parameters<typeof insertMessage>[0]);

let kari: Awaited<ReturnType<typeof connect>>;
let nils: Awaited<ReturnType<typeof connect>>;
let eli: Awaited<ReturnType<typeof connect>>;
let mod: Awaited<ReturnType<typeof connect>>;
let dm: string;

before(async () => {
  dir = mkdtempSync(join(tmpdir(), "gryt-report-check-"));
  process.env.DATA_DIR = dir;
  await initSqlite();
  await createServerConfigIfNotExists();
  await upsertServerChannel({ channelId: GENERAL, name: "general", type: "text" });
  kari = await connect("kari", MEMBER, 10);
  nils = await connect("nils", MEMBER, 10);
  eli = await connect("eli", MEMBER, 10);
  mod = await connect("mod", [...MEMBER, "view_reports", "manage_reports"], 50);
  dm = (await openDirectConversation(kari.serverUserId, nils.serverUserId)).conversation_id;
});

after(() => {
  delete process.env.DATA_DIR;
  rmSync(dir, { recursive: true, force: true });
});

describe("reports and the conversation check", () => {
  it("answers a report on a DM you aren't in like a missing message, and stores nothing", async () => {
    const m = await post(dm, nils.serverUserId, "private words");
    await eli.handlers["chat:report"]({ accessToken: eli.accessToken, conversationId: dm, messageId: m.message_id });
    assert.deepEqual(eli.errors(), ["Message not found"]);
    assert.equal((await listReports("pending")).some((r) => r.message_id === m.message_id), false);
  });

  it("won't delete a message nobody reported", async () => {
    const m = await post(dm, nils.serverUserId, "nothing wrong here");
    await mod.handlers["reports:resolve"]({ accessToken: mod.accessToken, messageId: m.message_id, conversationId: dm, action: "delete" });
    assert.ok(await getMessageById(dm, m.message_id));
  });

  it("still deletes a reported one", async () => {
    const m = await post(dm, nils.serverUserId, "rude");
    await kari.handlers["chat:report"]({ accessToken: kari.accessToken, conversationId: dm, messageId: m.message_id });
    assert.equal(kari.seen("report:submitted").length, 1);
    await mod.handlers["reports:resolve"]({ accessToken: mod.accessToken, messageId: m.message_id, conversationId: dm, action: "delete" });
    assert.equal(await getMessageById(dm, m.message_id), null);
  });
});
