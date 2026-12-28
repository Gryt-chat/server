import consola from "consola";

import {
  addConversationMember,
  createGroupConversation,
  directConversationId,
  getConversation,
  getServerConfig,
  getUserByServerId,
  getUsersByServerIds,
  isConversationMember,
  leaveConversation,
  listConversationMemberIds,
  listConversationsForUser,
  type ConversationSummary,
  MAX_CONVERSATION_MEMBERS,
  purgeOrphanedConversations,
  openDirectConversation,
  setConversationIcon,
  setConversationName,
  setConversationTheme,
  eitherHasBlocked,
} from "../../db";
import { isBotIdentity } from "../../auth/identity";
import { checkRateLimit, type RateLimitRule } from "../../utils/rateLimiter";
import { requireAuth, requirePermission } from "../middleware/auth";
import { fileReadVerdict } from "../../services/fileAccess";
import { CONTACT_REFUSALS, mayMessage, peerOf } from "../utils/contactGate";
import { readDmTheme, storedDmTheme, type DmTheme } from "../../utils/dmTheme";
import { broadcastMemberList, syncAllClients } from "../utils/clients";
import { removeMemberFromVoice } from "../utils/voiceLeave";
import { formatAddedMessage, formatThemeMessage, postConversationSystemMessage } from "../utils/systemMessages";
import type { EventHandlerMap, HandlerContext } from "./types";

/** Opening and listing only. Once a DM exists it goes through the same `chat:*`
    events, gated by `socket/utils/conversationAccess.ts`. */

const RL_OPEN: RateLimitRule = { limit: 10, windowMs: 60_000, scorePerAction: 1, maxScore: 10, scoreDecayMs: 3000 };
// Each add or rename goes out to every member. Leaving isn't limited: leaving again needs a new add.
const RL_GROUP: RateLimitRule = { limit: 20, windowMs: 60_000, scorePerAction: 1, maxScore: 10, scoreDecayMs: 3000 };
const RL_LIST: RateLimitRule = { limit: 20, windowMs: 60_000, scorePerAction: 0.3, maxScore: 8, scoreDecayMs: 2000 };
const RL_HISTORY_ASK: RateLimitRule = { limit: 6, windowMs: 60_000, scorePerAction: 1, maxScore: 6, scoreDecayMs: 10_000 };

export interface ConversationParticipant {
  server_user_id: string;
  nickname: string;
  avatar_file_id: string | null;
  avatar_worn: string | null;
}

export interface DirectConversationView {
  conversation_id: string;
  kind: "dm" | "group";
  /** What a group was named, or null to read it off `members`. Null on a `dm`. */
  name: string | null;
  /** Null means draw one from the name, not "no picture". */
  icon_file_id: string | null;
  /** Null is the default look. Clients still run @gryt/core's parseDmTheme on it. */
  theme: DmTheme | null;
  /** Who last set or cleared it, so a client can say "you" for a change from your other device. */
  theme_changed_by: string | null;
  theme_changed_at: string | null;
  created_at: string;
  last_message_at: string | null;
  /** Everybody but you, in the order the server holds them. */
  members: ConversationParticipant[];
  /** The first of `members`. Redundant, but a client written before groups
      reads it and crashes on `other.nickname` without it. */
  other: ConversationParticipant;
}

/** Outside the handler closure because the chat path needs it too, to un-hide
    a conversation. */
export async function directConversationViews(serverUserId: string): Promise<DirectConversationView[]> {
  return buildViews(await listConversationsForUser(serverUserId));
}

/* One conversation, whether or not it is in that person's list. An empty one is in
   nobody's but its opener's, and asking for it is its own answer. */
export async function conversationViewFor(
  serverUserId: string,
  conversationId: string,
): Promise<DirectConversationView | undefined> {
  const conversation = await getConversation(conversationId);
  if (!conversation) return undefined;

  const memberIds = await listConversationMemberIds(conversationId);
  if (!memberIds.includes(serverUserId)) return undefined;

  const views = await buildViews([
    { ...conversation, other_server_user_ids: memberIds.filter((id) => id !== serverUserId) },
  ]);
  return views[0];
}

async function buildViews(
  conversations: ConversationSummary[],
): Promise<DirectConversationView[]> {
  const otherIds = [...new Set(conversations.flatMap((c) => c.other_server_user_ids))];
  const users = otherIds.length > 0 ? await getUsersByServerIds(otherIds) : new Map();

  const participant = (id: string): ConversationParticipant => {
    const user = users.get(id);
    return {
      server_user_id: id,
      nickname: user?.nickname ?? "Unknown",
      avatar_file_id: user?.avatar_file_id ?? null,
      avatar_worn: user?.avatar_worn ?? null,
    };
  };

  return conversations.flatMap((c) => {
    const members = c.other_server_user_ids.map(participant);
    // Everybody else has left, so there is no name to give it. Left out rather
    // than drawn as a row naming "Unknown".
    if (members.length === 0) return [];
    return [{
      conversation_id: c.conversation_id,
      kind: c.kind,
      name: c.name,
      icon_file_id: c.icon_file_id,
      theme: storedDmTheme(c.theme),
      theme_changed_by: c.theme_changed_by,
      theme_changed_at: c.theme_changed_at ? c.theme_changed_at.toISOString() : null,
      created_at: c.created_at.toISOString(),
      last_message_at: c.last_message_at ? c.last_message_at.toISOString() : null,
      members,
      other: members[0],
    }];
  });
}

/** Tell everybody in a conversation what it looks like to each of them. */
export async function broadcastConversation(
  io: HandlerContext["io"],
  clientsInfo: HandlerContext["clientsInfo"],
  conversationId: string,
  memberIds: string[],
): Promise<void> {
  for (const serverUserId of memberIds) {
    const views = await directConversationViews(serverUserId);
    const view = views.find((v) => v.conversation_id === conversationId);
    if (!view) continue;
    for (const [cid, ci] of Object.entries(clientsInfo)) {
      if (ci.serverUserId !== serverUserId) continue;
      io.sockets.sockets.get(cid)?.emit("dm:opened", view);
    }
  }
}

export function registerDirectMessageHandlers(ctx: HandlerContext): EventHandlerMap {
  const { io, socket, clientId, serverId, clientsInfo, getClientIp } = ctx;

  /** Everybody currently connected as this member — desktop and phone both. */
  function socketIdsFor(serverUserId: string): string[] {
    return Object.entries(clientsInfo)
      .filter(([, ci]) => ci.serverUserId === serverUserId)
      .map(([cid]) => cid);
  }

  const viewsFor = directConversationViews;

  return {
    /** The caller's own side comes from the verified token: naming both ends
        would open a conversation between two other people and join it. */
    'dm:open': async (payload: { accessToken: string; targetServerUserId: string }) => {
      try {
        const ip = getClientIp();
        const rl = checkRateLimit("dm:open", clientsInfo[clientId]?.serverUserId, ip, RL_OPEN);
        if (!rl.allowed) {
          socket.emit("dm:error", { error: "rate_limited", retryAfterMs: rl.retryAfterMs, message: `Too fast. Wait ${Math.ceil((rl.retryAfterMs || 0) / 1000)}s.` });
          return;
        }

        if (!payload || typeof payload.accessToken !== "string" || typeof payload.targetServerUserId !== "string") {
          socket.emit("dm:error", { error: "invalid_payload", message: "Invalid payload" });
          return;
        }

        const auth = await requireAuth(socket, payload, { permission: "send_direct_messages" });
        if (!auth) return;

        const cfg = await getServerConfig().catch(() => null);
        if (cfg && cfg.allow_dms === false) {
          socket.emit("dm:error", { error: "dms_disabled", message: "Direct messages are turned off on this server" });
          return;
        }

        const self = auth.tokenPayload.serverUserId;
        const target = payload.targetServerUserId;

        if (target === self) {
          socket.emit("dm:error", { error: "invalid_target", message: "You cannot open a conversation with yourself" });
          return;
        }

        // Still a member: otherwise the id is whatever the client typed, and the
        // conversation sits in the table and in a list forever.
        const targetUser = await getUserByServerId(target);
        if (!targetUser || !targetUser.is_active) {
          socket.emit("dm:error", { error: "unknown_member", message: "That person is not a member of this server" });
          return;
        }

        if (isBotIdentity(targetUser.gryt_user_id)) {
          socket.emit("dm:error", { error: "invalid_target", message: "You cannot message a bot" });
          return;
        }

        /* Either direction, or the blocked person opens the conversation anyway.
           `unknown_member` on purpose: a client would render the real reason. */
        if (await eitherHasBlocked(auth.tokenPayload.grytUserId, targetUser.gryt_user_id)) {
          socket.emit("dm:error", { error: "unknown_member", message: "That person is not a member of this server" });
          return;
        }

        /* Only a new one: an existing conversation opening is a read, and its
           sends are gated in chat.ts. */
        if (!(await getConversation(directConversationId(self, target))) && !(await mayMessage(self, target))) {
          socket.emit("dm:error", CONTACT_REFUSALS.messages);
          return;
        }

        const conversation = await openDirectConversation(self, target);

        /* The other end only once there is something to tell them about. An empty
           conversation is in nobody's list but its opener's. */
        const audience = conversation.last_message_at ? [self, target] : [self];

        // Each end is told about the other, so neither has to work out which
        // member of the conversation it is looking at.
        for (const serverUserId of audience) {
          const view = await conversationViewFor(serverUserId, conversation.conversation_id);
          if (!view) continue;
          for (const cid of socketIdsFor(serverUserId)) {
            io.sockets.sockets.get(cid)?.emit("dm:opened", view);
          }
        }
      } catch (err) {
        consola.error("dm:open failed", err);
        socket.emit("dm:error", { error: "failed", message: "Could not open the conversation" });
      }
    },

    /** Adding somebody to a one-to-one does not happen: this makes a new id and
        the pair conversation stays as it was. */
    'dm:group:create': async (payload: { accessToken: string; memberIds: string[]; name?: string; iconFileId?: string }) => {
      try {
        const ip = getClientIp();
        const rl = checkRateLimit("dm:group:create", clientsInfo[clientId]?.serverUserId, ip, RL_OPEN);
        if (!rl.allowed) {
          socket.emit("dm:error", { error: "rate_limited", retryAfterMs: rl.retryAfterMs, message: `Too fast. Wait ${Math.ceil((rl.retryAfterMs || 0) / 1000)}s.` });
          return;
        }

        if (!payload || typeof payload.accessToken !== "string" || !Array.isArray(payload.memberIds)) {
          socket.emit("dm:error", { error: "invalid_payload", message: "Invalid payload" });
          return;
        }

        const auth = await requireAuth(socket, payload, { permission: "send_direct_messages" });
        if (!auth) return;
        if (!requirePermission(socket, auth, "create_groups")) return;

        const cfg = await getServerConfig().catch(() => null);
        if (cfg && cfg.allow_dms === false) {
          socket.emit("dm:error", { error: "dms_disabled", message: "Direct messages are turned off on this server" });
          return;
        }

        const self = auth.tokenPayload.serverUserId;
        const targets = [...new Set(payload.memberIds.filter((id) => typeof id === "string" && id !== self))];

        if (targets.length < 2) {
          socket.emit("dm:error", { error: "too_few", message: "A group needs at least two other people" });
          return;
        }
        if (targets.length + 1 > MAX_CONVERSATION_MEMBERS) {
          socket.emit("dm:error", { error: "too_many", message: `A group can hold ${MAX_CONVERSATION_MEMBERS} people` });
          return;
        }

        // Every one of them, checked before anything is written. A group made
        // with one bad id would otherwise exist with a member nobody can see.
        for (const id of targets) {
          const user = await getUserByServerId(id);
          if (!user || !user.is_active) {
            socket.emit("dm:error", { error: "unknown_member", message: "Somebody in that list is not a member of this server" });
            return;
          }
          if (isBotIdentity(user.gryt_user_id)) {
            socket.emit("dm:error", { error: "invalid_target", message: "You cannot add a bot to a group" });
            return;
          }
          // The same rule as `dm:open`, or a group is the way around a block.
          if (await eitherHasBlocked(auth.tokenPayload.grytUserId, user.gryt_user_id)) {
            socket.emit("dm:error", { error: "unknown_member", message: "Somebody in that list is not a member of this server" });
            return;
          }
          if (!(await mayMessage(self, id))) {
            socket.emit("dm:error", {
              ...CONTACT_REFUSALS.messages,
              message: `${user.nickname} isn't taking messages from you on this server.`,
              server_user_id: id,
            });
            return;
          }
        }

        if (typeof payload.iconFileId === "string" && payload.iconFileId
          && (await fileReadVerdict(payload.iconFileId, self, auth.tokenPayload.grytUserId)) !== "allowed") {
          socket.emit("dm:error", { error: "unknown_file", message: "That picture is not available" });
          return;
        }

        const conversation = await createGroupConversation(self, targets);
        if (typeof payload.name === "string" && payload.name.trim()) {
          await setConversationName(conversation.conversation_id, payload.name);
        }
        // Here rather than a follow-up `dm:group:update`, or the group exists
        // briefly wearing the drawn icon it was not meant to have.
        if (typeof payload.iconFileId === "string" && payload.iconFileId) {
          await setConversationIcon(conversation.conversation_id, payload.iconFileId);
        }

        await broadcastConversation(io, clientsInfo, conversation.conversation_id, [self, ...targets]);
      } catch (err) {
        consola.error("dm:group:create failed", err);
        socket.emit("dm:error", { error: "failed", message: "Could not start the group" });
      }
    },

    /** Add somebody to a group you are in. Anybody in it may; there is no owner.
        `create_groups` too, or a group made before it was taken away still grows. */
    'dm:group:add': async (payload: { accessToken: string; conversationId: string; targetServerUserId: string }) => {
      try {
        const rl = checkRateLimit("dm:group:add", clientsInfo[clientId]?.serverUserId, getClientIp(), RL_GROUP);
        if (!rl.allowed) {
          socket.emit("dm:error", { error: "rate_limited", retryAfterMs: rl.retryAfterMs, message: `Too fast. Wait ${Math.ceil((rl.retryAfterMs || 0) / 1000)}s.` });
          return;
        }
        if (!payload || typeof payload.accessToken !== "string" || typeof payload.conversationId !== "string" || typeof payload.targetServerUserId !== "string") {
          socket.emit("dm:error", { error: "invalid_payload", message: "Invalid payload" });
          return;
        }

        const auth = await requireAuth(socket, payload, { permission: "send_direct_messages" });
        if (!auth) return;
        if (!requirePermission(socket, auth, "create_groups")) return;

        const cfg = await getServerConfig().catch(() => null);
        if (cfg && cfg.allow_dms === false) {
          socket.emit("dm:error", { error: "dms_disabled", message: "Direct messages are turned off on this server" });
          return;
        }

        const self = auth.tokenPayload.serverUserId;
        const conversation = await getConversation(payload.conversationId);
        if (!conversation || !(await isConversationMember(payload.conversationId, self))) {
          socket.emit("dm:error", { error: "not_found", message: "No such conversation" });
          return;
        }
        if (conversation.kind !== "group") {
          socket.emit("dm:error", { error: "not_a_group", message: "Start a group to add more people" });
          return;
        }

        const target = await getUserByServerId(payload.targetServerUserId);
        if (!target || !target.is_active || isBotIdentity(target.gryt_user_id)
          || (await eitherHasBlocked(auth.tokenPayload.grytUserId, target.gryt_user_id))) {
          socket.emit("dm:error", { error: "unknown_member", message: "That person is not a member of this server" });
          return;
        }

        if (!(await mayMessage(self, payload.targetServerUserId))) {
          socket.emit("dm:error", { ...CONTACT_REFUSALS.messages, server_user_id: payload.targetServerUserId });
          return;
        }

        const added = await addConversationMember(payload.conversationId, payload.targetServerUserId);
        const memberIds = await listConversationMemberIds(payload.conversationId);
        await broadcastConversation(io, clientsInfo, payload.conversationId, memberIds);
        // Everybody in it sees who added whom, the new member too (GRYT-1753). Not for a repeat add.
        if (added) {
          const by = await getUserByServerId(self);
          await postConversationSystemMessage(io, clientsInfo, payload.conversationId, memberIds, formatAddedMessage(
            { nickname: by?.nickname ?? "Somebody", serverUserId: self },
            { nickname: target.nickname, serverUserId: payload.targetServerUserId },
          ));
        }
      } catch (err) {
        consola.error("dm:group:add failed", err);
        socket.emit("dm:error", { error: "failed", message: err instanceof Error && err.message.includes("at most") ? `A group can hold ${MAX_CONVERSATION_MEMBERS} people` : "Could not add them" });
      }
    },

    /** Not hiding: this drops the membership, so nothing arrives afterwards and
        the history stops being yours to read. */
    'dm:group:leave': async (payload: { accessToken: string; conversationId: string }) => {
      try {
        if (!payload || typeof payload.accessToken !== "string" || typeof payload.conversationId !== "string") {
          socket.emit("dm:error", { error: "invalid_payload", message: "Invalid payload" });
          return;
        }

        const auth = await requireAuth(socket, payload);
        if (!auth) return;

        const self = auth.tokenPayload.serverUserId;
        const conversation = await getConversation(payload.conversationId);
        if (!conversation || !(await isConversationMember(payload.conversationId, self))) {
          socket.emit("dm:error", { error: "not_found", message: "No such conversation" });
          return;
        }
        if (conversation.kind !== "group") {
          socket.emit("dm:error", { error: "not_a_group", message: "Hide a direct message instead of leaving it" });
          return;
        }

        await leaveConversation(payload.conversationId, self);
        if (await removeMemberFromVoice(ctx, self, payload.conversationId)) {
          syncAllClients(io, clientsInfo);
          broadcastMemberList(io, clientsInfo, serverId);
        }

        // The last person out takes the room with them, or it sits in the table
        // holding messages nobody can reach.
        const remaining = await listConversationMemberIds(payload.conversationId);
        if (remaining.length === 0) {
          await purgeOrphanedConversations().catch((e) =>
            consola.warn("purging the empty group failed", e),
          );
        }

        for (const cid of socketIdsFor(self)) {
          io.sockets.sockets.get(cid)?.emit("dm:left", { conversation_id: payload.conversationId });
        }
        await broadcastConversation(io, clientsInfo, payload.conversationId, remaining);
      } catch (err) {
        consola.error("dm:group:leave failed", err);
        socket.emit("dm:error", { error: "failed", message: "Could not leave the group" });
      }
    },

    /** Both are nullable, and both mean back to the drawn one. */
    'dm:group:update': async (payload: { accessToken: string; conversationId: string; name?: string | null; iconFileId?: string | null }) => {
      try {
        const rl = checkRateLimit("dm:group:update", clientsInfo[clientId]?.serverUserId, getClientIp(), RL_GROUP);
        if (!rl.allowed) {
          socket.emit("dm:error", { error: "rate_limited", retryAfterMs: rl.retryAfterMs, message: `Too fast. Wait ${Math.ceil((rl.retryAfterMs || 0) / 1000)}s.` });
          return;
        }
        if (!payload || typeof payload.accessToken !== "string" || typeof payload.conversationId !== "string"
          || (payload.name !== undefined && payload.name !== null && typeof payload.name !== "string")) {
          socket.emit("dm:error", { error: "invalid_payload", message: "Invalid payload" });
          return;
        }

        const auth = await requireAuth(socket, payload, { permission: "send_direct_messages" });
        if (!auth) return;

        const self = auth.tokenPayload.serverUserId;
        const conversation = await getConversation(payload.conversationId);
        if (!conversation || conversation.kind !== "group" || !(await isConversationMember(payload.conversationId, self))) {
          socket.emit("dm:error", { error: "not_found", message: "No such conversation" });
          return;
        }

        // A group picture is shown to every member, so it has to be readable first.
        if (typeof payload.iconFileId === "string" && payload.iconFileId
          && (await fileReadVerdict(payload.iconFileId, self, auth.tokenPayload.grytUserId)) !== "allowed") {
          socket.emit("dm:error", { error: "unknown_file", message: "That picture is not available" });
          return;
        }

        if ("name" in payload) {
          await setConversationName(payload.conversationId, typeof payload.name === "string" ? payload.name : null);
        }
        if ("iconFileId" in payload) {
          await setConversationIcon(
            payload.conversationId,
            typeof payload.iconFileId === "string" && payload.iconFileId ? payload.iconFileId : null,
          );
        }
        await broadcastConversation(
          io,
          clientsInfo,
          payload.conversationId,
          await listConversationMemberIds(payload.conversationId),
        );
      } catch (err) {
        consola.error("dm:group:update failed", err);
        socket.emit("dm:error", { error: "failed", message: "Could not update the group" });
      }
    },

    /** Anyone in it may change it, in a pair or a group. Null goes back to the default. */
    'dm:theme:set': async (payload: { accessToken: string; conversationId: string; theme?: object | null }) => {
      try {
        const rl = checkRateLimit("dm:theme:set", clientsInfo[clientId]?.serverUserId, getClientIp(), RL_OPEN);
        if (!rl.allowed) {
          socket.emit("dm:error", { error: "rate_limited", retryAfterMs: rl.retryAfterMs, message: `Too fast. Wait ${Math.ceil((rl.retryAfterMs || 0) / 1000)}s.` });
          return;
        }

        if (!payload || typeof payload.accessToken !== "string" || typeof payload.conversationId !== "string" || !("theme" in payload)) {
          socket.emit("dm:error", { error: "invalid_payload", message: "Invalid payload" });
          return;
        }
        const theme = payload.theme === null ? null : readDmTheme(payload.theme);
        if (theme === undefined) {
          socket.emit("dm:error", { error: "invalid_theme", message: "That theme can't be used" });
          return;
        }

        const auth = await requireAuth(socket, payload, { permission: "send_direct_messages" });
        if (!auth) return;

        const self = auth.tokenPayload.serverUserId;
        const conversation = await getConversation(payload.conversationId);
        const memberIds = conversation ? await listConversationMemberIds(payload.conversationId) : [];
        if (!conversation || !memberIds.includes(self)) {
          socket.emit("dm:error", { error: "not_found", message: "No such conversation" });
          return;
        }
        // Same gate as a message: the other person sees the change.
        const peer = conversation.kind === "dm" ? peerOf(memberIds, self) : null;
        if (peer && !(await mayMessage(self, peer))) {
          socket.emit("dm:error", CONTACT_REFUSALS.messages);
          return;
        }

        const changed = JSON.stringify(theme) !== JSON.stringify(storedDmTheme(conversation.theme));
        await setConversationTheme(payload.conversationId, theme ? JSON.stringify(theme) : null, self, new Date());
        await broadcastConversation(io, clientsInfo, payload.conversationId, memberIds);
        if (changed) {
          const by = await getUserByServerId(self);
          await postConversationSystemMessage(io, clientsInfo, payload.conversationId, memberIds, formatThemeMessage({ nickname: by?.nickname ?? "Somebody", serverUserId: self }, theme === null));
        }
      } catch (err) {
        consola.error("dm:theme:set failed", err);
        socket.emit("dm:error", { error: "failed", message: "Could not change the theme" });
      }
    },

    /** Every direct message this member is party to, most recent first. Says
        whether the server takes new ones, which a client cannot otherwise know. */
    'dm:list': async (payload: { accessToken: string }) => {
      try {
        const ip = getClientIp();
        const rl = checkRateLimit("dm:list", clientsInfo[clientId]?.serverUserId, ip, RL_LIST);
        if (!rl.allowed) {
          socket.emit("dm:error", { error: "rate_limited", retryAfterMs: rl.retryAfterMs, message: `Too fast. Wait ${Math.ceil((rl.retryAfterMs || 0) / 1000)}s.` });
          return;
        }

        if (!payload || typeof payload.accessToken !== "string") {
          socket.emit("dm:error", { error: "invalid_payload", message: "Invalid payload" });
          return;
        }

        const auth = await requireAuth(socket, payload);
        if (!auth) return;

        const cfg = await getServerConfig().catch(() => null);
        socket.emit("dm:list", {
          items: await viewsFor(auth.tokenPayload.serverUserId),
          allow_dms: cfg?.allow_dms !== false,
        });
      } catch (err) {
        consola.error("dm:list failed", err);
        socket.emit("dm:error", { error: "failed", message: "Could not list conversations" });
      }
    },

    /** "Send me your copy": passed to the other members who are connected. The asker sends it again
        when they come online, so nothing is kept here. Their app decides whether to offer it. */
    'dm:history:ask': async (payload: { accessToken: string; conversationId: string; own?: boolean }, ack?: (reply: { ok: boolean }) => void) => {
      const reply = typeof ack === "function" ? ack : () => {};
      try {
        if (!payload || typeof payload.accessToken !== "string" || typeof payload.conversationId !== "string") return reply({ ok: false });
        if (!checkRateLimit("dm:history:ask", clientsInfo[clientId]?.serverUserId, getClientIp(), RL_HISTORY_ASK).allowed) return reply({ ok: false });
        const auth = await requireAuth(socket, payload);
        if (!auth) return reply({ ok: false });
        const asker = auth.tokenPayload.serverUserId;
        if (!(await isConversationMember(payload.conversationId, asker))) return reply({ ok: false });
        let delivered = false;
        // `own`: the asker's other devices, which share its key and answer without asking anyone.
        const targets = payload.own === true ? [asker] : (await listConversationMemberIds(payload.conversationId)).filter((m) => m !== asker);
        for (const member of targets) {
          for (const cid of socketIdsFor(member)) {
            if (cid === clientId) continue;
            io.sockets.sockets.get(cid)?.emit("dm:history:asked", { conversationId: payload.conversationId, from: asker });
            delivered = true;
          }
        }
        reply({ ok: delivered });
      } catch (err) {
        consola.error("dm:history:ask failed", err);
        reply({ ok: false });
      }
    },
  };
}
