/* eslint-disable @typescript-eslint/no-restricted-types -- the fake socket and io are cast through unknown; they only have what the voice handlers read */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";

import { initSqlite } from "../../db/sqlite/connection";
import { createServerConfigIfNotExists } from "../../db/sqlite/servers";
import type { Clients } from "../../types";
import { forgetStashedVoiceState, stashedVoiceState, voiceStateOf } from "../utils/voiceStash";
import type { HandlerContext } from "./types";
import { registerVoiceHandlers } from "./voice";

/** A seat counts against VOICE_SEAT_LIMIT, so a socket nobody let into a room must not take one (GRYT-2800). */

let dir: string;
const clientsInfo: Clients = {};
const seats = new Map<string, string>();
const sfuClient = {
  trackUserConnection(roomId: string, userId: string) {
    if (seats.has(userId)) return false;
    seats.set(userId, roomId);
    return true;
  },
  untrackUserConnection(userId: string) {
    seats.delete(userId);
  },
};
const io = { to: () => ({ emit() {} }), emit() {}, sockets: { sockets: new Map() } };

function socketFor(clientId: string, voiceChannelId = "") {
  clientsInfo[clientId] = { serverUserId: "user_a", nickname: "Kari", streamID: "", hasJoinedChannel: false, voiceChannelId, screenShares: [] } as unknown as Clients[string];
  const socket = { id: clientId, rooms: new Set([clientId]), handshake: { headers: { host: "seat.test" }, address: "127.0.0.1" }, emit: () => true, join() {}, leave() {}, to: () => ({ emit() {} }) };
  const ctx = { io, socket, clientId, serverId: "seat-test", clientsInfo, sfuClient, getClientIp: () => "10.3.0.1", clientAddressIsOwn: () => true } as unknown as HandlerContext;
  return registerVoiceHandlers(ctx);
}

before(async () => {
  dir = mkdtempSync(join(tmpdir(), "gryt-seat-"));
  process.env.DATA_DIR = dir;
  await initSqlite();
  await createServerConfigIfNotExists();
});

after(() => {
  forgetStashedVoiceState("user_a");
  delete process.env.DATA_DIR;
  rmSync(dir, { recursive: true, force: true });
});

describe("a voice stream takes a seat", () => {
  it("not from a socket that was never granted a room", () => {
    socketFor("s1")["voice:stream:set"]("stream-1");
    assert.equal(seats.has("user_a"), false, "a socket with no grant took a seat");
    assert.equal(clientsInfo.s1.streamID, "");
  });

  it("from a socket that was granted one", () => {
    socketFor("s2", "lounge")["voice:stream:set"]("stream-1");
    assert.equal(seats.get("user_a"), "user_a:stream-1");
  });

  it("back again when the socket reconnects mid-call and re-sends its stream before asking", () => {
    clientsInfo.s2.hasJoinedChannel = true;
    stashedVoiceState.set("user_a", voiceStateOf(clientsInfo.s2));
    delete clientsInfo.s2;
    seats.clear();

    socketFor("s3")["voice:stream:set"]("stream-1");
    assert.equal(seats.get("user_a"), "user_a:stream-1", "the reconnected socket lost its seat");
    assert.equal(clientsInfo.s3.streamID, "stream-1");
  });
});
