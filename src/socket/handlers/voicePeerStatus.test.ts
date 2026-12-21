/* eslint-disable @typescript-eslint/no-restricted-types -- the fake socket and io are cast through unknown; they only have what the voice handlers read */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";

import { initSqlite } from "../../db/sqlite/connection";
import { createServerConfigIfNotExists } from "../../db/sqlite/servers";
import type { Clients } from "../../types";
import type { EventHandlerMap, HandlerContext } from "./types";
import { registerVoiceHandlers } from "./voice";

let dir: string;
let broadcasts = 0;
const clientsInfo: Clients = {};
const io = {
  to: () => ({ emit: () => { broadcasts += 1; } }),
  emit: () => { broadcasts += 1; },
  sockets: { sockets: new Map() },
};

function member(id: string, channel: string, streamID: string): EventHandlerMap {
  clientsInfo[id] = {
    serverUserId: `user-${id}`, nickname: id, color: "#666666", isMuted: false, isDeafened: false,
    streamID, hasJoinedChannel: channel !== "", voiceChannelId: channel, isConnectedToVoice: false, isAFK: false,
    cameraEnabled: false, cameraStreamID: "", screenShareEnabled: false, screenShareVideoStreamID: "",
    screenShareAudioStreamID: "", isServerMuted: false, isServerDeafened: false,
  } as Clients[string];
  const socket = { id, rooms: new Set([id]), handshake: { headers: { host: "peer.test" }, address: "127.0.0.1" }, emit: () => true, join() {}, leave() {}, to: () => ({ emit() {} }) };
  return registerVoiceHandlers({ io, socket, clientId: id, serverId: "peer-test", clientsInfo, sfuClient: null, getClientIp: () => "10.4.0.1", clientAddressIsOwn: () => true } as unknown as HandlerContext);
}

before(async () => {
  dir = mkdtempSync(join(tmpdir(), "gryt-voice-peer-"));
  process.env.DATA_DIR = dir;
  await initSqlite();
  await createServerConfigIfNotExists();
});

after(() => {
  delete process.env.DATA_DIR;
  rmSync(dir, { recursive: true, force: true });
});

describe("voice peer status reports", () => {
  it("are taken only from someone in the same call, and only when they change something", () => {
    const inCall = member("a", "lounge", "stream-a");
    member("b", "lounge", "stream-b");
    const elsewhere = member("c", "games", "stream-c");
    const outside = member("d", "", "");
    member("e", "", "");

    inCall["voice:peer:connected"]("stream-b");
    assert.equal(clientsInfo.b.isConnectedToVoice, true);
    const after = broadcasts;
    inCall["voice:peer:connected"]("stream-b");
    assert.equal(broadcasts, after, "a repeat changes nothing and sends nothing");

    elsewhere["voice:peer:disconnected"]("stream-b");
    outside["voice:peer:disconnected"]("stream-b");
    assert.equal(clientsInfo.b.isConnectedToVoice, true);

    inCall["voice:peer:connected"]("");
    inCall["voice:peer:connected"]("stream-c");
    assert.equal(clientsInfo.e.isConnectedToVoice, false);
    assert.equal(clientsInfo.c.isConnectedToVoice, false);
    assert.equal(broadcasts, after);

    inCall["voice:peer:disconnected"]("stream-b");
    assert.equal(clientsInfo.b.isConnectedToVoice, false);
  });
});

describe("a stream id over 128 characters", () => {
  it("is ignored by voice:stream:set", () => {
    const handlers = member("f", "lounge", "stream-f");
    handlers["voice:stream:set"]("x".repeat(129));
    assert.equal(clientsInfo.f.streamID, "stream-f");
  });
});
