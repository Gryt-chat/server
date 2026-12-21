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
import { insertMessage } from "../../db/sqlite/messages";
import { createRoleDefinition } from "../../db/sqlite/roleDefinitions";
import { createServerConfigIfNotExists, setServerRole } from "../../db/sqlite/servers";
import { upsertUser } from "../../db/sqlite/users";
import type { Clients } from "../../types";
import { generateAccessToken } from "../../utils/jwt";
import { refreshClientPermissions } from "../utils/standing";
import { registerReportHandlers } from "./reports";
import type { HandlerContext } from "./types";

const HOST = "report-recipients.test:5001";
const GENERAL = "chan-general";

type Seen = { event: string; payload?: unknown }[];
const sockets = new Map<string, { emit: (e: string, p?: unknown) => boolean; disconnect: () => void }>();
const clientsInfo: Clients = {};
const broadcast: Seen = [];
const io = { to: () => ({ emit() {} }), emit(event: string, payload?: unknown) { broadcast.push({ event, payload }); }, sockets: { sockets } };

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
  const socket = { id: clientId, handshake: { headers: { host: HOST }, address: "127.0.0.1" }, emit() { return true; }, join() {}, leave() {}, to: () => ({ emit() {} }), disconnect() {} };
  const ctx = { io, socket, clientId, serverId: "report-recipients-test", clientsInfo, sfuClient: null, getClientIp: () => `10.2.0.${seq}`, clientAddressIsOwn: () => true } as unknown as HandlerContext;
  return {
    serverUserId: user.server_user_id,
    accessToken: generateAccessToken({ grytUserId, serverUserId: user.server_user_id, nickname: name, serverHost: HOST, tokenVersion: 0 }),
    handlers: registerReportHandlers(ctx),
    seen: (event: string) => seen.filter((e) => e.event === event).map((e) => e.payload),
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
  dir = mkdtempSync(join(tmpdir(), "gryt-report-recipients-"));
  process.env.DATA_DIR = dir;
  await initSqlite();
  await createServerConfigIfNotExists();
  await upsertServerChannel({ channelId: GENERAL, name: "general", type: "text" });
  kari = await connect("kari", MEMBER, 10);
  nils = await connect("nils", MEMBER, 10);
  eli = await connect("eli", MEMBER, 10);
  mod = await connect("mod", [...MEMBER, "view_reports", "manage_reports", "ban_members"], 50);
  dm = (await openDirectConversation(kari.serverUserId, nils.serverUserId)).conversation_id;
});

after(() => {
  delete process.env.DATA_DIR;
  rmSync(dir, { recursive: true, force: true });
});

describe("resolving a report tells only the conversation's readers", () => {
  it("sends a DM deletion to the DM's members, not to everyone", async () => {
    const m = await post(dm, nils.serverUserId, "rude");
    await kari.handlers["chat:report"]({ accessToken: kari.accessToken, conversationId: dm, messageId: m.message_id });
    await mod.handlers["reports:resolve"]({ accessToken: mod.accessToken, messageId: m.message_id, conversationId: dm, action: "delete" });
    assert.equal(kari.seen("chat:deleted").length, 1);
    assert.deepEqual(eli.seen("chat:deleted"), []);
    assert.deepEqual(broadcast, []);
  });

  it("lists to each socket only the conversations it can read when purging", async () => {
    await post(GENERAL, nils.serverUserId, "spam");
    const m = await post(dm, nils.serverUserId, "spam in a dm");
    await mod.handlers["reports:resolve"]({ accessToken: mod.accessToken, messageId: m.message_id, conversationId: dm, action: "delete_all_and_ban", senderServerUserId: nils.serverUserId });
    assert.deepEqual(broadcast, []);
    assert.deepEqual(eli.seen("chat:purge_user"), [{ sender_server_user_id: nils.serverUserId, affected_conversations: [GENERAL] }]);
    assert.deepEqual((kari.seen("chat:purge_user")[0] as { affected_conversations: string[] }).affected_conversations.sort(), [GENERAL, dm].sort());
    assert.ok(!eli.seen("chat:deleted").some((d) => (d as { conversation_id: string }).conversation_id === dm));
  });
});
