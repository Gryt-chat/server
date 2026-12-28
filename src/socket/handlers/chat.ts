import consola from "consola";

import { randomUUID } from "crypto";
import { v5 as uuidv5 } from "uuid";
import type { HandlerContext, EventHandlerMap } from "./types";
import { requireAuth, type AuthResult } from "../middleware/auth";
import type { ChannelPermission } from "../../constants/permissions";
import { isBotIdentity } from "../../auth/identity";
import { applyVote, isStoredPoll, parsePoll, publicPoll, pollFallbackText, POLL_REFUSALS } from "../../polls/poll";
import { getEffectiveStanding, listRoles } from "../../services/permissions";
import { socketIsIdentified, socketMay } from "../utils/standing";
import {
  insertMessage,
  listMessages,
  listMessagesAfter,
  searchMessages,
  listServerChannels,
  getServerChannel,
  type MessageRecord,
  getUserByServerId,
  getUsersByServerIds,
  verifyUserIdentity,
  addReactionToMessage,
  deleteMessage,
  getMessageById,
  setMessagePoll,
  updateMessageText,
  setMessagePinned,
  listPinnedMessages,
  countPinnedMessages,
  getFilesByIds,
  getImageJobStatusForFile,
  getServerConfig,
  getWebhooksByIds,
  discordLinksFor,
  getConversation,
  touchConversation,
  DEFAULT_UPLOAD_MAX_BYTES,
  DEFAULT_MAX_ATTACHMENTS_PER_MESSAGE as MAX_ATTACHMENTS_PER_MESSAGE,
  blockersOfSender,
  blockedServerIdsFor,
  isConversationId,
  getAllRegisteredUsers,
  listRoleDefinitions,
  recordMentions,
  type MentionKind,
  createThread,
  getThread,
  getThreadByRoot,
  bumpThreadOnReply,
  listThreadMessages,
  listThreadsByConversation,
  listThreadsByRootMessageIds,
  countThreadParticipants,
  listThreadParticipants,
  listRecentRepliers,
  setThreadStatus,
  setThreadTags,
  type ThreadRecord,
  loudPushAccounts,
} from "../../db";
import { isQuarantined } from "../../services/quarantineUpload";
import { processProfanity, type CensorStyle, type ProfanityMode } from "../../utils/profanityFilter";
import { checkRateLimit, type RateLimitRule } from "../../utils/rateLimiter";
import { textMuteError, textMuteFor } from "../../moderation/textMute";
import { MESSAGE_MAX_LENGTH, MESSAGE_TOO_LONG, SEALED_MAX_LENGTH } from "../../utils/messageLimits";
import { applyAutoRoles } from "../../services/autoRoles";
import { findMentions, type MentionableMember } from "../../services/mentions";
import { pushNotify } from "../../services/push";
import { messagePreview, previewText } from "../../services/pushPreview";
import { canonicalizeMentions, mentionsAsText, type CanonicalMentions, type MentionRights } from "../../services/mentionSyntax";
import { massMentionAudience } from "../../services/massMentions";
import { mayInChannel, mayViewChannel, visibleChannelIds } from "../../services/channelPermissions";
import { fileReadVerdict } from "../../services/fileAccess";
import { pluginEvents } from "../../plugins";
import { deleteMessageEverywhere } from "../../moderation/deleteMessage";
import { spamFilter, type SpamSend } from "../../moderation/spamFilter";
import { isSpamExempt, spamRefusal, timeOutSpammer } from "../../moderation/spamTimeout";
import { broadcastServerUiUpdate } from "../utils/server";
import { directConversationViews } from "./dm";
import { CONTACT_REFUSALS, mayMessage, peerOf } from "../utils/contactGate";
import {
  DENIAL_RESPONSES,
  resolveConversationAccess,
  type AllowedConversationAccess,
} from "../utils/conversationAccess";
import { inCall, recipientClientIds as recipientsOf, VOICE_TEXT_OFF, voiceText, voiceWriteRefusal } from "../utils/recipients";
import { MAX_ID_LENGTH } from "../utils/screenShares";
import {
  appendCachedMessage,
  dropCachedMessage,
  getMessagesCached,
  replaceCachedMessage,
  sweepMessageCache,
} from "../utils/messageCache";
import { toDiscord } from "../../discord/outbound";
import { DISCORD_SENDER_PREFIX } from "../../import/discord/ids";

const RL_SEND: RateLimitRule = { limit: 20, windowMs: 10_000, banMs: 30_000, scorePerAction: 1, maxScore: 10, scoreDecayMs: 2000 };
const RL_REACT: RateLimitRule = { limit: 60, windowMs: 60_000, scorePerAction: 0.5, maxScore: 15, scoreDecayMs: 3000 };
const RL_DELETE: RateLimitRule = { limit: 30, windowMs: 60_000, scorePerAction: 1, maxScore: 15, scoreDecayMs: 3000 };
/** Pins per conversation. Past this a pin list stops being the short list it's for. */
const MAX_PINS = 50;
const RL_EDIT: RateLimitRule = { limit: 20, windowMs: 60_000, scorePerAction: 1, maxScore: 10, scoreDecayMs: 2000 };
const pollWrites = new Map<string, Promise<unknown>>();
function serialisePollWrite<T>(key: string, work: () => Promise<T>): Promise<T> {
  const run = (pollWrites.get(key) ?? Promise.resolve()).catch(() => {}).then(work);
  pollWrites.set(key, run);
  void run.finally(() => { if (pollWrites.get(key) === run) pollWrites.delete(key); }).catch(() => {});
  return run;
}
const RL_FETCH: RateLimitRule = { limit: 15, windowMs: 10_000, scorePerAction: 0.3, maxScore: 8, scoreDecayMs: 1500 };
// One per keystroke after a short debounce: generous, but not a scraper (GRYT-1738).
const RL_SEARCH: RateLimitRule = { limit: 20, windowMs: 10_000, scorePerAction: 0.4, maxScore: 8, scoreDecayMs: 1500 };

/* The whole users table, read on the way out of every message with an `@`.
   Stale one way only: a very recent joiner is not matched yet. */
const MENTIONABLE_TTL_MS = 30_000;
let mentionableCache: { members: MentionableMember[]; fetchedAt: number } | null = null;

async function getMentionableMembers(): Promise<MentionableMember[]> {
  const now = Date.now();
  if (mentionableCache && now - mentionableCache.fetchedAt < MENTIONABLE_TTL_MS) {
    return mentionableCache.members;
  }
  const members = (await getAllRegisteredUsers()).map((u) => ({
    serverUserId: u.server_user_id,
    nickname: u.nickname,
  }));
  mentionableCache = { members, fetchedAt: now };
  return members;
}

/** Current nicknames for `mentionsAsText`, each member looked up once per request. */
function nicknameLookup(): (serverUserId: string) => Promise<string | null> {
  const seen = new Map<string, Promise<string | null>>();
  return (id) => {
    const known = seen.get(id);
    if (known) return known;
    const next = getUserByServerId(id).then((u) => u?.nickname ?? null, () => null);
    seen.set(id, next);
    return next;
  };
}

/* The wire shape of a thread, the same one thread:created sends, so a client
   that reloads ends up with what a client that watched them arrive has. */
function toThreadSummary(t: ThreadRecord, recentRepliers?: string[]) {
  return {
    answer_message_id: t.answer_message_id,
    ...(recentRepliers ? { recent_repliers: recentRepliers } : {}),
    thread_id: t.thread_id,
    conversation_id: t.conversation_id,
    root_message_id: t.root_message_id,
    title: t.title,
    created_by: t.created_by,
    status: t.status,
    reply_count: t.reply_count,
    locked: t.locked,
    tags: t.tags,
    created_at: t.created_at.toISOString(),
    last_message_at: t.last_message_at.toISOString(),
  };
}

setInterval(() => {
  sweepMessageCache(Date.now());
}, 60_000).unref();

/** Fixed forever: changing it gives every resend a new id, and every resend a second row. */
const NONCE_NAMESPACE = "5a0c5d3e-8f63-4b8e-9d0a-6b1f4c2e7a19";
const NONCE_MAX_LENGTH = 128;

/* A send's id comes from who sent it, where, and its nonce, so a resend names the
   row already written and the key refuses it, across a restart too. GRYT-1453. */
export function messageIdForNonce(senderServerUserId: string, conversationId: string, nonce: string): string {
  return uuidv5(JSON.stringify([senderServerUserId, conversationId, nonce]), NONCE_NAMESPACE);
}

/** SQLite's answer to a second row under a key already taken. */
function isDuplicateKey(err: unknown): boolean {
  const text = err instanceof Error ? `${(err as { code?: string }).code ?? ""} ${err.message}` : String(err);
  return /SQLITE_CONSTRAINT|UNIQUE constraint failed/.test(text);
}

const WEBHOOK_PREFIX = "webhook:";

/** Names, pictures and bot tags, and a poll as `viewer` may see it: never anyone's raw votes. */
async function enrichMessages(messages: MessageRecord[], viewer?: string): Promise<MessageRecord[]> {
  return (await enrichSenders(messages)).map((m) => pollForViewer(m, viewer));
}

/** A message's kind, when it's more than text. An app that doesn't know the kind says it needs
    updating; one from before kinds shows `text`, which is why that isn't marked a fallback. */
type Kinded = MessageRecord & { kind?: "poll" };

export function pollForViewer(m: MessageRecord, viewer?: string): Kinded {
  if (!isStoredPoll(m.poll)) return m;
  const out: Kinded = { ...m, kind: "poll", poll: publicPoll(m.poll, viewer) };
  delete out.text_fallback;
  return out;
}

export async function enrichSenders(messages: MessageRecord[]): Promise<MessageRecord[]> {
  const senderIds = [...new Set(messages.map(m => m.sender_server_id).filter(Boolean))];
  if (senderIds.length === 0) return messages;

  const webhookIds = senderIds
    .filter(id => id.startsWith(WEBHOOK_PREFIX))
    .map(id => id.slice(WEBHOOK_PREFIX.length));
  // A linked Discord person shows as their member; the row keeps its Discord sender, so unlinking undoes it.
  const links = discordLinksFor(senderIds.filter(id => id.startsWith(DISCORD_SENDER_PREFIX)).map(id => id.slice(DISCORD_SENDER_PREFIX.length)));
  const userIds = [...senderIds.filter(id => !id.startsWith(WEBHOOK_PREFIX) && !id.startsWith(DISCORD_SENDER_PREFIX)), ...links.values()];

  const [userMap, webhookMap] = await Promise.all([
    userIds.length > 0 ? getUsersByServerIds(userIds) : Promise.resolve(new Map()),
    webhookIds.length > 0 ? getWebhooksByIds(webhookIds) : Promise.resolve(new Map()),
  ]);

  return messages.map(m => {
    if (m.sender_server_id.startsWith(WEBHOOK_PREFIX)) {
      const whId = m.sender_server_id.slice(WEBHOOK_PREFIX.length);
      const wh = webhookMap.get(whId);
      return {
        ...m,
        sender_nickname: m.sender_display_name ?? m.sender_nickname ?? wh?.display_name ?? "Webhook",
        sender_avatar_file_id: m.sender_avatar_file_id ?? wh?.avatar_file_id ?? undefined,
      };
    }
    // Imported from Discord: the name and picture are on the row, as a webhook's are.
    if (m.sender_server_id.startsWith(DISCORD_SENDER_PREFIX)) {
      const member = links.get(m.sender_server_id.slice(DISCORD_SENDER_PREFIX.length));
      const info = member ? userMap.get(member) : undefined;
      if (member && info) {
        return { ...m, sender_nickname: info.nickname, sender_avatar_file_id: info.avatar_file_id, sender_linked_server_id: member, sender_imported_from: "discord" as const };
      }
      return {
        ...m,
        sender_nickname: m.sender_display_name ?? "Discord user",
        sender_avatar_file_id: m.sender_avatar_file_id ?? undefined,
        sender_imported_from: "discord" as const,
      };
    }
    const info = userMap.get(m.sender_server_id);
    return {
      ...m,
      sender_nickname: info?.nickname ?? "Unknown",
      sender_avatar_file_id: info?.avatar_file_id,
      // On every message, not only the member list: deciding whether a person
      // wrote it should not need a cross-reference to the sidebar.
      sender_is_bot: isBotIdentity(info?.gryt_user_id),
    };
  });
}

export async function enrichAttachments(messages: MessageRecord[]): Promise<MessageRecord[]> {
  const allFileIds = new Set<string>();
  for (const m of messages) {
    if (m.attachments) m.attachments.forEach(id => allFileIds.add(id));
  }
  if (allFileIds.size === 0) return messages;
  const fileMap = await getFilesByIds([...allFileIds]);
  // Only files still in quarantine need their job's status, which is usually none of them.
  const refusedIds = new Set<string>();
  for (const f of fileMap.values()) {
    if (isQuarantined(f.s3_key) && (await getImageJobStatusForFile(f.file_id)) === "error") refusedIds.add(f.file_id);
  }

  const result: MessageRecord[] = [];
  for (const m of messages) {
    if (!m.attachments || m.attachments.length === 0) { result.push(m); continue; }

    const enriched = m.attachments.map(id => {
      const f = fileMap.get(id);
      if (!f) return { file_id: id, mime: null, size: null, original_name: null, width: null, height: null, has_thumbnail: false };
      // Mime stays set so a message with only deleted files isn't pruned as broken.
      if (f.deleted_at) return { file_id: id, deleted: true, mime: f.mime, size: f.size, original_name: f.original_name, width: null, height: null, has_thumbnail: false };
      const inQuarantine = isQuarantined(f.s3_key);
      return {
        ...(inQuarantine ? { processing: !refusedIds.has(f.file_id), refused: refusedIds.has(f.file_id) } : {}),
        file_id: f.file_id,
        mime: f.mime,
        size: f.size,
        original_name: f.original_name,
        width: f.width,
        height: f.height,
        has_thumbnail: !!f.thumbnail_key,
      };
    });

    const hasText = !!m.text?.trim();
    const allMissing = enriched.every(a => a.mime === null);
    if (!hasText && allMissing) {
      deleteMessage(m.conversation_id, m.message_id).catch(err =>
        consola.warn("Auto-pruned empty message with missing attachments", m.message_id, err),
      );
      dropCachedMessage(m.conversation_id, m.message_id);
      continue;
    }

    result.push({ ...m, enriched_attachments: enriched });
  }

  return result;
}


export function registerChatHandlers(ctx: HandlerContext): EventHandlerMap {
  const { io, socket, clientId, serverId, clientsInfo, sfuClient, getClientIp } = ctx;

  /** A reconnect asks for history before `session:restore` has said who it is. That's
      "not yet", and a client told forbidden stops asking (GRYT-1844). */
  function refuseRead(event: "chat:error" | "thread:error" | "forum:error"): void {
    socket.emit(event, socketIsIdentified(clientsInfo, clientId)
      ? { error: "forbidden", message: "You do not have permission to read this channel.", permission: "read_messages" }
      : { error: "unidentified", message: "Still working out who you are — try again in a moment.", retryAfterMs: 2000 });
  }

  /** Who hears about a conversation, minus anybody who blocked the sender.
      Filtered here because a sealed DM cannot be filtered anywhere else. */
  async function deliverableClientIds(
    conversationId: string,
    access: AllowedConversationAccess,
    senderServerUserId: string,
  ): Promise<string[]> {
    const blockers = await blockersOfSender(senderServerUserId);
    const all = await recipientClientIds(conversationId, access);
    if (blockers.size === 0) return all;

    /* The sender keeps their own copy: a message that vanished as it was sent
       would read as a failure to send. */
    return all.filter(
      (cid) =>
        clientsInfo[cid]?.serverUserId === senderServerUserId ||
        !blockers.has(clientsInfo[cid]?.serverUserId ?? ""),
    );
  }

  /* The shared answer, with this connection's two refs already filled in, so
     every call site below reads the way it did before it moved. */
  function recipientClientIds(conversationId: string, access: AllowedConversationAccess): Promise<string[]> {
    return recipientsOf(conversationId, access, clientsInfo);
  }

  /* Emits the refusal itself, on the event the rest of that handler refuses
     on: a thread panel listening for thread:error hears nothing otherwise. */
  async function requireConversationAccess(
    conversationId: string,
    serverUserId: string | null | undefined,
    errorEvent: "chat:error" | "thread:error" | "forum:error" = "chat:error",
    nonce?: string,
  ): Promise<AllowedConversationAccess | null> {
    const access = await resolveConversationAccess(conversationId, serverUserId);
    if (!access.allowed) {
      const { error, message } = DENIAL_RESPONSES[access.reason];
      if (nonce) socket.emit(errorEvent, { error, message }, { nonce });
      else socket.emit(errorEvent, { error, message });
      return null;
    }
    return access;
  }

  /* The channel's answer, which already folds in the server-wide one. A thread
     is in its parent channel, and a DM has no scope and gets the server's. */
  function mayHere(auth: AuthResult, conversationId: string, permission: ChannelPermission): Promise<boolean> {
    return mayInChannel(conversationId, auth.tokenPayload.serverUserId, permission, auth.tokenPayload.grytUserId);
  }

  /* Why nothing new may be written in this DM, or null. Asked on every send and edit, so a
     stricter setting closes a conversation already open. A group is gated when somebody is added. */
  async function dmRefusal(auth: AuthResult, access: AllowedConversationAccess, cfg: Awaited<ReturnType<typeof getServerConfig>>) {
    if (access.kind !== "dm") return null;
    // Switching DMs off hides nothing that is there, so turning it back on has nothing to undo.
    if (cfg?.allow_dms === false) return { error: "dms_disabled", message: "Direct messages are turned off on this server" };
    if (!auth.permissions.has("send_direct_messages")) {
      return {
        error: "forbidden",
        message: "You do not have permission to send direct messages here.",
        permission: "send_direct_messages",
      };
    }
    const peer = access.group ? null : peerOf(access.memberIds, auth.tokenPayload.serverUserId);
    return peer && !(await mayMessage(auth.tokenPayload.serverUserId, peer)) ? CONTACT_REFUSALS.messages : null;
  }

  /* What the sender may ping here. A DM has no channel to reach everybody in,
     so there everything but a user mention goes out as plain text. */
  async function mentionRights(auth: AuthResult, conversationId: string, isDm: boolean, text: string): Promise<MentionRights> {
    const roles = new Map<string, { name: string; mentionable: boolean }>();
    if (text.includes("@")) {
      for (const r of await listRoleDefinitions()) roles.set(r.role_id, { name: r.name, mentionable: r.mentionable });
    }
    const everyone = !isDm && text.includes("@") && (await mayHere(auth, conversationId, "mention_everyone"));
    let channels: { id: string; name: string }[] = [];
    if (!isDm && text.includes("#")) {
      const visible = await visibleChannelIds(auth.tokenPayload.serverUserId, auth.tokenPayload.grytUserId);
      channels = (await listServerChannels())
        .filter((c) => visible.has(c.channel_id))
        .map((c) => ({ id: c.channel_id, name: c.name }));
    }
    return { everyone, roles, channels };
  }

  /* True when the send was dropped and its sender timed out. Before the insert,
     so nothing a spammer sent after tripping it is ever written. */
  async function droppedAsSpam(
    auth: AuthResult,
    user: { server_user_id: string; created_at: Date },
    cfg: Awaited<ReturnType<typeof getServerConfig>>,
    send: SpamSend,
    refuseWith: (error: unknown) => void,
  ): Promise<boolean> {
    if (cfg && cfg.spam_filter_enabled === false) return false;
    if (isSpamExempt({ isOwner: auth.isOwner, permissions: auth.permissions, grytUserId: auth.tokenPayload.grytUserId })) {
      return false;
    }
    const sensitivity = cfg?.spam_filter_sensitivity ?? "normal";
    const verdict = spamFilter.evaluate({ id: user.server_user_id, memberSince: user.created_at }, send, sensitivity);
    if (!verdict.spam) return false;

    const { until } = await timeOutSpammer({
      io,
      clientsInfo,
      sfuClient,
      serverId,
      serverUserId: user.server_user_id,
      verdict,
      sensitivity,
      where: send.kind,
    });
    refuseWith(spamRefusal(until));
    return true;
  }

  /* Who a message names, counting what it tried and was refused: an @everyone
     that went out as plain text is still somebody trying. */
  async function attemptedMentions(text: string, rights: MentionRights | null): Promise<{ users: number; mass: number; roles: number; allowed: boolean }> {
    if (!rights || !text.includes("@")) return { users: 0, mass: 0, roles: 0, allowed: !!rights?.everyone };
    const tried = canonicalizeMentions(text, { ...rights, everyone: true });
    return {
      users: findMentions(tried.forNicknames, await getMentionableMembers()).length,
      mass: (tried.everyone ? 1 : 0) + (tried.here ? 1 : 0),
      roles: tried.roleIds.length,
      allowed: rights.everyone,
    };
  }

  return {
    'chat:send': async (payload: { conversationId: string; accessToken: string; text?: string; sealed?: string; attachments?: string[]; replyToMessageId?: string; threadId?: string; nonce?: string; poll?: unknown }) => {
      /* Names the send refused, or a burst of refusals can only settle the last
         row queued. After the payload, so older clients read it as before. */
      const nonce = typeof payload?.nonce === "string" && payload.nonce && payload.nonce.length <= NONCE_MAX_LENGTH
        ? payload.nonce
        : undefined;
      const refuse = (error: unknown) => (nonce ? socket.emit("chat:error", error, { nonce }) : socket.emit("chat:error", error));
      try {
        const ip = getClientIp();
        const userId = clientsInfo[clientId]?.serverUserId;
        const rl = checkRateLimit("chat:send", userId, ip, RL_SEND);
        if (!rl.allowed) {
          refuse({ error: "rate_limited", retryAfterMs: rl.retryAfterMs, message: `Too fast. Wait ${Math.ceil((rl.retryAfterMs || 0) / 1000)}s.` });
          return;
        }

        if (!payload || typeof payload.conversationId !== "string" || typeof payload.accessToken !== "string") {
          refuse("Invalid payload");
          return;
        }

        const auth = await requireAuth(socket, payload);
        if (!auth) return;

        // A mute covers text as well as voice (GRYT-917).
        const sendMute = await textMuteFor(auth.tokenPayload.serverUserId);
        if (sendMute.muted) {
          refuse(textMuteError(sendMute));
          return;
        }

        const access = await requireConversationAccess(payload.conversationId, auth.tokenPayload.serverUserId, "chat:error", nonce);
        if (!access) return;

        const messageId = nonce ? messageIdForNonce(auth.tokenPayload.serverUserId, payload.conversationId, nonce) : undefined;

        /* A resend of a message already written is echoed with its nonce, so the row
           settles, before any check a second attempt could fail after the first passed. */
        const echoWritten = async (): Promise<boolean> => {
          if (!messageId) return false;
          const written = await getMessageById(payload.conversationId, messageId);
          if (!written) return false;
          const sender = await getUserByServerId(auth.tokenPayload.serverUserId);
          const [again] = await enrichAttachments([
            {
              ...written,
              sender_nickname: sender?.nickname,
              sender_avatar_file_id: sender?.avatar_file_id,
              sender_is_bot: isBotIdentity(sender?.gryt_user_id),
              ...(isStoredPoll(written.poll) ? { kind: "poll", poll: publicPoll(written.poll, auth.tokenPayload.serverUserId) } : {}),
            },
          ]);
          socket.emit("chat:new", { ...again, nonce });
          return true;
        };
        if (await echoWritten()) return;

        // The channel's answer alone, so an allow here opens it for a role that
        // lacks it elsewhere (GRYT-1418). A DM has no scope and gets the server's.
        if (!(await mayHere(auth, payload.conversationId, "send_messages"))) {
          refuse({
            error: "forbidden",
            message: access.kind === "dm"
              ? "You don't have permission to send messages on this server."
              : "This channel is read-only for your role.",
            permission: "send_messages",
          });
          return;
        }

        // Webhooks and system messages insert directly and never reach here,
        // so an automated channel just means: humans refused, bots not.
        const automatedChannel = access.kind === "dm" ? null : await getServerChannel(payload.conversationId);
        if (automatedChannel?.automated && !isBotIdentity(auth.tokenPayload.grytUserId)) {
          refuse({
            error: "automated_channel",
            message: "This is an automated channel — only bots and the system can post here.",
          });
          return;
        }

        // Same channel and permissions as any other message, plus a thread_id
        // so the client can place it. Threads live in channels, not DMs.
        let threadId: string | null = null;
        let threadRoot: string | null = null;
        if (typeof payload.threadId === "string" && payload.threadId) {
          if (access.kind === "dm") {
            refuse({ error: "threads_not_allowed", message: "Threads are not available in direct messages." });
            return;
          }
          const thread = await getThread(payload.threadId);
          if (!thread || thread.conversation_id !== payload.conversationId) {
            refuse({ error: "thread_not_found", message: "That thread no longer exists." });
            return;
          }
          if (thread.locked || thread.status === "closed") {
            refuse({ error: "thread_closed", message: "This thread is closed to new replies." });
            return;
          }
          threadId = thread.thread_id;
          threadRoot = thread.root_message_id;
        }

        // Identity verification
        if (userId && payload.accessToken) {
          const identityValid = await verifyUserIdentity(auth.tokenPayload.serverUserId, auth.tokenPayload.grytUserId);
          if (!identityValid) { refuse("Identity verification failed"); return; }
        }

        // Voice channel gate
        const sendVoiceText = await voiceText(payload.conversationId);
        if (sendVoiceText !== undefined) {
          if (!sendVoiceText) {
            refuse("Text chat is disabled in this voice channel");
            return;
          }
          if (!userId || !inCall(clientsInfo, userId, payload.conversationId)) {
            refuse("You must be connected to this voice channel to send messages");
            return;
          }
        }

        const text = typeof payload.text === "string" ? payload.text.trim() : "";
        const sealed = typeof payload.sealed === "string" ? payload.sealed : null;
        const attachments = Array.isArray(payload.attachments) ? payload.attachments : null;
        const poll = payload.poll != null ? parsePoll(payload.poll) : null;
        if (poll && "error" in poll) {
          refuse({ error: poll.error, message: POLL_REFUSALS[poll.error] ?? "That poll can't be sent." });
          return;
        }
        // The question is the message: text alongside it would show only to old clients.
        if (poll && (text || sealed || access.kind === "dm" || threadId)) {
          refuse({ error: "poll_not_allowed_here", message: "Polls go in a channel, on their own." });
          return;
        }
        if (poll?.allowed_roles) {
          const known = new Set((await listRoles()).map((r) => r.role_id));
          poll.allowed_roles = poll.allowed_roles.filter((r) => known.has(r));
          if (poll.allowed_roles.length === 0) {
            refuse({ error: "poll_roles", message: POLL_REFUSALS.poll_roles });
            return;
          }
        }
        if (!text && !sealed && !poll && (!attachments || attachments.length === 0)) {
          refuse("Message is empty");
          return;
        }

        /* Refused rather than picking one: whichever is kept, the other was
           already written down. */
        if (sealed && text) {
          refuse("A message is sealed or it is not.");
          return;
        }

        // Generous next to a real envelope, which the member cap already
        // bounds. A cap at all, so the column is not a place to park data.
        if (sealed && sealed.length > SEALED_MAX_LENGTH) {
          refuse("That message is too large to send encrypted.");
          return;
        }

        // Refused rather than truncated, so somebody can see what they would
        // lose and decide.
        if (text.length > MESSAGE_MAX_LENGTH) {
          refuse(MESSAGE_TOO_LONG);
          return;
        }

        // Also at the upload endpoint, but an id can be reused from an earlier
        // message. This caps how many; the size limit is per file.
        if (attachments && attachments.length > MAX_ATTACHMENTS_PER_MESSAGE) {
          refuse({
            error: "too_many_attachments",
            message: `A message can carry at most ${MAX_ATTACHMENTS_PER_MESSAGE} files.`,
          });
          return;
        }

        if (attachments && attachments.length > 0 && !(await mayHere(auth, payload.conversationId, "attach_files"))) {
          refuse({
            error: "forbidden",
            message: "You do not have permission to attach files here.",
            permission: "attach_files",
          });
          return;
        }

        const cfg = await getServerConfig().catch(() => null);

        /* A channel has no fixed set of keys to seal to, so anybody admitted
           later would find every message unreadable. */
        if (sealed && access.kind !== "dm") {
          refuse({
            error: "sealed_not_allowed",
            message: "Only direct messages can be encrypted.",
          });
          return;
        }

        const dmRefused = await dmRefusal(auth, access, cfg);
        if (dmRefused) {
          refuse(dmRefused);
          return;
        }

        if (attachments && attachments.length > 0) {
          const fileMap = await getFilesByIds(attachments);
          const maxBytes = typeof cfg?.upload_max_bytes === "number" ? cfg.upload_max_bytes : DEFAULT_UPLOAD_MAX_BYTES;
          for (const id of attachments) {
            const f = fileMap.get(id);
            // Attaching a file publishes it to this conversation, so it has to
            // be one the sender could already read.
            if (!f || (await fileReadVerdict(id, auth.tokenPayload.serverUserId, auth.tokenPayload.grytUserId)) !== "allowed") {
              refuse(`Attachment not found: ${id}`);
              return;
            }
            if (typeof maxBytes === "number" && maxBytes > 0 && f.size != null && f.size > maxBytes) {
              const limitMb = (maxBytes / (1024 * 1024)).toFixed(1);
              refuse(`File "${f.original_name || id}" is too large. Max ${limitMb}MB.`);
              return;
            }
          }
        }

        const user = await getUserByServerId(auth.tokenPayload.serverUserId);
        if (!user) { refuse("User not found. Please rejoin."); return; }

        const replyToMessageId = typeof payload.replyToMessageId === "string" && payload.replyToMessageId.length <= MAX_ID_LENGTH
          ? payload.replyToMessageId
          : null;

        const profanityMode: ProfanityMode = cfg?.profanity_mode ?? "off";
        const censorStyle: CensorStyle = cfg?.profanity_censor_style ?? "grawlix";
        // Before the profanity pass, whose match offsets are into the stored text.
        const rights = text ? await mentionRights(auth, payload.conversationId, access.kind === "dm", text) : null;
        const canonical: CanonicalMentions | null = text && rights ? canonicalizeMentions(text, rights) : null;
        let finalText = poll ? pollFallbackText(poll) : canonical?.text ?? text;
        let profanityMatches: { startIndex: number; endIndex: number }[] | undefined;

        // A sealed message has no text here to filter or moderate.
        // `finalText` stays empty so nothing below reads it.
        if (profanityMode !== "off" && finalText) {
          const result = await processProfanity(finalText, profanityMode, censorStyle);
          if (result.action === "reject") {
            refuse("Message blocked: contains profanity.");
            return;
          }
          // Censoring would only reach the fallback, not the options people see.
          if (poll && result.text !== finalText) {
            refuse("Poll blocked: contains profanity.");
            return;
          }
          finalText = result.text;
          profanityMatches = result.matches;
        }

        /* Read before the insert and before touching: a conversation with no
           messages is in nobody's list but its opener's, so the first one announces it. */
        const wasEmpty = access.kind === "dm" && !(await getConversation(payload.conversationId))?.last_message_at;

        // DMs on metadata alone: who, how many, how big. Never the text, sealed or not.
        const spamSend: SpamSend = access.kind === "dm"
          ? {
            kind: "dm",
            conversationId: payload.conversationId,
            recipients: access.memberIds.filter((id) => id !== auth.tokenPayload.serverUserId),
            size: sealed ? sealed.length : text.length,
            newConversation: wasEmpty,
            attachments: attachments?.length ?? 0,
          }
          : await (async () => {
            const mentioned = await attemptedMentions(text, rights);
            return {
              kind: "channel" as const,
              conversationId: payload.conversationId,
              text: poll ? finalText : text,
              userMentions: mentioned.users,
              massMentions: mentioned.mass,
              roleMentions: mentioned.roles,
              mayMentionEveryone: mentioned.allowed,
              attachments: attachments?.length ?? 0,
            };
          })();
        if (await droppedAsSpam(auth, user, cfg, spamSend, refuse)) return;

        let created: MessageRecord;
        try {
          created = await insertMessage({
            conversation_id: payload.conversationId,
            message_id: messageId,
            sender_server_id: auth.tokenPayload.serverUserId,
            text: finalText || null,
            sealed,
            attachments: attachments && attachments.length > 0 ? attachments : null,
            reactions: null,
            reply_to_message_id: replyToMessageId,
            thread_id: threadId,
            ...(poll ? { poll } : {}),
          });
        } catch (err) {
          // The same send twice at once: the other one wrote it a moment ago.
          if (isDuplicateKey(err) && (await echoWritten())) return;
          throw err;
        }

        let enriched: MessageRecord = {
          ...created,
          sender_nickname: user.nickname,
          sender_avatar_file_id: user.avatar_file_id,
          // The live copy needs it too, or a bot's message has no tag until a reload (GRYT-1721).
          sender_is_bot: isBotIdentity(user.gryt_user_id),
          profanity_matches: profanityMatches,
          ...(isStoredPoll(created.poll) ? { kind: "poll", poll: publicPoll(created.poll) } : {}),
        };
        const [withAttachments] = await enrichAttachments([enriched]);
        enriched = withAttachments;

        // A thread reply is kept out of the channel's first-page cache — it must
        // not leak into the main timeline. It bumps the thread counters instead.
        if (!threadId) {
          appendCachedMessage(created.conversation_id, created);
        }

        let threadUpdate:
          | { conversation_id: string; thread_id: string; root_message_id: string; reply_count: number; last_message_at: string; status: string; recent_repliers: string[] }
          | null = null;
        if (threadId) {
          const bumped = await bumpThreadOnReply(threadId, created.created_at);
          if (bumped) {
            threadUpdate = {
              conversation_id: bumped.conversation_id,
              thread_id: bumped.thread_id,
              root_message_id: bumped.root_message_id,
              reply_count: bumped.reply_count,
              last_message_at: bumped.last_message_at.toISOString(),
              status: bumped.status,
              recent_repliers: (await listRecentRepliers([bumped.thread_id])).get(bumped.thread_id) ?? [],
            };
          }
        }

        if (access.kind === "dm") {
          await touchConversation(created.conversation_id, created.created_at).catch((err) =>
            consola.warn("touchConversation failed", created.conversation_id, err),
          );

          // The first message is what puts the conversation in everybody else's
          // list. After the send, and swallowed: it cannot block one.
          try {
            for (const serverUserId of wasEmpty ? new Set(access.memberIds) : []) {
              const views = await directConversationViews(serverUserId);
              const view = views.find((v) => v.conversation_id === created.conversation_id);
              if (!view) continue;
              for (const [cid, ci] of Object.entries(clientsInfo)) {
                if (ci.serverUserId !== serverUserId) continue;
                io.sockets.sockets.get(cid)?.emit("dm:opened", view);
              }
            }
          } catch (err) {
            consola.warn("announcing the conversation failed", created.conversation_id, err);
          }
        }

        const recipients = await deliverableClientIds(
          created.conversation_id,
          access,
          auth.tokenPayload.serverUserId,
        );
        recipients.forEach((cid) => {
          const msg = cid === clientId && nonce
            ? { ...enriched, nonce }
            : enriched;
          io.sockets.sockets.get(cid)?.emit("chat:new", msg);
        });
        /* A socket back from a restart but not yet restored is nobody's recipient.
           It still sent this, and without the echo its row never settles. */
        if (nonce && !recipients.includes(clientId)) socket.emit("chat:new", { ...enriched, nonce });

        // What a phone shows for this message, built only if one is about to be pushed (GRYT-1688).
        const pushPreview = () => messagePreview({
          sender: user.nickname,
          channelId: access.kind === "dm" ? undefined : created.conversation_id,
          body: sealed ? "New direct message" : previewText(created.text, created.attachments?.length ?? 0),
          conversationId: created.conversation_id,
          // A thread reply isn't in the channel's list, so that tap stops at the channel.
          messageId: threadId ? undefined : created.message_id,
        });

        if (access.kind === "dm") {
          try {
            const blockers = await blockersOfSender(auth.tokenPayload.serverUserId);
            const others = access.memberIds.filter((id) => id !== auth.tokenPayload.serverUserId && !blockers.has(id));
            pushNotify(clientsInfo, others, "dm", created.conversation_id, { preview: pushPreview });
          } catch (err) {
            consola.warn("dm push failed", created.message_id, err);
          }
        }

        // The root's "N replies" summary and the thread's activity sort ride on
        // this, sent to the same audience that got the message. GRYT-981.
        if (threadUpdate) {
          recipients.forEach((cid) => io.sockets.sockets.get(cid)?.emit("thread:updated", threadUpdate));
        }

        /* After delivery, so no plugin can stop a message arriving. DMs and
           sealed messages are not offered at all rather than offered empty. */
        if (access.kind !== "dm" && !sealed) {
          pluginEvents().emit("message:created", {
            messageId: created.message_id,
            channelId: created.conversation_id,
            userId: created.sender_server_id,
            nickname: user.nickname ?? null,
            text: created.text ?? "",
            attachmentCount: created.attachments?.length ?? 0,
            at: created.created_at.toISOString(),
          });
          toDiscord.created({ ...created, sender_nickname: user.nickname ?? undefined, sender_avatar_file_id: user.avatar_file_id ?? undefined });
        }

        /* After delivery, so a parse that threw cannot stop a message. Sealed
           messages are skipped: the server holds ciphertext. */
        const mass = canonical && access.kind !== "dm"
          && (canonical.everyone || canonical.here || canonical.roleIds.length > 0);
        if (canonical && (finalText?.includes("@") || mass)) {
          try {
            const batches: [MentionKind, string[]][] = [
              ["user", findMentions(canonical.forNicknames, await getMentionableMembers())],
            ];
            if (mass) {
              const connected = new Set(recipients.map((cid) => clientsInfo[cid]?.serverUserId).filter(Boolean) as string[]);
              const audience = await massMentionAudience({
                channelId: created.conversation_id,
                senderServerUserId: auth.tokenPayload.serverUserId,
                everyone: canonical.everyone,
                here: canonical.here,
                roleIds: canonical.roleIds,
                connected,
                blockers: await blockersOfSender(auth.tokenPayload.serverUserId),
              });
              // Most specific first: the first row written is the one kept.
              batches.push(["role", audience.role], ["here", audience.here], ["everyone", audience.everyone]);
            }

            const kindOf = new Map<string, MentionKind>();
            for (const [kind, ids] of batches) {
              const fresh = ids.filter((id) => !kindOf.has(id));
              if (fresh.length === 0) continue;
              const stored = await recordMentions({
                conversationId: created.conversation_id,
                messageId: created.message_id,
                senderServerUserId: auth.tokenPayload.serverUserId,
                serverUserIds: fresh,
                kind,
              });
              for (const id of stored) kindOf.set(id, kind);
            }

            // The row is what survives being offline. This is only what makes
            // it arrive without a refresh.
            for (const [cid, info] of Object.entries(clientsInfo)) {
              const kind = info?.serverUserId ? kindOf.get(info.serverUserId) : undefined;
              if (!kind || !recipients.includes(cid)) continue;
              io.sockets.sockets.get(cid)?.emit("mention:new", {
                conversationId: created.conversation_id,
                messageId: created.message_id,
                createdAt: created.created_at,
                /* Null for a mention in the channel itself. Without it a
                   mention in a thread cannot say where in the channel. */
                threadId: created.thread_id ?? null,
                kind,
              });
            }

            /* Direct and role mentions wake a phone. @everyone and @here only wake one that
               doesn't suppress them, like the desktop (GRYT-1696). A DM already pushed as a DM. */
            if (access.kind !== "dm") {
              const blockers = await blockersOfSender(auth.tokenPayload.serverUserId);
              const woken: string[] = [];
              const crowd: string[] = [];
              for (const [id, kind] of kindOf) {
                if (blockers.has(id)) continue;
                if (kind === "user" && !(await mayViewChannel(created.conversation_id, id))) continue;
                (kind === "user" || kind === "role" ? woken : crowd).push(id);
              }
              pushNotify(clientsInfo, woken, "mention", created.conversation_id, { preview: pushPreview });
              pushNotify(clientsInfo, crowd, "mention", created.conversation_id, {
                accept: (device) => device.everyone,
                preview: pushPreview,
              });
            }
          } catch (err) {
            consola.warn("recording mentions failed", created.message_id, err);
          }
        }

        /* A phone at "All messages" here wakes for every message (GRYT-1696). After the mention
           push, so a mention takes the conversation's quiet window and reads as one. */
        if (access.kind !== "dm") {
          try {
            const sender = auth.tokenPayload.serverUserId;
            const blockers = await blockersOfSender(sender);
            const loud: string[] = [];
            for (const id of loudPushAccounts(created.conversation_id)) {
              if (id === sender || blockers.has(id)) continue;
              if (!(await mayViewChannel(created.conversation_id, id))) continue;
              loud.push(id);
            }
            const conversationId = created.conversation_id;
            pushNotify(clientsInfo, loud, "message", conversationId, {
              accept: (device) => device.loud.has(conversationId),
              preview: pushPreview,
            });
          } catch (err) {
            consola.warn("message push failed", created.message_id, err);
          }
        }

        /* Everyone who wrote in the thread hears about a reply, and nobody else (GRYT-2008).
           After the mention push, so a mention in a thread is still one notification. */
        if (threadId && threadRoot && access.kind !== "dm") {
          try {
            const sender = auth.tokenPayload.serverUserId;
            const blockers = await blockersOfSender(sender);
            const told: string[] = [];
            for (const id of await listThreadParticipants(threadId, threadRoot)) {
              if (id === sender || blockers.has(id) || id === "system") continue;
              if (!(await mayViewChannel(created.conversation_id, id))) continue;
              told.push(id);
            }
            pushNotify(clientsInfo, told, "message", created.conversation_id, { preview: pushPreview });
          } catch (err) {
            consola.warn("thread push failed", created.message_id, err);
          }
        }

        // After the message is out, so a promotion can neither slow one down
        // nor stop one. One roles read on a server using none of this.
        const promoted = await applyAutoRoles(
          auth.tokenPayload.serverUserId,
          auth.tokenPayload.grytUserId,
        );
        if (promoted) {
          io.to("verifiedClients").emit("server:role:updated", {
            serverId,
            serverUserId: auth.tokenPayload.serverUserId,
            role: promoted.granted.role_id,
          });
          // Their permissions ride on server details, so without this the tier
          // they just earned does nothing until they reconnect.
          broadcastServerUiUpdate("other");
        }
      } catch (err) {
        consola.error("chat:send failed", err);
        try {
          const now = new Date();
          const fallback: MessageRecord & { ephemeral: boolean } = {
            conversation_id: payload?.conversationId || "unknown",
            message_id: randomUUID(),
            sender_server_id: "unknown",
            text: payload?.text || null,
            attachments: payload?.attachments?.length ? payload.attachments : null,
            created_at: now,
            reactions: null,
            ephemeral: true,
          };
          // Resolved again because `access` belongs to the try above. Anything
          // but a clear yes means the sender alone hears about it.
          const fallbackAccess = await resolveConversationAccess(
            fallback.conversation_id,
            clientsInfo[clientId]?.serverUserId,
          ).catch(() => null);

          const fallbackRecipients = fallbackAccess?.allowed
            ? await recipientClientIds(fallback.conversation_id, fallbackAccess)
            : [clientId];

          fallbackRecipients.forEach((cid) => {
            io.sockets.sockets.get(cid)?.emit("chat:new", fallback);
          });
          refuse("Message not persisted (temporary storage issue)");
        } catch { refuse("Failed to send message"); }
      }
    },

    /* Channels only, and only ones the asker may read: DMs are sealed, and voice-channel
       text is readable only while connected, so neither is offered (GRYT-1738). */
    'chat:search': async (payload: { query?: string; kind?: string; conversationId?: string; senderServerId?: string; before?: string; after?: string; has?: string; limit?: number; requestId?: string }) => {
      try {
        const ip = getClientIp();
        const info = clientsInfo[clientId];
        const userId = info?.serverUserId;
        const requestId = typeof payload?.requestId === "string" ? payload.requestId.slice(0, 64) : undefined;
        if (!userId || !(await socketMay(clientsInfo, clientId, "read_messages"))) {
          socket.emit("chat:search:results", { requestId, items: [], error: "forbidden" });
          return;
        }
        const rl = checkRateLimit("chat:search", userId, ip, RL_SEARCH);
        if (!rl.allowed) {
          socket.emit("chat:search:results", { requestId, items: [], error: "rate_limited", retryAfterMs: rl.retryAfterMs });
          return;
        }
        const query = typeof payload?.query === "string" ? payload.query : "";

        // By stored type: the live check only knows a voice channel while someone is in it.
        const [visible, channels] = await Promise.all([visibleChannelIds(userId, info?.grytUserId), listServerChannels()]);
        const textChannels = new Set(channels.filter((c) => c.type === "text").map((c) => c.channel_id));
        let conversationIds = [...visible].filter((id) => textChannels.has(id) && !isConversationId(id.toLowerCase()));
        if (typeof payload.conversationId === "string") {
          conversationIds = conversationIds.includes(payload.conversationId) ? [payload.conversationId] : [];
        }
        const dateOf = (v: unknown) => (typeof v === "string" && !Number.isNaN(new Date(v).getTime()) ? new Date(v) : undefined);
        const before = dateOf(payload.before);
        const after = dateOf(payload.after);
        const kind = payload.kind === "files" ? "files" : "messages";
        const has = payload.has === "image" || payload.has === "link" || payload.has === "file" ? payload.has : undefined;
        const senderServerId = typeof payload.senderServerId === "string" ? payload.senderServerId : undefined;
        const limit = typeof payload.limit === "number" ? payload.limit : 25;
        // Something to narrow by, or a blank box would list every message on the server.
        const narrowed = query.trim() || senderServerId || has || after || before || typeof payload.conversationId === "string";
        if (!narrowed) {
          socket.emit("chat:search:results", { requestId, query, kind, items: [], total: 0, hasMore: false });
          return;
        }

        const excludeSenderServerIds = [...await blockedServerIdsFor(userId)];
        const { items, total } = await searchMessages({ kind, query, conversationIds, senderServerId, excludeSenderServerIds, before, after, has, limit });
        const nickname = nicknameLookup();
        socket.emit("chat:search:results", {
          requestId,
          query,
          kind,
          items: await Promise.all(items.map(async (h) => ({ ...h, snippet: await mentionsAsText(h.snippet, nickname), created_at: h.created_at.toISOString() }))),
          total,
          hasMore: items.length >= Math.min(Math.max(Math.floor(limit), 1), 50),
        });
      } catch (err) {
        consola.error("[chat:search]", err);
        socket.emit("chat:search:results", { requestId: payload?.requestId, items: [], error: "failed" });
      }
    },

    'chat:fetch': async (payload: { conversationId: string; limit?: number; before?: string; after?: string; around?: string }) => {
      try {
        const ip = getClientIp();
        const userId = clientsInfo[clientId]?.serverUserId;
        // No access token: history is asked for off an already-verified socket,
        // so the permission is read from who the socket is.
        if (!(await socketMay(clientsInfo, clientId, "read_messages"))) {
          refuseRead("chat:error");
          return;
        }
        const rl = checkRateLimit("chat:fetch", userId, ip, RL_FETCH);
        if (!rl.allowed) {
          socket.emit("chat:error", { error: "rate_limited", retryAfterMs: rl.retryAfterMs, message: `Too fast. Wait ${Math.ceil((rl.retryAfterMs || 0) / 1000)}s.` });
          return;
        }
        if (!payload || typeof payload.conversationId !== "string") { socket.emit("chat:error", "Invalid fetch payload"); return; }

        // `read_messages` says they may read channels here, not that this
        // conversation is one of theirs, which is the DM question.
        if (!(await requireConversationAccess(payload.conversationId, userId))) return;

        // Not gated on being in the call: both clients fetch as the channel opens, before their voice join lands.
        if ((await voiceText(payload.conversationId)) === false) {
          socket.emit("chat:error", VOICE_TEXT_OFF);
          return;
        }

        // Capped: one request could otherwise ask for a whole channel's history in a page.
        const limit = Math.min(Math.max(typeof payload.limit === "number" ? Math.floor(payload.limit) : 50, 1), 100);
        const dateOf = (v: unknown) => {
          const d = typeof v === "string" ? new Date(v) : undefined;
          return d && !Number.isNaN(d.getTime()) ? d : undefined;
        };
        const before = dateOf(payload.before);
        const after = dateOf(payload.after);
        const around = typeof payload.around === "string" ? payload.around : undefined;
        consola.info("[chat:fetch]", { conversationId: payload.conversationId, limit, before: before?.toISOString(), after: after?.toISOString(), around });

        /* `around` opens history at one message, half a page each side; `after` pages towards
           the present from there. Both say whether newer pages remain (GRYT-1686). */
        let items: MessageRecord[];
        let hasNewer: boolean | undefined;
        let hasOlder: boolean | undefined;
        let anchorFound: boolean | undefined;
        if (around) {
          const anchor = await getMessageById(payload.conversationId, around);
          anchorFound = !!anchor && !anchor.thread_id;
          if (anchor && anchorFound) {
            const half = Math.max(1, Math.floor(limit / 2));
            const older = await listMessages(payload.conversationId, half, anchor.created_at);
            const newer = await listMessagesAfter(payload.conversationId, half, anchor.created_at);
            items = [...older, anchor, ...newer];
            hasOlder = older.length >= half;
            hasNewer = newer.length >= half;
          } else {
            items = [];
            hasOlder = false;
            hasNewer = false;
          }
        } else if (after) {
          items = await listMessagesAfter(payload.conversationId, limit, after);
          hasNewer = items.length >= limit;
        } else {
          items = before
            ? await listMessages(payload.conversationId, limit, before)
            : await getMessagesCached(payload.conversationId, limit);
        }
        /* Before enrichment, so nothing is spent on an avatar nobody sees.
           `hasMore` counts what is left, so a page may come back short. */
        const hidden = await blockedServerIdsFor(clientsInfo[clientId]?.serverUserId ?? "");
        const visible = hidden.size === 0
          ? items
          : items.filter((m) => !hidden.has(m.sender_server_id) && !hidden.has(m.mls_placeholder?.sender_server_id ?? ""));

        let enrichedItems = await enrichMessages(visible, clientsInfo[clientId]?.serverUserId);
        enrichedItems = await enrichAttachments(enrichedItems);
        /* One statement for the whole page. Without it a reply count only ever
           arrives live, so a reload reads every thread as 0 (GRYT-1386). */
        const pageThreads = await listThreadsByRootMessageIds(
          payload.conversationId,
          enrichedItems.map((m) => m.message_id),
        );
        const repliers = await listRecentRepliers(pageThreads.map((t) => t.thread_id));
        const threads = pageThreads.map((t) => toThreadSummary(t, repliers.get(t.thread_id) ?? []));
        const response: {
          conversation_id: string;
          items: typeof enrichedItems;
          threads: typeof threads;
          hasMore: boolean;
          before?: string;
          after?: string;
          around?: string;
          anchorFound?: boolean;
          hasNewer?: boolean;
        } = {
          conversation_id: payload.conversationId,
          items: enrichedItems,
          threads,
          // An `after` page sits above the present, so older ones are known to exist.
          hasMore: hasOlder ?? (after ? true : enrichedItems.length >= limit),
        };
        // Only on the new requests, so an older client sees the shape it always did.
        if (around) { response.around = around; response.anchorFound = anchorFound; }
        if (after) response.after = payload.after;
        if (hasNewer !== undefined) response.hasNewer = hasNewer;
        consola.info("[chat:fetch] response", { itemCount: enrichedItems.length, hasMore: response.hasMore, before: response.before });
        if (before) response.before = payload.before;
        socket.emit("chat:history", response);
      } catch (err) {
        consola.error("chat:fetch failed", err);
        socket.emit("chat:error", "Failed to fetch messages");
      }
    },

    // Start a thread from an existing message. No message is posted here; the
    // first reply is a normal chat:send carrying this thread's id. GRYT-981.
    'thread:create': async (payload: { conversationId: string; rootMessageId: string; accessToken: string; title?: string }) => {
      try {
        const ip = getClientIp();
        const userId = clientsInfo[clientId]?.serverUserId;
        const rl = checkRateLimit("chat:send", userId, ip, RL_SEND);
        if (!rl.allowed) {
          socket.emit("thread:error", { error: "rate_limited", retryAfterMs: rl.retryAfterMs, message: `Too fast. Wait ${Math.ceil((rl.retryAfterMs || 0) / 1000)}s.` });
          return;
        }
        if (!payload || typeof payload.conversationId !== "string" || typeof payload.rootMessageId !== "string" || typeof payload.accessToken !== "string") {
          socket.emit("thread:error", "Invalid payload");
          return;
        }
        const auth = await requireAuth(socket, payload);
        if (!auth) return;
        const access = await requireConversationAccess(payload.conversationId, auth.tokenPayload.serverUserId, "thread:error");
        if (!access) return;
        if (access.kind === "dm") {
          socket.emit("thread:error", { error: "threads_not_allowed", message: "Threads are not available in direct messages." });
          return;
        }
        if (!(await mayHere(auth, payload.conversationId, "send_messages"))) {
          socket.emit("thread:error", { error: "forbidden", message: "This channel is read-only for your role.", permission: "send_messages" });
          return;
        }
        const root = await getMessageById(payload.conversationId, payload.rootMessageId);
        if (!root) { socket.emit("thread:error", "Message not found"); return; }
        if (root.thread_id) { socket.emit("thread:error", { error: "already_in_thread", message: "You can't start a thread from a message that is already in one." }); return; }

        // Idempotent: a double click, or two people at once, resolves to one
        // thread. The unique index on root_message_id is the backstop.
        const existing = await getThreadByRoot(payload.rootMessageId);
        const title = typeof payload.title === "string" && payload.title.trim() ? payload.title.trim().slice(0, 200) : null;
        const thread = existing ?? await createThread({
          conversation_id: payload.conversationId,
          root_message_id: payload.rootMessageId,
          created_by: auth.tokenPayload.serverUserId,
          title,
        });
        const summary = toThreadSummary(thread);
        (await deliverableClientIds(payload.conversationId, access, auth.tokenPayload.serverUserId))
          .forEach((cid) => io.sockets.sockets.get(cid)?.emit("thread:created", summary));
      } catch (err) {
        consola.error("thread:create failed", err);
        socket.emit("thread:error", "Failed to create thread");
      }
    },

    // The replies inside a thread, plus its root, for when a thread panel opens.
    // Token-less like chat:fetch: permission comes from the verified socket.
    'thread:fetch': async (payload: { conversationId: string; threadId: string; limit?: number; before?: string }) => {
      try {
        const ip = getClientIp();
        const userId = clientsInfo[clientId]?.serverUserId;
        if (!(await socketMay(clientsInfo, clientId, "read_messages"))) {
          refuseRead("thread:error");
          return;
        }
        const rl = checkRateLimit("chat:fetch", userId, ip, RL_FETCH);
        if (!rl.allowed) {
          socket.emit("thread:error", { error: "rate_limited", retryAfterMs: rl.retryAfterMs, message: `Too fast. Wait ${Math.ceil((rl.retryAfterMs || 0) / 1000)}s.` });
          return;
        }
        if (!payload || typeof payload.conversationId !== "string" || typeof payload.threadId !== "string") {
          socket.emit("thread:error", "Invalid fetch payload");
          return;
        }
        if (!(await requireConversationAccess(payload.conversationId, userId, "thread:error"))) return;
        if ((await voiceText(payload.conversationId)) === false) {
          socket.emit("thread:error", VOICE_TEXT_OFF);
          return;
        }
        const thread = await getThread(payload.threadId);
        if (!thread || thread.conversation_id !== payload.conversationId) {
          socket.emit("thread:error", { error: "thread_not_found", message: "That thread no longer exists." });
          return;
        }
        const limit = Math.min(Math.max(typeof payload.limit === "number" ? Math.floor(payload.limit) : 50, 1), 100);
        const parsedBefore = typeof payload.before === "string" ? new Date(payload.before) : undefined;
        const before = parsedBefore && !Number.isNaN(parsedBefore.getTime()) ? parsedBefore : undefined;

        const hidden = await blockedServerIdsFor(clientsInfo[clientId]?.serverUserId ?? "");
        const replies = await listThreadMessages(payload.threadId, limit, before);
        const visible = hidden.size === 0 ? replies : replies.filter((m) => !hidden.has(m.sender_server_id));
        /* Before the block filter, unlike chat:fetch: a page that is entirely
           blocked senders would otherwise end the scrollback. */
        const hasMore = replies.length >= limit;
        let items = await enrichMessages(visible, clientsInfo[clientId]?.serverUserId);
        items = await enrichAttachments(items);
        /* First page only: sending the root with every page would redraw the
           topic above the divider on each scroll. */
        let root: (typeof items)[number] | null = null;
        if (!before) {
          const rootRaw = await getMessageById(payload.conversationId, thread.root_message_id);
          if (rootRaw && (hidden.size === 0 || !hidden.has(rootRaw.sender_server_id))) {
            const [enrichedRoot] = await enrichAttachments(await enrichMessages([rootRaw], clientsInfo[clientId]?.serverUserId));
            root = enrichedRoot ?? null;
          }
        }
        socket.emit("thread:history", {
          conversation_id: payload.conversationId,
          thread: {
            thread_id: thread.thread_id,
            conversation_id: thread.conversation_id,
            root_message_id: thread.root_message_id,
            title: thread.title,
            created_by: thread.created_by,
            status: thread.status,
            reply_count: thread.reply_count,
            locked: thread.locked,
            answer_message_id: thread.answer_message_id,
            created_at: thread.created_at.toISOString(),
            last_message_at: thread.last_message_at.toISOString(),
          },
          root,
          items,
          hasMore,
          ...(before ? { before: payload.before } : {}),
        });
      } catch (err) {
        consola.error("thread:fetch failed", err);
        socket.emit("thread:error", "Failed to fetch thread");
      }
    },

    // Author or moderator. 'solved' stays repliable; 'closed' stops new
    // replies, which chat:send checks.
    'thread:status:set': async (payload: { conversationId: string; threadId: string; status: string; answerMessageId?: string; accessToken: string }) => {
      try {
        const ip = getClientIp();
        const userId = clientsInfo[clientId]?.serverUserId;
        const rl = checkRateLimit("chat:edit", userId, ip, RL_EDIT);
        if (!rl.allowed) {
          socket.emit("thread:error", { error: "rate_limited", retryAfterMs: rl.retryAfterMs, message: `Too fast. Wait ${Math.ceil((rl.retryAfterMs || 0) / 1000)}s.` });
          return;
        }
        if (!payload || typeof payload.conversationId !== "string" || typeof payload.threadId !== "string" || typeof payload.accessToken !== "string") {
          socket.emit("thread:error", "Invalid payload");
          return;
        }
        const status = payload.status;
        if (status !== "open" && status !== "solved" && status !== "closed") {
          socket.emit("thread:error", { error: "bad_status", message: "A topic is open, solved or closed." });
          return;
        }
        const auth = await requireAuth(socket, payload);
        if (!auth) return;
        const access = await requireConversationAccess(payload.conversationId, auth.tokenPayload.serverUserId, "thread:error");
        if (!access) return;
        if (!(await mayHere(auth, payload.conversationId, "send_messages"))) {
          socket.emit("thread:error", { error: "forbidden", message: "This channel is read-only for your role.", permission: "send_messages" });
          return;
        }
        const thread = await getThread(payload.threadId);
        if (!thread || thread.conversation_id !== payload.conversationId) {
          socket.emit("thread:error", { error: "thread_not_found", message: "That thread no longer exists." });
          return;
        }
        // The author can settle their own topic; everyone else needs the
        // moderator permission.
        const isAuthor = thread.created_by === auth.tokenPayload.serverUserId;
        if (!isAuthor && !(await mayHere(auth, payload.conversationId, "manage_messages"))) {
          socket.emit("thread:error", { error: "forbidden", message: "Only the topic's author or a moderator can change this.", permission: "manage_messages" });
          return;
        }
        // The answer has to be a reply in this thread, and only rides on solved.
        let answer: string | null = null;
        if (status === "solved" && typeof payload.answerMessageId === "string") {
          const reply = await getMessageById(payload.conversationId, payload.answerMessageId);
          if (!reply || reply.thread_id !== thread.thread_id) {
            socket.emit("thread:error", { error: "bad_answer", message: "The answer has to be a reply in this topic." });
            return;
          }
          answer = reply.message_id;
        }
        const updated = await setThreadStatus(payload.threadId, status, answer);
        if (!updated) { socket.emit("thread:error", "Failed to update the topic."); return; }
        const upd = {
          conversation_id: updated.conversation_id,
          thread_id: updated.thread_id,
          root_message_id: updated.root_message_id,
          reply_count: updated.reply_count,
          last_message_at: updated.last_message_at.toISOString(),
          status: updated.status,
          answer_message_id: updated.answer_message_id,
        };
        (await recipientClientIds(payload.conversationId, access)).forEach((cid) =>
          io.sockets.sockets.get(cid)?.emit("thread:updated", upd),
        );
      } catch (err) {
        consola.error("thread:status:set failed", err);
        socket.emit("thread:error", "Failed to update the topic.");
      }
    },

    // Change a topic's tags. The author or a moderator may; unknown tag ids are
    // dropped against the channel's palette. GRYT-981 Stage 3.
    'thread:tags:set': async (payload: { conversationId: string; threadId: string; tagIds: string[]; accessToken: string }) => {
      try {
        const ip = getClientIp();
        const userId = clientsInfo[clientId]?.serverUserId;
        const rl = checkRateLimit("chat:edit", userId, ip, RL_EDIT);
        if (!rl.allowed) {
          socket.emit("thread:error", { error: "rate_limited", retryAfterMs: rl.retryAfterMs, message: `Too fast. Wait ${Math.ceil((rl.retryAfterMs || 0) / 1000)}s.` });
          return;
        }
        if (!payload || typeof payload.conversationId !== "string" || typeof payload.threadId !== "string" || !Array.isArray(payload.tagIds) || typeof payload.accessToken !== "string") {
          socket.emit("thread:error", "Invalid payload");
          return;
        }
        const auth = await requireAuth(socket, payload);
        if (!auth) return;
        const access = await requireConversationAccess(payload.conversationId, auth.tokenPayload.serverUserId, "thread:error");
        if (!access) return;
        if (!(await mayHere(auth, payload.conversationId, "send_messages"))) {
          socket.emit("thread:error", { error: "forbidden", message: "This channel is read-only for your role.", permission: "send_messages" });
          return;
        }
        const thread = await getThread(payload.threadId);
        if (!thread || thread.conversation_id !== payload.conversationId) {
          socket.emit("thread:error", { error: "thread_not_found", message: "That thread no longer exists." });
          return;
        }
        const isAuthor = thread.created_by === auth.tokenPayload.serverUserId;
        if (!isAuthor && !(await mayHere(auth, payload.conversationId, "manage_messages"))) {
          socket.emit("thread:error", { error: "forbidden", message: "Only the topic's author or a moderator can change this.", permission: "manage_messages" });
          return;
        }
        const channel = await getServerChannel(payload.conversationId);
        const validTagIds = new Set((channel?.forum_tags ?? []).map((t) => t.id));
        const tags = payload.tagIds.filter((id) => typeof id === "string" && validTagIds.has(id)).slice(0, 20);
        const updated = await setThreadTags(payload.threadId, tags);
        if (!updated) { socket.emit("thread:error", "Failed to update the topic."); return; }
        const upd = {
          conversation_id: updated.conversation_id,
          thread_id: updated.thread_id,
          root_message_id: updated.root_message_id,
          reply_count: updated.reply_count,
          last_message_at: updated.last_message_at.toISOString(),
          status: updated.status,
          tags: updated.tags,
        };
        (await recipientClientIds(payload.conversationId, access)).forEach((cid) =>
          io.sockets.sockets.get(cid)?.emit("thread:updated", upd),
        );
      } catch (err) {
        consola.error("thread:tags:set failed", err);
        socket.emit("thread:error", "Failed to update the topic.");
      }
    },

    // Every thread as a summary row, with root preview, author and participant
    // count. Token-less, like chat:fetch.
    'forum:topics': async (payload: { conversationId: string }) => {
      try {
        const ip = getClientIp();
        const userId = clientsInfo[clientId]?.serverUserId;
        if (!(await socketMay(clientsInfo, clientId, "read_messages"))) {
          refuseRead("forum:error");
          return;
        }
        const rl = checkRateLimit("chat:fetch", userId, ip, RL_FETCH);
        if (!rl.allowed) {
          socket.emit("forum:error", { error: "rate_limited", retryAfterMs: rl.retryAfterMs, message: `Too fast. Wait ${Math.ceil((rl.retryAfterMs || 0) / 1000)}s.` });
          return;
        }
        if (!payload || typeof payload.conversationId !== "string") { socket.emit("forum:error", "Invalid payload"); return; }
        if (!(await requireConversationAccess(payload.conversationId, userId, "forum:error"))) return;

        const threads = await listThreadsByConversation(payload.conversationId);
        const rootRecords = (await Promise.all(
          threads.map((t) => getMessageById(payload.conversationId, t.root_message_id)),
        )).filter((r): r is MessageRecord => !!r);
        const enrichedRoots = await enrichMessages(rootRecords, clientsInfo[clientId]?.serverUserId);
        const rootById = new Map(enrichedRoots.map((r) => [r.message_id, r]));

        // Same base fields as chat:fetch and thread:created, plus what only a
        // topic row needs: participant count and the root's author and preview.
        const nickname = nicknameLookup();
        const topics = await Promise.all(threads.map(async (t) => {
          const root = rootById.get(t.root_message_id);
          const participantCount = await countThreadParticipants(t.thread_id, t.root_message_id);
          return {
            ...toThreadSummary(t),
            participant_count: participantCount,
            creator_server_id: t.created_by,
            creator_nickname: root?.sender_nickname ?? null,
            creator_avatar_file_id: root?.sender_avatar_file_id ?? null,
            preview: root?.text ? (await mentionsAsText(root.text, nickname)).slice(0, 200) : null,
          };
        }));
        socket.emit("forum:topics:list", { conversation_id: payload.conversationId, topics });
      } catch (err) {
        consola.error("forum:topics failed", err);
        socket.emit("forum:error", "Failed to list topics");
      }
    },

    // Create a forum topic: one root message and a thread with a title, made
    // together. GRYT-981 Stage 2.
    'forum:topic:create': async (payload: { conversationId: string; title: string; text?: string; accessToken: string; tagIds?: string[] }) => {
      try {
        const ip = getClientIp();
        const userId = clientsInfo[clientId]?.serverUserId;
        const rl = checkRateLimit("chat:send", userId, ip, RL_SEND);
        if (!rl.allowed) {
          socket.emit("forum:error", { error: "rate_limited", retryAfterMs: rl.retryAfterMs, message: `Too fast. Wait ${Math.ceil((rl.retryAfterMs || 0) / 1000)}s.` });
          return;
        }
        if (!payload || typeof payload.conversationId !== "string" || typeof payload.title !== "string" || typeof payload.accessToken !== "string") {
          socket.emit("forum:error", "Invalid payload");
          return;
        }
        const auth = await requireAuth(socket, payload);
        if (!auth) return;
        const sendMute = await textMuteFor(auth.tokenPayload.serverUserId);
        if (sendMute.muted) { socket.emit("forum:error", textMuteError(sendMute)); return; }
        const access = await requireConversationAccess(payload.conversationId, auth.tokenPayload.serverUserId, "forum:error");
        if (!access) return;
        if (access.kind === "dm") { socket.emit("forum:error", { error: "not_a_forum", message: "Topics can only be created in a channel." }); return; }
        if (!(await mayHere(auth, payload.conversationId, "send_messages"))) {
          socket.emit("forum:error", { error: "forbidden", message: "This channel is read-only for your role.", permission: "send_messages" });
          return;
        }
        const channel = await getServerChannel(payload.conversationId);
        if (channel?.automated && !isBotIdentity(auth.tokenPayload.grytUserId)) {
          socket.emit("forum:error", { error: "automated_channel", message: "This is an automated channel — only bots and the system can post here." });
          return;
        }
        let title = payload.title.trim().slice(0, 200);
        let text = typeof payload.text === "string" ? payload.text.trim() : "";
        if (!title) { socket.emit("forum:error", { error: "empty_title", message: "A topic needs a title." }); return; }
        if (!text) { socket.emit("forum:error", { error: "empty_body", message: "A topic needs a first message." }); return; }
        if (text.length > MESSAGE_MAX_LENGTH) { socket.emit("forum:error", MESSAGE_TOO_LONG); return; }

        const filterCfg = await getServerConfig().catch(() => null);
        const filterMode: ProfanityMode = filterCfg?.profanity_mode ?? "off";
        if (filterMode !== "off") {
          const style: CensorStyle = filterCfg?.profanity_censor_style ?? "grawlix";
          const [t, b] = await Promise.all([processProfanity(title, filterMode, style), processProfanity(text, filterMode, style)]);
          if (t.action === "reject" || b.action === "reject") { socket.emit("forum:error", "Message blocked: contains profanity."); return; }
          title = t.text;
          text = b.text;
        }

        const user = await getUserByServerId(auth.tokenPayload.serverUserId);
        if (!user) { socket.emit("forum:error", "User not found. Please rejoin."); return; }

        const topicText = `${title}\n${text}`;
        const topicRights = await mentionRights(auth, payload.conversationId, false, topicText);
        const mentioned = await attemptedMentions(topicText, topicRights);
        const topicCfg = await getServerConfig().catch(() => null);
        const topicSend: SpamSend = {
          kind: "channel",
          conversationId: payload.conversationId,
          text: topicText,
          userMentions: mentioned.users,
          massMentions: mentioned.mass,
          roleMentions: mentioned.roles,
          mayMentionEveryone: mentioned.allowed,
          attachments: 0,
        };
        if (await droppedAsSpam(auth, user, topicCfg, topicSend, (e) => socket.emit("forum:error", e))) return;

        const created = await insertMessage({
          conversation_id: payload.conversationId,
          sender_server_id: auth.tokenPayload.serverUserId,
          text: canonicalizeMentions(text, topicRights).text,
          attachments: null,
          reactions: null,
        });
        const validTagIds = new Set((channel?.forum_tags ?? []).map((t) => t.id));
        const tags = Array.isArray(payload.tagIds) ? payload.tagIds.filter((id) => validTagIds.has(id)).slice(0, 20) : [];
        const thread = await createThread({
          conversation_id: payload.conversationId,
          root_message_id: created.message_id,
          created_by: auth.tokenPayload.serverUserId,
          title,
          tags,
        });
        const summary = toThreadSummary(thread);
        (await deliverableClientIds(payload.conversationId, access, auth.tokenPayload.serverUserId))
          .forEach((cid) => io.sockets.sockets.get(cid)?.emit("thread:created", summary));
        socket.emit("forum:topic:created", {
          ...summary,
          root: { ...created, sender_nickname: user.nickname, sender_avatar_file_id: user.avatar_file_id, sender_is_bot: isBotIdentity(user.gryt_user_id) },
        });
      } catch (err) {
        consola.error("forum:topic:create failed", err);
        socket.emit("forum:error", "Failed to create topic");
      }
    },

    'chat:react': async (payload: { conversationId: string; messageId: string; reactionSrc: string; accessToken: string }) => {
      try {
        const ip = getClientIp();
        const userId = clientsInfo[clientId]?.serverUserId;
        const rl = checkRateLimit("chat:react", userId, ip, RL_REACT);
        if (!rl.allowed) {
          socket.emit("chat:error", { error: "rate_limited", retryAfterMs: rl.retryAfterMs, message: `Too fast. Wait ${Math.ceil((rl.retryAfterMs || 0) / 1000)}s.` });
          return;
        }

        if (!payload || !payload.conversationId || !payload.messageId || !payload.reactionSrc || !payload.accessToken) {
          socket.emit("chat:error", "Invalid reaction payload");
          return;
        }

        const auth = await requireAuth(socket, payload);
        if (!auth) return;

        const access = await requireConversationAccess(payload.conversationId, auth.tokenPayload.serverUserId);
        if (!access) return;
        const voiceRefusal = await voiceWriteRefusal(clientsInfo, auth.tokenPayload.serverUserId, payload.conversationId);
        if (voiceRefusal) { socket.emit("chat:error", voiceRefusal); return; }

        if (!(await mayHere(auth, payload.conversationId, "add_reactions"))) {
          socket.emit("chat:error", {
            error: "forbidden",
            message: "You do not have permission to react here.",
            permission: "add_reactions",
          });
          return;
        }

        const user = await getUserByServerId(auth.tokenPayload.serverUserId);
        if (!user) { socket.emit("chat:error", "User not found"); return; }

        const updatedMessage = await addReactionToMessage(payload.conversationId, payload.messageId, payload.reactionSrc, auth.tokenPayload.serverUserId);
        if (!updatedMessage) { socket.emit("chat:error", "Message not found"); return; }

        replaceCachedMessage(updatedMessage.conversation_id, updatedMessage);

        let [enrichedReaction] = await enrichMessages([updatedMessage]);
        [enrichedReaction] = await enrichAttachments([enrichedReaction]);
        (await recipientClientIds(updatedMessage.conversation_id, access)).forEach((cid) => {
          // A poll is per viewer, so each gets their own picks back.
          const poll = isStoredPoll(updatedMessage.poll) ? publicPoll(updatedMessage.poll, clientsInfo[cid]?.serverUserId) : undefined;
          io.sockets.sockets.get(cid)?.emit("chat:reaction", poll ? { ...enrichedReaction, poll } : enrichedReaction);
        });
        if (access.kind !== "dm") toDiscord.reactions(updatedMessage);
      } catch (err) {
        consola.error("chat:react failed", err);
        socket.emit("chat:error", "Failed to add reaction");
      }
    },

    // Votes on a poll (GRYT-1732). An empty choice takes the vote back.
    'poll:vote': async (payload: { conversationId: string; messageId: string; choices: number[]; accessToken: string }) => {
      try {
        const ip = getClientIp();
        const userId = clientsInfo[clientId]?.serverUserId;
        const rl = checkRateLimit("poll:vote", userId, ip, RL_REACT);
        if (!rl.allowed) {
          socket.emit("chat:error", { error: "rate_limited", retryAfterMs: rl.retryAfterMs, message: `Too fast. Wait ${Math.ceil((rl.retryAfterMs || 0) / 1000)}s.` });
          return;
        }
        if (!payload || !payload.conversationId || !payload.messageId || !Array.isArray(payload.choices) || !payload.accessToken) {
          socket.emit("chat:error", "Invalid vote payload");
          return;
        }

        const auth = await requireAuth(socket, payload);
        if (!auth) return;
        const access = await requireConversationAccess(payload.conversationId, auth.tokenPayload.serverUserId);
        if (!access) return;
        const voiceRefusal = await voiceWriteRefusal(clientsInfo, auth.tokenPayload.serverUserId, payload.conversationId);
        if (voiceRefusal) { socket.emit("chat:error", voiceRefusal); return; }

        if (!(await mayHere(auth, payload.conversationId, "add_reactions"))) {
          socket.emit("chat:error", { error: "forbidden", message: "You do not have permission to vote here.", permission: "add_reactions" });
          return;
        }

        const voter = auth.tokenPayload.serverUserId;
        const { roleIds } = await getEffectiveStanding(voter, auth.tokenPayload.grytUserId);
        // One vote at a time per message, so two at once can't drop each other's.
        const result = await serialisePollWrite(`${payload.conversationId}:${payload.messageId}`, async () => {
          const message = await getMessageById(payload.conversationId, payload.messageId);
          if (!message || !isStoredPoll(message.poll)) return { error: "poll_missing" } as const;
          const next = applyVote(message.poll, voter, payload.choices, new Date(), roleIds);
          if ("error" in next) return next;
          const updated = await setMessagePoll(payload.conversationId, payload.messageId, next);
          return updated && isStoredPoll(updated.poll) ? { updated, poll: updated.poll } : ({ error: "poll_missing" } as const);
        });
        if ("error" in result || !result.updated) {
          socket.emit("chat:error", { error: result.error ?? "poll_missing", message: POLL_REFUSALS[result.error ?? "poll_missing"] ?? "That vote didn't go through." });
          return;
        }

        replaceCachedMessage(payload.conversationId, result.updated);
        (await recipientClientIds(payload.conversationId, access)).forEach((cid) => {
          io.sockets.sockets.get(cid)?.emit("poll:updated", {
            conversation_id: payload.conversationId,
            message_id: payload.messageId,
            poll: publicPoll(result.poll, clientsInfo[cid]?.serverUserId),
          });
        });
      } catch (err) {
        consola.error("poll:vote failed", err);
        socket.emit("chat:error", "Failed to vote");
      }
    },

    'chat:delete': async (payload: { conversationId: string; messageId: string; accessToken: string }) => {
      try {
        const ip = getClientIp();
        const userId = clientsInfo[clientId]?.serverUserId;
        const rl = checkRateLimit("chat:delete", userId, ip, RL_DELETE);
        if (!rl.allowed) {
          socket.emit("chat:error", { error: "rate_limited", retryAfterMs: rl.retryAfterMs, message: `Too fast. Wait ${Math.ceil((rl.retryAfterMs || 0) / 1000)}s.` });
          return;
        }

        if (!payload || !payload.conversationId || !payload.messageId || !payload.accessToken) {
          socket.emit("chat:error", "Invalid delete payload");
          return;
        }

        const auth = await requireAuth(socket, payload);
        if (!auth) return;

        const access = await requireConversationAccess(payload.conversationId, auth.tokenPayload.serverUserId);
        if (!access) return;

        const message = await getMessageById(payload.conversationId, payload.messageId);
        if (!message) { socket.emit("chat:error", "Message not found"); return; }

        const isOwnMessage = message.sender_server_id === auth.tokenPayload.serverUserId;
        const mayDelete = isOwnMessage
          ? (await mayHere(auth, payload.conversationId, "delete_own_messages")) ||
            (await mayHere(auth, payload.conversationId, "manage_messages"))
          : await mayHere(auth, payload.conversationId, "manage_messages");
        if (!mayDelete) {
          socket.emit("chat:error", {
            error: "forbidden",
            message: isOwnMessage
              ? "You do not have permission to delete messages here."
              : "You can only delete your own messages.",
            permission: isOwnMessage ? "delete_own_messages" : "manage_messages",
          });
          return;
        }

        // Bytes, cache, broadcast and thread counters in one place, because a
        // plugin deletes too and two copies drift.
        const deleted = await deleteMessageEverywhere({
          io,
          clientsInfo,
          conversationId: payload.conversationId,
          messageId: payload.messageId,
          message,
          access,
        });
        if (!deleted) { socket.emit("chat:error", "Failed to delete message"); return; }
      } catch (err) {
        consola.error("chat:delete failed", err);
        socket.emit("chat:error", "Failed to delete message");
      }
    },

    'chat:edit': async (payload: { conversationId: string; messageId: string; text: string; accessToken: string }) => {
      try {
        const ip = getClientIp();
        const userId = clientsInfo[clientId]?.serverUserId;
        const rl = checkRateLimit("chat:edit", userId, ip, RL_EDIT);
        if (!rl.allowed) {
          socket.emit("chat:error", { error: "rate_limited", retryAfterMs: rl.retryAfterMs, message: `Too fast. Wait ${Math.ceil((rl.retryAfterMs || 0) / 1000)}s.` });
          return;
        }

        if (!payload || !payload.conversationId || !payload.messageId || typeof payload.text !== "string" || !payload.accessToken) {
          socket.emit("chat:error", "Invalid edit payload");
          return;
        }

        const text = payload.text.trim();
        // The same cap as sending, because otherwise it is not a cap: send four
        // characters and edit them into four million.
        if (text.length > MESSAGE_MAX_LENGTH) {
          socket.emit("chat:error", MESSAGE_TOO_LONG);
          return;
        }
        if (!text) {
          socket.emit("chat:error", "Edited message cannot be empty");
          return;
        }

        const auth = await requireAuth(socket, payload);
        if (!auth) return;

        // The same mute as sending. An edit is how four characters become four
        // million, and it is also how a muted member says something new.
        const editMute = await textMuteFor(auth.tokenPayload.serverUserId);
        if (editMute.muted) {
          socket.emit("chat:error", textMuteError(editMute));
          return;
        }

        const access = await requireConversationAccess(payload.conversationId, auth.tokenPayload.serverUserId);
        if (!access) return;
        const voiceRefusal = await voiceWriteRefusal(clientsInfo, auth.tokenPayload.serverUserId, payload.conversationId);
        if (voiceRefusal) { socket.emit("chat:error", voiceRefusal); return; }

        const message = await getMessageById(payload.conversationId, payload.messageId);
        if (!message) { socket.emit("chat:error", "Message not found"); return; }

        // Own messages only, with no permission that opens it up: editing
        // somebody else's puts different words under their name.
        if (message.sender_server_id !== auth.tokenPayload.serverUserId) {
          socket.emit("chat:error", "You can only edit your own messages");
          return;
        }
        if (message.poll) {
          socket.emit("chat:error", { error: "poll_not_editable", message: "Polls can't be edited." });
          return;
        }
        // The edit is plaintext, so storing it beside a sealed message's ciphertext would leak the new version.
        if (message.sealed) {
          socket.emit("chat:error", { error: "sealed_not_editable", message: "Encrypted messages can't be edited." });
          return;
        }

        if (!(await mayHere(auth, payload.conversationId, "edit_own_messages"))) {
          socket.emit("chat:error", {
            error: "forbidden",
            message: "You do not have permission to edit messages here.",
            permission: "edit_own_messages",
          });
          return;
        }

        const cfg = await getServerConfig().catch(() => null);
        const dmRefused = await dmRefusal(auth, access, cfg);
        if (dmRefused) {
          socket.emit("chat:error", dmRefused);
          return;
        }

        // An edit cannot add a ping the sender could not have sent, and it notifies nobody.
        let edited = canonicalizeMentions(text, await mentionRights(auth, payload.conversationId, access.kind === "dm", text)).text;
        const profanityMode: ProfanityMode = cfg?.profanity_mode ?? "off";
        let profanityMatches: { startIndex: number; endIndex: number }[] | undefined;
        if (profanityMode !== "off") {
          const result = await processProfanity(edited, profanityMode, cfg?.profanity_censor_style ?? "grawlix");
          if (result.action === "reject") {
            socket.emit("chat:error", "Message blocked: contains profanity.");
            return;
          }
          edited = result.text;
          profanityMatches = result.matches;
        }
        const updated = await updateMessageText(payload.conversationId, payload.messageId, edited);
        if (!updated) { socket.emit("chat:error", "Failed to edit message"); return; }

        const user = await getUserByServerId(auth.tokenPayload.serverUserId);
        let enriched: MessageRecord = {
          ...updated,
          sender_nickname: user?.nickname ?? "Unknown",
          sender_avatar_file_id: user?.avatar_file_id,
          sender_is_bot: isBotIdentity(user?.gryt_user_id),
          profanity_matches: profanityMatches,
        };
        const [withAttachments] = await enrichAttachments([enriched]);
        enriched = withAttachments;

        replaceCachedMessage(payload.conversationId, updated);

        const connectedClients = await deliverableClientIds(payload.conversationId, access, auth.tokenPayload.serverUserId);

        connectedClients.forEach((cid) => {
          io.sockets.sockets.get(cid)?.emit("chat:edited", enriched);
        });
        if (access.kind !== "dm") toDiscord.edited(updated);
      } catch (err) {
        consola.error("chat:edit failed", err);
        socket.emit("chat:error", "Failed to edit message");
      }
    },

    // Pin or unpin a message (GRYT-1619). In a channel that takes manage_messages, as it did on
    // Discord; in a DM or group either side may, since there is nobody else to ask.
    'chat:pin': async (payload: { conversationId: string; messageId: string; pinned: boolean; accessToken: string }) => {
      try {
        const ip = getClientIp();
        const userId = clientsInfo[clientId]?.serverUserId;
        const rl = checkRateLimit("chat:pin", userId, ip, RL_EDIT);
        if (!rl.allowed) {
          socket.emit("chat:error", { error: "rate_limited", retryAfterMs: rl.retryAfterMs, message: `Too fast. Wait ${Math.ceil((rl.retryAfterMs || 0) / 1000)}s.` });
          return;
        }
        if (!payload || !payload.conversationId || !payload.messageId || typeof payload.pinned !== "boolean" || !payload.accessToken) {
          socket.emit("chat:error", "Invalid pin payload");
          return;
        }

        const auth = await requireAuth(socket, payload);
        if (!auth) return;
        const access = await requireConversationAccess(payload.conversationId, auth.tokenPayload.serverUserId);
        if (!access) return;

        if (access.kind !== "dm" && !(await mayHere(auth, payload.conversationId, "manage_messages"))) {
          socket.emit("chat:error", {
            error: "forbidden",
            message: "You do not have permission to pin messages here.",
            permission: "manage_messages",
          });
          return;
        }

        const message = await getMessageById(payload.conversationId, payload.messageId);
        if (!message) { socket.emit("chat:error", "Message not found"); return; }
        // Already as asked: answer with the state anyway, so a second click isn't an error.
        const already = Boolean(message.pinned_at) === payload.pinned;
        if (!already && payload.pinned && (await countPinnedMessages(payload.conversationId)) >= MAX_PINS) {
          socket.emit("chat:error", { error: "too_many_pins", message: `A conversation can have ${MAX_PINS} pins. Unpin one first.` });
          return;
        }

        const updated = already
          ? message
          : await setMessagePinned(payload.conversationId, payload.messageId, payload.pinned ? auth.tokenPayload.serverUserId : null);
        if (!updated) { socket.emit("chat:error", "Failed to pin message"); return; }
        replaceCachedMessage(payload.conversationId, updated);

        const event = {
          conversation_id: payload.conversationId,
          message_id: payload.messageId,
          pinned_at: updated.pinned_at ?? null,
          pinned_by: updated.pinned_by ?? null,
        };
        const connectedClients = await recipientClientIds(payload.conversationId, access);
        connectedClients.forEach((cid) => {
          io.sockets.sockets.get(cid)?.emit("chat:pinned", event);
        });
        if (access.kind !== "dm") toDiscord.pinned(payload.messageId, !!updated.pinned_at);
      } catch (err) {
        consola.error("chat:pin failed", err);
        socket.emit("chat:error", "Failed to pin message");
      }
    },

    // The pinned messages of a conversation, newest pin first, for the pins list.
    'chat:pins': async (payload: { conversationId: string }) => {
      try {
        const ip = getClientIp();
        const userId = clientsInfo[clientId]?.serverUserId;
        if (!(await socketMay(clientsInfo, clientId, "read_messages"))) {
          refuseRead("chat:error");
          return;
        }
        const rl = checkRateLimit("chat:fetch", userId, ip, RL_FETCH);
        if (!rl.allowed) {
          socket.emit("chat:error", { error: "rate_limited", retryAfterMs: rl.retryAfterMs, message: `Too fast. Wait ${Math.ceil((rl.retryAfterMs || 0) / 1000)}s.` });
          return;
        }
        if (!payload || typeof payload.conversationId !== "string") { socket.emit("chat:error", "Invalid pins payload"); return; }
        if (!(await requireConversationAccess(payload.conversationId, userId))) return;
        if ((await voiceText(payload.conversationId)) === false) {
          socket.emit("chat:error", VOICE_TEXT_OFF);
          return;
        }

        const hidden = await blockedServerIdsFor(userId ?? "");
        const pinned = (await listPinnedMessages(payload.conversationId, MAX_PINS)).filter((m) => !hidden.has(m.sender_server_id));
        const items = await enrichAttachments(await enrichMessages(pinned, clientsInfo[clientId]?.serverUserId));
        socket.emit("chat:pins", { conversation_id: payload.conversationId, items });
      } catch (err) {
        consola.error("chat:pins failed", err);
        socket.emit("chat:error", "Failed to fetch pins");
      }
    },
  };
}
