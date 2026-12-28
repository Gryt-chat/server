import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";

import { initSqlite } from "../../db/sqlite/connection";
import { upsertServerChannel } from "../../db/sqlite/channels";
import { createPermissionScope, replacePermissionRules, setChannelPermissionScope } from "../../db/sqlite/channelScopes";
import { createRoleDefinition } from "../../db/sqlite/roleDefinitions";
import { createServerConfigIfNotExists, setServerRole } from "../../db/sqlite/servers";
import { setUserModerationState, upsertUser } from "../../db/sqlite/users";
import { evictUser } from "../../moderation/evict";
import { announceMute, pushCarriedAudioState } from "../../moderation/timeout";
import { resetChannelPermissionCache } from "../../services/channelPermissions";
import type { Clients } from "../../types";
import { generateAccessToken } from "../../utils/jwt";
import { registerAdminChannelHandlers } from "../handlers/adminChannels";
import type { HandlerContext } from "../handlers/types";
import { registerVoiceHandlers } from "../handlers/voice";
import type { SFUClient } from "../../sfu/client";
import {
  type CapabilitySfu,
  pushVoiceCapabilities,
  pushVoiceCapabilitiesFor,
  setVoiceCapabilityRefs,
} from "./voiceCapabilities";
import { carriedVoiceChannel, removeHiddenFromVoice, removeMemberFromVoice, type VoiceSfu, type VoiceWorld } from "./voiceLeave";
import { stashedVoiceState, voiceStateOf } from "./voiceStash";

/**
 * GRYT-1426. The SFU reads capabilities off the join token, so a permission
 * changed mid-call has to be sent to it again, and only when it moved.
 */

const SERVER = "livecaps";
const CHANNEL = "hangout";
const ROOM = `${SERVER}_${CHANNEL}`;
const HOST = "livecaps.test";

let dir: string;
let scopeId: string;
let member: { serverUserId: string; grytUserId: string };
let owner: { serverUserId: string; grytUserId: string; accessToken: string };
let sent: { roomId: string; userId: string; capabilities: readonly string[] }[];
let clientsInfo: Clients;
let active: Map<string, { roomId: string; userId: string; connectedAt: number }>;
let audio: { roomId: string; muted: boolean; deafened: boolean }[];
let dropped: { roomId: string; userId: string }[];
let sfu: VoiceSfu & CapabilitySfu & Pick<SFUClient, "updateUserAudioState">;
let world: VoiceWorld;

async function deny(...permissions: string[]) {
  await replacePermissionRules(scopeId, permissions.map((permission) => ({ roleId: "member", permission, effect: "deny" })));
  resetChannelPermissionCache();
}

before(async () => {
  dir = mkdtempSync(join(tmpdir(), "gryt-livecaps-"));
  process.env.DATA_DIR = dir;
  await initSqlite();
  await createServerConfigIfNotExists();

  await upsertServerChannel({ channelId: CHANNEL, name: "Hangout", type: "voice" });
  scopeId = await createPermissionScope({ name: "Hangout rules", isTemplate: true });
  await setChannelPermissionScope(CHANNEL, scopeId);

  const user = await upsertUser("account-livecaps-member", "Camera person");
  await setServerRole(user.server_user_id, "member");
  member = { serverUserId: user.server_user_id, grytUserId: "account-livecaps-member" };

  await createRoleDefinition("livecaps-admin", { name: "Admin", rank: 90, permissions: ["manage_channels", "manage_roles", "disconnect_members"] });
  const admin = await upsertUser("account-livecaps-admin", "Admin");
  await setServerRole(admin.server_user_id, "livecaps-admin");
  owner = {
    serverUserId: admin.server_user_id,
    grytUserId: "account-livecaps-admin",
    accessToken: generateAccessToken({
      grytUserId: "account-livecaps-admin",
      serverUserId: admin.server_user_id,
      nickname: "Admin",
      serverHost: HOST,
      tokenVersion: 0,
    }),
  };
});

after(() => {
  setVoiceCapabilityRefs(null);
  delete process.env.DATA_DIR;
  rmSync(dir, { recursive: true, force: true });
});

beforeEach(async () => {
  await deny();
  await setUserModerationState(member.serverUserId, { muted: false });
  sent = [];
  clientsInfo = {
    "sock-member": {
      serverUserId: member.serverUserId,
      grytUserId: member.grytUserId,
      nickname: "Camera person",
      hasJoinedChannel: true,
      voiceChannelId: CHANNEL,
      isMuted: false,
      cameraEnabled: true,
      cameraStreamID: "cam-stream",
      screenShareEnabled: true,
      screenShareVideoStreamID: "screen-v",
      screenShareAudioStreamID: "screen-a",
    } as unknown as Clients[string],
  };
  active = new Map([[member.serverUserId, { roomId: ROOM, userId: member.serverUserId, connectedAt: 0 }]]);
  audio = [];
  dropped = [];
  stashedVoiceState.clear();
  const io = { to: () => ({ emit() {} }), emit() {}, sockets: { sockets: new Map() } };
  sfu = {
    getActiveUsers: () => active,
    async setUserCapabilities(roomId, userId, capabilities) {
      sent.push({ roomId, userId, capabilities });
    },
    async updateUserAudioState(roomId, _userId, muted, deafened) {
      audio.push({ roomId, muted, deafened });
    },
    async disconnectUser(roomId, userId) {
      dropped.push({ roomId, userId });
    },
    untrackUserConnection: (userId) => void active.delete(userId),
  };
  world = { io: io as unknown as HandlerContext["io"], clientsInfo, serverId: SERVER, sfuClient: sfu };
  setVoiceCapabilityRefs({ io: world.io, clientsInfo, serverId: SERVER, sfu });
});

describe("pushing voice capabilities to the SFU", () => {
  it("sends what the member may do in the room they are in", async () => {
    await pushVoiceCapabilities();
    assert.equal(sent.length, 1);
    assert.equal(sent[0].roomId, ROOM, "the SFU's room id, not the channel id");
    assert.equal(sent[0].userId, member.serverUserId);
    assert.deepEqual([...sent[0].capabilities].sort(), ["share_screen", "share_video", "speak", "video_checked"]);
  });

  it("sends nothing to somebody whose answer did not move", async () => {
    await pushVoiceCapabilities();
    await pushVoiceCapabilities();
    assert.equal(sent.length, 1, "a settings or icon change must not re-send every member");
  });

  it("takes share_video away, and turns the camera off in the member list", async () => {
    await pushVoiceCapabilities();
    await deny("share_video");
    await pushVoiceCapabilities();

    assert.equal(sent.length, 2);
    const caps = sent[1].capabilities;
    assert.ok(!caps.includes("share_video"), "the camera must be withdrawn");
    assert.ok(caps.includes("video_checked"), "without the marker the SFU reads a missing capability as allowed");
    assert.ok(caps.includes("share_screen") && caps.includes("speak"), "and only the camera");

    const ci = clientsInfo["sock-member"];
    assert.equal(ci.cameraEnabled, false);
    assert.equal(ci.cameraStreamID, "");
    assert.equal(ci.screenShareEnabled, true, "the share was not taken");
  });

  it("gives share_video back", async () => {
    await deny("share_video");
    await pushVoiceCapabilities();
    await deny();
    await pushVoiceCapabilities();
    assert.ok(sent.at(-1)!.capabilities.includes("share_video"));
  });

  it("takes speak away and records the member as muted", async () => {
    await deny("speak");
    await pushVoiceCapabilities();
    assert.ok(!sent[0].capabilities.includes("speak"));
    assert.equal(clientsInfo["sock-member"].isMuted, true);
  });

  // GRYT-2567: a server mute binds at the SFU, not only in a client that cooperates.
  it("takes speak away while server-muted and gives it back on unmute", async () => {
    const socket = { emit() { return true; } };
    const io = { sockets: { sockets: new Map([["sock-member", socket]]) } };
    const mute = async (muted: boolean) => {
      await setUserModerationState(member.serverUserId, { muted });
      const before = sent.length;
      announceMute({ io: io as never, clientsInfo, sfuClient: null, serverId: SERVER, serverUserId: member.serverUserId, muted, until: null });
      for (let waited = 0; sent.length === before && waited < 2000; waited += 20) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      return sent.at(-1)!;
    };

    const muted = await mute(true);
    assert.equal(muted.roomId, ROOM);
    assert.ok(!muted.capabilities.includes("speak"));
    assert.ok(muted.capabilities.includes("share_video"), "only speak goes");
    assert.equal(clientsInfo["sock-member"].isMuted, false, "the member's own mute is theirs, not the server's");

    assert.ok((await mute(false)).capabilities.includes("speak"));
    assert.equal(clientsInfo["sock-member"].isMuted, false);
  });

  it("takes share_screen away and ends the share in the member list", async () => {
    await deny("share_screen");
    await pushVoiceCapabilities();
    assert.equal(clientsInfo["sock-member"].screenShareEnabled, false);
    assert.equal(clientsInfo["sock-member"].screenShareVideoStreamID, "");
  });

  // The join race: a change after the token was minted but before the peer
  // reached the SFU found nobody there. peer_joined sends it again.
  it("always sends on peer_joined, changed or not", async () => {
    await pushVoiceCapabilities();
    await pushVoiceCapabilitiesFor(ROOM, member.serverUserId);
    assert.equal(sent.length, 2);
  });

  it("leaves the doctor's room of one alone", async () => {
    await deny("speak");
    await pushVoiceCapabilitiesFor(`${SERVER}_doctor:${member.serverUserId}`, member.serverUserId);
    assert.equal(sent.length, 0, "the doctor room always speaks and answers to no channel");
  });

  it("follows a scope change made through the admin handler", async () => {
    // The channel starts on no rules, and the owner points it at a template that denies cameras.
    await setChannelPermissionScope(CHANNEL, null);
    await deny("share_video");
    await pushVoiceCapabilities();
    assert.ok(sent[0].capabilities.includes("share_video"), "no scope yet, so the camera is allowed");
    const socket = {
      id: "sock-admin",
      handshake: { headers: { host: HOST }, address: "127.0.0.1" },
      rooms: new Set<string>(["verifiedClients"]),
      emit() { return true; },
      join() {},
      leave() {},
      to() { return { emit() {} }; },
    };
    clientsInfo["sock-admin"] = { serverUserId: owner.serverUserId, grytUserId: owner.grytUserId, nickname: "Admin" } as unknown as Clients[string];
    const ctx = {
      io: { sockets: { sockets: new Map([["sock-admin", socket]]) }, to: () => ({ emit() {} }), emit() {} },
      socket,
      clientId: "sock-admin",
      serverId: SERVER,
      clientsInfo,
      sfuClient: null,
      getClientIp: () => "127.0.0.1",
      clientAddressIsOwn: () => true,
    } as unknown as HandlerContext;

    await registerAdminChannelHandlers(ctx)["server:channels:scope:set"]({
      accessToken: owner.accessToken,
      channelId: CHANNEL,
      templateId: scopeId,
    });
    // Not pushed here: the handler has to have done it on its own.
    for (let waited = 0; sent.length < 2 && waited < 2000; waited += 20) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }

    assert.equal(sent.length, 2, "the scope change should have pushed once");
    assert.ok(!sent[1].capabilities.includes("share_video"));
  });
});

describe("a member who can no longer see the channel they talk in", () => {
  it("is taken out of the call when a rule or role hides it", async () => {
    await deny("read_messages");
    await pushVoiceCapabilities();
    assert.deepEqual(dropped, [{ roomId: ROOM, userId: member.serverUserId }]);
    assert.equal(clientsInfo["sock-member"].hasJoinedChannel, false);
    assert.equal(clientsInfo["sock-member"].voiceChannelId, "");
    assert.equal(sent.length, 0, "there is no call left to send capabilities for");
  });

  it("stays while they can see it", async () => {
    await deny("speak");
    assert.equal(await removeHiddenFromVoice(world), false);
    assert.deepEqual(dropped, []);
    assert.equal(clientsInfo["sock-member"].voiceChannelId, CHANNEL);
  });

  it("leaves somebody talking from Discord alone", async () => {
    await deny("read_messages");
    delete clientsInfo["sock-member"];
    active = new Map([["discord:1", { roomId: ROOM, userId: "discord:1", connectedAt: 0 }]]);
    assert.equal(await removeHiddenFromVoice(world), false);
    assert.deepEqual(dropped, []);
  });
});

describe("a call the SFU carries after the socket dropped", () => {
  beforeEach(() => {
    stashedVoiceState.set(member.serverUserId, voiceStateOf(clientsInfo["sock-member"]));
    delete clientsInfo["sock-member"];
  });

  it("ends when the channel is hidden from them", async () => {
    await deny("read_messages");
    assert.equal(await removeHiddenFromVoice(world), true);
    assert.deepEqual(dropped, [{ roomId: ROOM, userId: member.serverUserId }]);
    assert.equal(stashedVoiceState.has(member.serverUserId), false);
    assert.equal(active.size, 0);
  });

  it("ends when they are taken out of it, once", async () => {
    assert.equal(carriedVoiceChannel(world, member.serverUserId), CHANNEL);
    assert.equal(await removeMemberFromVoice(world, member.serverUserId, CHANNEL), true);
    assert.equal(await removeMemberFromVoice(world, member.serverUserId, CHANNEL), false);
    assert.equal(dropped.length, 1);
  });

  it("ends on a kick", async () => {
    await evictUser({ ...world, targetServerUserId: member.serverUserId, targetGrytUserId: member.grytUserId, action: "kick" });
    assert.deepEqual(dropped, [{ roomId: ROOM, userId: member.serverUserId }]);
  });

  it("ends when a moderator disconnects them", async () => {
    const answers: string[] = [];
    const socket = {
      id: "sock-admin",
      handshake: { headers: { host: HOST }, address: "127.0.0.1" },
      rooms: new Set<string>(),
      emit(event: string) { answers.push(event); return true; },
    };
    clientsInfo["sock-admin"] = { serverUserId: owner.serverUserId, grytUserId: owner.grytUserId, nickname: "Admin" } as unknown as Clients[string];
    const ctx = { ...world, socket, clientId: "sock-admin", getClientIp: () => "127.0.0.1", clientAddressIsOwn: () => true } as unknown as HandlerContext;
    await registerVoiceHandlers(ctx)["voice:disconnect:user"]({ accessToken: owner.accessToken, targetServerUserId: member.serverUserId });
    assert.deepEqual(dropped, [{ roomId: ROOM, userId: member.serverUserId }]);
    assert.deepEqual(answers, ["voice:disconnect:success"]);
  });

  it("is found by the SFU's list alone after a restart", async () => {
    stashedVoiceState.clear();
    assert.equal(carriedVoiceChannel(world, member.serverUserId), CHANNEL);
    assert.equal(await removeMemberFromVoice(world, member.serverUserId, "another-room"), false);
    assert.deepEqual(dropped, []);
  });

  it("takes a mute and a deafen", async () => {
    await setUserModerationState(member.serverUserId, { muted: true, deafened: true });
    await pushCarriedAudioState({ clientsInfo, sfuClient: sfu as SFUClient, serverId: SERVER, serverUserId: member.serverUserId });
    assert.deepEqual(audio, [{ roomId: ROOM, muted: true, deafened: true }]);
    assert.ok(!sent.at(-1)!.capabilities.includes("speak"));
    await setUserModerationState(member.serverUserId, { muted: false, deafened: false });
  });
});
