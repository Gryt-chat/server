import consola from "consola";
import type { Server } from "socket.io";

import { getUserByServerId } from "../../db";
import { mayViewChannel } from "../../services/channelPermissions";
import type { SFUClient } from "../../sfu/client";
import type { Clients } from "../../types";
import { sfuRoomId, voiceRoomName } from "./voiceRooms";
import { forgetStashedVoiceState, stashedVoiceState } from "./voiceStash";

export type VoiceSfu = Pick<SFUClient, "disconnectUser" | "untrackUserConnection" | "getActiveUsers">;

export interface VoiceWorld {
  io: Server;
  clientsInfo: Clients;
  serverId: string;
  sfuClient: VoiceSfu | null;
}

/** Takes a socket out of its call on the server's say, not the client's: the SFU,
    the room and the socket are all told. False when it was not in one. */
export async function removeFromVoice(params: VoiceWorld & { sid: string }): Promise<boolean> {
  const { io, clientsInfo, serverId, sfuClient, sid } = params;
  const ci = clientsInfo[sid];
  if (!ci?.hasJoinedChannel || !ci.voiceChannelId) return false;

  const channelId = ci.voiceChannelId;
  const serverUserId = ci.serverUserId;
  if (sfuClient) {
    await sfuClient
      .disconnectUser(sfuRoomId(serverId, channelId), serverUserId)
      .catch((e) => consola.warn("SFU disconnect on voice removal failed", e));
    sfuClient.untrackUserConnection(serverUserId);
  }

  // Otherwise the next SFU sync puts back somebody who was taken out on purpose.
  forgetStashedVoiceState(serverUserId);

  const roomName = voiceRoomName(serverId, channelId);
  const s = io.sockets.sockets.get(sid);
  const left = { clientId: sid, nickname: ci.nickname, channelId };
  if (s) {
    s.leave(roomName);
    s.to(roomName).emit("voice:peer:left", left);
    s.emit("voice:channel:joined", false);
    s.emit("voice:stream:set", "");
    s.emit("voice:room:leave");
  } else {
    io.to(roomName).emit("voice:peer:left", left);
  }

  ci.hasJoinedChannel = false;
  ci.voiceChannelId = "";
  ci.streamID = "";
  ci.isConnectedToVoice = false;
  ci.cameraEnabled = false;
  ci.cameraStreamID = "";
  ci.screenShareEnabled = false;
  ci.screenShareVideoStreamID = "";
  ci.screenShareAudioStreamID = "";
  ci.screenShares = [];
  return true;
}

/** The channel of a call the SFU still carries for somebody, whether or not a socket of
    theirs is here. A dropped socket leaves its media up. */
export function carriedVoiceChannel(
  { serverId, sfuClient }: Pick<VoiceWorld, "serverId" | "sfuClient">,
  serverUserId: string,
): string | null {
  const held = stashedVoiceState.get(serverUserId)?.voiceChannelId;
  if (held) return held;
  const roomId = sfuClient?.getActiveUsers().get(serverUserId)?.roomId;
  const prefix = sfuRoomId(serverId, "");
  return roomId?.startsWith(prefix) ? roomId.slice(prefix.length) : null;
}

/** Takes a member out of one call, sockets and carried media both. False when they
    were not in it. */
export async function removeMemberFromVoice(
  world: VoiceWorld,
  serverUserId: string,
  channelId: string,
): Promise<boolean> {
  const { io, clientsInfo, serverId, sfuClient } = world;
  let removed = false;
  for (const [sid, ci] of Object.entries(clientsInfo)) {
    if (ci.serverUserId !== serverUserId || ci.voiceChannelId !== channelId) continue;
    if (await removeFromVoice({ ...world, sid })) {
      removed = true;
      continue;
    }
    // Let into the room, but not announced in it yet.
    ci.voiceChannelId = "";
    io.sockets.sockets.get(sid)?.emit("voice:room:leave");
  }

  if (carriedVoiceChannel(world, serverUserId) !== channelId) return removed;
  const held = stashedVoiceState.get(serverUserId);
  await sfuClient
    ?.disconnectUser(sfuRoomId(serverId, channelId), serverUserId)
    .catch((e) => consola.warn("SFU disconnect of a carried call failed", e));
  sfuClient?.untrackUserConnection(serverUserId);
  forgetStashedVoiceState(serverUserId);
  if (held) {
    io.to(voiceRoomName(serverId, channelId)).emit("voice:peer:left", { clientId: "", nickname: held.nickname, channelId });
  }
  return true;
}

/** After a role, rule or channel changed: out of every call in a channel they no longer
    see. True when somebody was, and the lists have to be sent again. */
export async function removeHiddenFromVoice(world: VoiceWorld): Promise<boolean> {
  const inCalls = Object.values(world.clientsInfo)
    .filter((ci) => ci.grytUserId && ci.voiceChannelId)
    .map((ci) => ({ serverUserId: ci.serverUserId, channelId: ci.voiceChannelId, grytUserId: ci.grytUserId }));
  for (const serverUserId of new Set([...stashedVoiceState.keys(), ...(world.sfuClient?.getActiveUsers().keys() ?? [])])) {
    const channelId = carriedVoiceChannel(world, serverUserId);
    // The SFU also lists people talking from Discord, who aren't members.
    const user = channelId ? await getUserByServerId(serverUserId) : null;
    if (channelId && user) inCalls.push({ serverUserId, channelId, grytUserId: user.gryt_user_id });
  }

  let removed = false;
  for (const { serverUserId, channelId, grytUserId } of inCalls) {
    if (await mayViewChannel(channelId, serverUserId, grytUserId)) continue;
    if (await removeMemberFromVoice(world, serverUserId, channelId)) removed = true;
  }
  return removed;
}
