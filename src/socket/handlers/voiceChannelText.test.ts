/* eslint-disable @typescript-eslint/no-restricted-types -- the fake socket and io are cast through unknown; they only have what the chat handlers read */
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


const HOST = "voice-text.test:5001";

interface Party {
  clientId: string;
  serverUserId: string;
  accessToken: string;
  handlers: EventHandlerMap;
  received: (event: string) => unknown[];
}

let dir: string;
const sockets = new Map<string, { emit: (e: string, p?: unknown) => boolean }>();
const clientsInfo: Clients = {};
let alice: Party;
let bob: Party;

async function makeParty(seq: number, grytUserId: string, nickname: string, serverUserId: string): Promise<Party> {
  const clientId = `socket-${seq}`;
  const emitted: { event: string; payload?: unknown }[] = [];

  const record = {
    emit(event: string, payload?: unknown) {
      emitted.push({ event, payload });
      return true;
    },
  };
  sockets.set(clientId, record);

  const socket = {
    id: clientId,
    handshake: { headers: { host: HOST }, address: "127.0.0.1" },
    emit: record.emit,
    join() {},
    leave() {},
    to: () => ({ emit() {} }),
  };

  clientsInfo[clientId] = { serverUserId, grytUserId, nickname } as Clients[string];
  // The cache every admitted socket carries: verifyClient sets it on join, and
  // the recipient gate reads it.
  await refreshClientPermissions(clientsInfo, clientId);

  const ctx = {
    io: { sockets: { sockets } },
    socket,
    clientId,
    serverId: "voice-text-test",
    clientsInfo,
    sfuClient: null,
    getClientIp: () => `10.0.0.${seq}`,
    clientAddressIsOwn: () => true,
  } as unknown as HandlerContext;

  return {
    clientId,
    serverUserId,
    accessToken: generateAccessToken({
      grytUserId,
      serverUserId,
      nickname,
      serverHost: HOST,
      tokenVersion: 0,
    }),
    handlers: registerChatHandlers(ctx),
    received: (event: string) => emitted.filter((e) => e.event === event).map((e) => e.payload),
  };
}

before(async () => {
  dir = mkdtempSync(join(tmpdir(), "gryt-voice-text-"));
  process.env.DATA_DIR = dir;
  await initSqlite();
  await createServerConfigIfNotExists();

  await upsertServerChannel({ channelId: "lounge", name: "lounge", type: "voice", textInVoice: true });
  await upsertServerChannel({ channelId: "quiet", name: "quiet", type: "voice", textInVoice: false });

  const a = await upsertUser("account-alice", "Alice");
  const b = await upsertUser("account-bob", "Bob");
  // Owner both, so nothing here can fail on a missing permission — the point is
  // the delivery path, not the gate.
  await setServerRole(a.server_user_id, "owner");
  await setServerRole(b.server_user_id, "owner");

  alice = await makeParty(1, "account-alice", "Alice", a.server_user_id);
  bob = await makeParty(2, "account-bob", "Bob", b.server_user_id);
  Object.assign(clientsInfo[alice.clientId], { hasJoinedChannel: true, voiceChannelId: "lounge" });
});

after(() => {
  delete process.env.DATA_DIR;
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    // Windows holds the SQLite file open past the test run. Leaving a temp
    // directory behind is not worth failing a suite over.
  }
});

const lastError = (p: Party) => p.received("chat:error").at(-1);

describe("text in a voice channel", () => {
  it("is refused when the channel has it off, even to someone in a call", async () => {
    Object.assign(clientsInfo[alice.clientId], { voiceChannelId: "quiet" });
    await alice.handlers["chat:send"]({ conversationId: "quiet", text: "hi", accessToken: alice.accessToken });
    assert.equal(lastError(alice), "Text chat is disabled in this voice channel");
    await alice.handlers["chat:fetch"]({ conversationId: "quiet", accessToken: alice.accessToken });
    assert.equal(lastError(alice), "Text chat is disabled in this voice channel");
    await alice.handlers["chat:pins"]({ conversationId: "quiet" });
    assert.equal(lastError(alice), "Text chat is disabled in this voice channel");
    await alice.handlers["thread:fetch"]({ conversationId: "quiet", threadId: "t1" });
    assert.equal(alice.received("thread:error").at(-1), "Text chat is disabled in this voice channel");
    Object.assign(clientsInfo[alice.clientId], { voiceChannelId: "lounge" });
  });

  it("is refused to someone who isn't in the call, but they can read it before their join lands", async () => {
    await bob.handlers["chat:send"]({ conversationId: "lounge", text: "hi", accessToken: bob.accessToken });
    assert.equal(lastError(bob), "You must be connected to this voice channel to send messages");
    const errors = bob.received("chat:error").length;
    await bob.handlers["chat:fetch"]({ conversationId: "lounge", accessToken: bob.accessToken });
    assert.equal(bob.received("chat:error").length, errors, "a fetch before the join was refused");
    assert.ok(bob.received("chat:history").length > 0);
  });

  it("reaches only the people in the call", async () => {
    const bobBefore = bob.received("chat:new").length;
    await alice.handlers["chat:send"]({ conversationId: "lounge", text: "in here", accessToken: alice.accessToken });
    assert.equal((alice.received("chat:new").at(-1) as { text?: string } | undefined)?.text, "in here");
    assert.equal(bob.received("chat:new").length, bobBefore, "someone outside the call got the message");

    await alice.handlers["chat:fetch"]({ conversationId: "lounge", accessToken: alice.accessToken });
    assert.ok(alice.received("chat:history").length > 0, "someone in the call couldn't read it");
  });

  it("takes reactions, votes and edits only from people in the call", async () => {
    const message = alice.received("chat:new").at(-1) as { message_id: string };
    const target = { conversationId: "lounge", messageId: message.message_id };
    await bob.handlers["chat:react"]({ ...target, reactionSrc: "👍", accessToken: bob.accessToken });
    assert.equal(lastError(bob), "You must be connected to this voice channel");
    await bob.handlers["poll:vote"]({ ...target, choices: [0], accessToken: bob.accessToken });
    assert.equal(lastError(bob), "You must be connected to this voice channel");

    Object.assign(clientsInfo[alice.clientId], { hasJoinedChannel: false });
    await alice.handlers["chat:edit"]({ ...target, text: "changed", accessToken: alice.accessToken });
    assert.equal(lastError(alice), "You must be connected to this voice channel");
    Object.assign(clientsInfo[alice.clientId], { hasJoinedChannel: true });

    const reactions = alice.received("chat:reaction").length;
    await alice.handlers["chat:react"]({ ...target, reactionSrc: "👍", accessToken: alice.accessToken });
    assert.equal(alice.received("chat:reaction").length, reactions + 1, "someone in the call couldn't react");
  });
});
