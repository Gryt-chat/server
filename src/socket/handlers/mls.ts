import consola from "consola";

import {
  addMlsKeyPackages,
  appendMlsCommit,
  appendMlsMessage,
  blockedServerIdsFor,
  blockersOfSender,
  DEFAULT_MAX_ATTACHMENTS_PER_MESSAGE as MAX_ATTACHMENTS_PER_MESSAGE,
  DEFAULT_UPLOAD_MAX_BYTES,
  claimMlsKeyPackage,
  countMlsKeyPackages,
  createMlsGroup,
  deleteMlsWelcomes,
  eitherHasBlocked,
  getConversation,
  getFilesByIds,
  getMlsGroupForConversation,
  getMlsGroupInfo,
  getServerConfig,
  getUserByServerId,
  insertMessage,
  isMlsDevice,
  isRemovedMlsDevice,
  listConversationsForUser,
  lastResortMlsKeyPackages,
  listMlsDevices,
  dmPreviewKeys,
  mlsGroupHeadAt,
  replaceMlsGroup,
  listMlsGroupsForMember,
  listMlsLog,
  listMlsWelcomes,
  MLS_MAX_DEVICES,
  setMlsGroupInfo,
  MLS_MAX_KEY_PACKAGES,
  mlsKeyPackageOwner,
  oldestMlsSeq,
  removeMlsDevice,
  touchConversation,
  touchMlsDevice,
  type MlsGroup,
  type MlsLogEntry,
  type MlsWelcomeFor,
} from "../../db";
import { spamFilter } from "../../moderation/spamFilter";
import { isSpamExempt, spamRefusal, timeOutSpammer } from "../../moderation/spamTimeout";
import { textMuteError, textMuteFor } from "../../moderation/textMute";
import { mayInChannel } from "../../services/channelPermissions";
import { fileReadVerdict } from "../../services/fileAccess";
import { asBytes, groupInfoPeople, parseGroupInfo, parseGroupMessage, parseKeyPackage, parseWelcome } from "../../services/mlsWire";
import { pushNotify } from "../../services/push";
import { messagePreview } from "../../services/pushPreview";
import { SEALED_MAX_LENGTH } from "../../utils/messageLimits";
import { appendCachedMessage } from "../utils/messageCache";
import { formatMlsPlaceholder, SYSTEM_SENDER_ID } from "../utils/systemMessages";
import { checkRateLimit, type RateLimitRule } from "../../utils/rateLimiter";
import { requireAuth, type AuthResult } from "../middleware/auth";
import { CONTACT_REFUSALS, mayMessage, peerOf } from "../utils/contactGate";
import { DENIAL_RESPONSES, resolveConversationAccess } from "../utils/conversationAccess";
import { socketIsIdentified } from "../utils/standing";
import { directConversationViews } from "./dm";
import type { EventHandlerMap, HandlerContext } from "./types";

/**
 * The MLS delivery service (GRYT-1500, stage 1 of docs/mls-design.md in the crypto repo).
 * Every request answers through its ack as `{ ok: true, ... }` or `{ ok: false, error, message }`.
 */

type Reply = Record<string, unknown> & { ok: boolean };
type Ack = (reply: Reply) => void;

const DEVICE_ID = /^[A-Za-z0-9_-]{1,64}$/;
/* The relay's own preview shape. Anything else is dropped and that phone gets the fixed text. */
const SEALED_PREVIEW = /^[A-Za-z0-9_-]{40,2048}$/;
const MAX_SEALED_PREVIEWS = 64;

function sealedPreviews(raw: unknown): Map<string, string> | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out = new Map<string, string>();
  for (const p of raw.slice(0, MAX_SEALED_PREVIEWS) as { deviceId?: unknown; blob?: unknown }[]) {
    if (typeof p?.deviceId === "string" && DEVICE_ID.test(p.deviceId) && typeof p.blob === "string" && SEALED_PREVIEW.test(p.blob)) out.set(p.deviceId, p.blob);
  }
  return out;
}
/** 1 to 64 bytes, lower-case hex. RFC 9420 leaves the length to the application. */
const GROUP_ID = /^(?:[0-9a-f]{2}){1,64}$/;

/** A suite 1 KeyPackage is about 330 bytes plus the device certificate in its credential. */
const MAX_KEY_PACKAGE_BYTES = 16 * 1024;
/** A DM commit adds at most ten devices; a Welcome carries the tree for all of them. */
const MAX_HANDSHAKE_BYTES = 256 * 1024;
/** socket.io-parser closes the connection on a packet with more than ten binary parts,
    so no reply carries more (GRYT-1528). Nine where the count is ours to pick. */
const MAX_BINARY_PARTS = 10;
const MAX_LOG_PAGE = MAX_BINARY_PARTS;
const MAX_CLAIM_DEVICES = MAX_BINARY_PARTS - 1;
const MAX_SYNC_WELCOMES = MAX_BINARY_PARTS - 1;

/** A new device tops up after each of a link's Welcomes; a device stores 20 unclaimed at most, so the burst can't pile up. */
const RL_PUBLISH: RateLimitRule = { limit: 100, windowMs: 60_000, scorePerAction: 1, maxScore: 80, scoreDecayMs: 6000 };
/** Every claim uses up somebody else's packages, so it is the one to hold back. */
const RL_CLAIM: RateLimitRule = { limit: 20, windowMs: 60_000, scorePerAction: 1, maxScore: 10, scoreDecayMs: 3000 };
const RL_COMMIT: RateLimitRule = { limit: 30, windowMs: 60_000, scorePerAction: 1, maxScore: 15, scoreDecayMs: 2000 };
/** Linking a device adds it to every DM at once (20 at a time), and spends only your own packages. */
const RL_OWN_DEVICE: RateLimitRule = { limit: 120, windowMs: 60_000, scorePerAction: 1, maxScore: 60, scoreDecayMs: 1000 };
/** Every commit is followed by one, so it needs at least the commits' room. */
const RL_GROUP_INFO: RateLimitRule = { limit: 120, windowMs: 60_000, scorePerAction: 1, maxScore: 60, scoreDecayMs: 1000 };
/** chat:send's numbers, under its own key so MLS and sealed sends don't share one budget. */
const RL_SEND: RateLimitRule = { limit: 20, windowMs: 10_000, banMs: 30_000, scorePerAction: 1, maxScore: 10, scoreDecayMs: 2000 };
/** Each request has the members' apps claim a package and commit. */
const RL_ADD_REQUEST: RateLimitRule = { limit: 10, windowMs: 60_000, scorePerAction: 1, maxScore: 5, scoreDecayMs: 6000 };
/** A 50-DM link reads about 200 times in a few seconds across both devices: log pages, syncs and Welcome acks. */
const RL_READ: RateLimitRule = { limit: 300, windowMs: 60_000, scorePerAction: 0.2, maxScore: 60, scoreDecayMs: 500 };

const fail = (error: string, message: string, extra: Record<string, unknown> = {}): Reply => ({
  ok: false,
  error,
  message,
  ...extra,
});

function groupView(g: MlsGroup): Record<string, unknown> {
  return { conversationId: g.conversationId, groupId: g.groupId, epoch: g.epoch, headSeq: g.headSeq };
}

function entryView(conversationId: string, e: MlsLogEntry): Record<string, unknown> {
  return {
    conversationId,
    groupId: e.groupId,
    seq: e.seq,
    kind: e.kind,
    epoch: e.epoch,
    senderServerUserId: e.senderServerUserId,
    senderDeviceId: e.senderDeviceId,
    data: Buffer.from(e.data),
    createdAt: e.createdAt,
  };
}

/* Asks to be added, kept until a Welcome reaches that device, for members whose apps were closed.
   shortcut: in memory, so a restart drops them; the waiting device asks again within a minute. */
const ADD_ASK_TTL_MS = 24 * 60 * 60_000;
const addAsks = new Map<string, Map<string, { serverUserId: string; at: number }>>();

function openAddAsks(conversationId: string): { serverUserId: string; deviceId: string }[] {
  const asks = addAsks.get(conversationId);
  if (!asks) return [];
  for (const [deviceId, a] of asks) if (Date.now() - a.at > ADD_ASK_TTL_MS) asks.delete(deviceId);
  if (asks.size === 0) addAsks.delete(conversationId);
  return [...asks].map(([deviceId, a]) => ({ serverUserId: a.serverUserId, deviceId }));
}

export function registerMlsHandlers(ctx: HandlerContext): EventHandlerMap {
  const { io, socket, clientId, clientsInfo, serverId, sfuClient, getClientIp } = ctx;

  function socketsOf(serverUserIds: Iterable<string>): string[] {
    const wanted = new Set(serverUserIds);
    return Object.entries(clientsInfo)
      .filter(([cid, ci]) => socketIsIdentified(clientsInfo, cid) && wanted.has(ci.serverUserId))
      .map(([cid]) => cid);
  }

  function emitTo(socketIds: string[], event: string, payload: unknown): void {
    for (const cid of socketIds) io.sockets.sockets.get(cid)?.emit(event, payload);
  }

  /* Rate limit, then the token. Null once the refusal has gone back through the ack. */
  function limited(event: string, rule: RateLimitRule, ack: Ack): boolean {
    const rl = checkRateLimit(event, clientsInfo[clientId]?.serverUserId, getClientIp(), rule);
    if (!rl.allowed) ack(fail("rate_limited", `Too fast. Wait ${Math.ceil((rl.retryAfterMs || 0) / 1000)}s.`, { retryAfterMs: rl.retryAfterMs }));
    return !rl.allowed;
  }

  async function begin(
    event: string,
    rule: RateLimitRule,
    payload: { accessToken?: string } | undefined,
    ack: Ack,
  ): Promise<AuthResult | null> {
    if (limited(event, rule, ack)) return null;
    if (!payload || typeof payload !== "object") {
      ack(fail("invalid_payload", "Invalid payload"));
      return null;
    }
    const auth = await requireAuth(socket, payload);
    if (!auth) ack(fail("unauthenticated", "Sign in to this server first."));
    return auth;
  }

  /* One-to-one DMs only in stage 1; group DMs are stage 2 and bring their own checks. */
  async function dmOf(conversationId: unknown, serverUserId: string, ack: Ack): Promise<string[] | null> {
    if (typeof conversationId !== "string" || !conversationId) {
      ack(fail("invalid_payload", "conversationId is required."));
      return null;
    }
    const access = await resolveConversationAccess(conversationId, serverUserId);
    if (!access.allowed) {
      const { error, message } = DENIAL_RESPONSES[access.reason];
      ack(fail(error, message));
      return null;
    }
    if (access.kind !== "dm" || access.group) {
      ack(fail("not_supported", "Only one-to-one direct messages use MLS so far."));
      return null;
    }
    return access.memberIds;
  }

  function ownDevice(auth: AuthResult, deviceId: unknown, ack: Ack, mustExist = true): deviceId is string {
    if (typeof deviceId !== "string" || !DEVICE_ID.test(deviceId)) {
      ack(fail("invalid_device", "deviceId has to be 1 to 64 letters, digits, - or _."));
      return false;
    }
    if (isRemovedMlsDevice(auth.tokenPayload.serverUserId, deviceId)) {
      ack(fail("device_removed", "You removed this device from encrypted messages here."));
      return false;
    }
    if (mustExist && !isMlsDevice(auth.tokenPayload.serverUserId, deviceId)) {
      ack(fail("unknown_device", "Publish KeyPackages from this device first."));
      return false;
    }
    return true;
  }

  /* What chat:send asks before a DM goes out, minus what needs the text. Null is yes. */
  async function sendRefusal(auth: AuthResult, conversationId: string, memberIds: string[]): Promise<Reply | null> {
    const self = auth.tokenPayload.serverUserId;
    const mute = await textMuteFor(self);
    if (mute.muted) return { ok: false, ...textMuteError(mute) };
    if (!(await mayInChannel(conversationId, self, "send_messages", auth.tokenPayload.grytUserId))) {
      return fail("forbidden", "You don't have permission to send messages on this server.", { permission: "send_messages" });
    }
    return writeRefusal(auth, memberIds);
  }

  /* Anything that reaches the other person: a message, or taking their KeyPackages. */
  async function writeRefusal(auth: AuthResult, memberIds: string[]): Promise<Reply | null> {
    const self = auth.tokenPayload.serverUserId;
    const cfg = await getServerConfig().catch(() => null);
    if (cfg && cfg.allow_dms === false) return fail("dms_disabled", "Direct messages are turned off on this server");
    if (!auth.permissions.has("send_direct_messages")) {
      return fail("forbidden", "You do not have permission to send direct messages here.", { permission: "send_direct_messages" });
    }
    const peer = peerOf(memberIds, self);
    if (peer && !(await mayMessage(self, peer))) return { ok: false, ...CONTACT_REFUSALS.messages };
    return null;
  }

  /* Metadata only, as for sealed DMs: who, how often, how big. */
  async function droppedAsSpam(auth: AuthResult, conversationId: string, memberIds: string[], size: number, newConversation: boolean, attachments: number): Promise<Reply | null> {
    const cfg = await getServerConfig().catch(() => null);
    if (cfg && cfg.spam_filter_enabled === false) return null;
    if (isSpamExempt({ isOwner: auth.isOwner, permissions: auth.permissions, grytUserId: auth.tokenPayload.grytUserId })) return null;
    const user = await getUserByServerId(auth.tokenPayload.serverUserId);
    if (!user) return fail("unknown_member", "User not found. Please rejoin.");

    const sensitivity = cfg?.spam_filter_sensitivity ?? "normal";
    const verdict = spamFilter.evaluate(
      { id: user.server_user_id, memberSince: user.created_at },
      {
        kind: "dm",
        conversationId,
        recipients: memberIds.filter((id) => id !== user.server_user_id),
        size,
        newConversation,
        attachments,
      },
      sensitivity,
    );
    if (!verdict.spam) return null;
    const { until } = await timeOutSpammer({
      io, clientsInfo, sfuClient, serverId, serverUserId: user.server_user_id, verdict, sensitivity, where: "dm",
    });
    return { ok: false, ...spamRefusal(until) };
  }

  /* chat:send's rules for a sealed DM's files (GRYT-1523): the permission, the count, and
     each one a file the sender can already read and under the size cap. Null is yes. */
  async function attachmentRefusal(auth: AuthResult, conversationId: string, ids: string[]): Promise<Reply | null> {
    if (ids.length === 0) return null;
    if (ids.length > MAX_ATTACHMENTS_PER_MESSAGE) {
      return fail("too_many_attachments", `A message can carry at most ${MAX_ATTACHMENTS_PER_MESSAGE} files.`);
    }
    if (!(await mayInChannel(conversationId, auth.tokenPayload.serverUserId, "attach_files", auth.tokenPayload.grytUserId))) {
      return fail("forbidden", "You do not have permission to attach files here.", { permission: "attach_files" });
    }
    const cfg = await getServerConfig().catch(() => null);
    const maxBytes = typeof cfg?.upload_max_bytes === "number" ? cfg.upload_max_bytes : DEFAULT_UPLOAD_MAX_BYTES;
    const files = await getFilesByIds(ids);
    for (const id of ids) {
      const f = files.get(id);
      if (!f || (await fileReadVerdict(id, auth.tokenPayload.serverUserId, auth.tokenPayload.grytUserId)) !== "allowed") {
        return fail("attachment_not_found", `Attachment not found: ${id}`);
      }
      if (typeof maxBytes === "number" && maxBytes > 0 && f.size != null && f.size > maxBytes) {
        return fail("attachment_too_large", `File "${f.original_name || id}" is too large. Max ${(maxBytes / (1024 * 1024)).toFixed(1)}MB.`);
      }
    }
    return null;
  }

  /* Every device of a member, or refused: a group can only grow by its own people. */
  function memberDevicesFor(refs: string[], memberIds: string[]): { serverUserId: string; deviceId: string }[] | null {
    const members = new Set(memberIds);
    const owners = [];
    for (const ref of refs) {
      const owner = mlsKeyPackageOwner(ref);
      if (!owner || !members.has(owner.serverUserId)) return null;
      owners.push(owner);
    }
    return owners;
  }

  /* Commits always arrive, or the reader's group state falls behind. Anything else
     skips people who blocked the sender, as chat:send does. */
  async function fanOut(memberIds: string[], entry: MlsLogEntry, conversationId: string): Promise<void> {
    let audience = memberIds;
    if (entry.kind !== "commit") {
      const blockers = await blockersOfSender(entry.senderServerUserId);
      audience = memberIds.filter((id) => id === entry.senderServerUserId || !blockers.has(id));
    }
    const recipients = socketsOf(audience);
    emitTo(recipients, "mls:message", entryView(conversationId, entry));
  }

  /* The line apps from before MLS show instead (GRYT-1508). Not to the sender's own
     sockets: their old apps find it in history, and aren't notified about themselves. */
  async function writePlaceholder(self: string, memberIds: string[], conversationId: string, seq: number, createdAt: string): Promise<void> {
    const sender = await getUserByServerId(self);
    if (!sender) return;
    const msg = await insertMessage({
      conversation_id: conversationId,
      sender_server_id: SYSTEM_SENDER_ID,
      text: formatMlsPlaceholder(sender.nickname, sender.server_user_id),
      attachments: null,
      reactions: null,
      mls_placeholder: { seq, sender_server_id: sender.server_user_id },
      created_at: new Date(createdAt),
    });
    appendCachedMessage(conversationId, msg);
    const blockers = await blockersOfSender(sender.server_user_id);
    const audience = memberIds.filter((id) => id !== sender.server_user_id && !blockers.has(id));
    emitTo(socketsOf(audience), "chat:new", { ...msg, sender_nickname: "System", sender_avatar_file_id: undefined });
  }

  /* Whoever shares a DM with them adds the new device the next time they send. */
  async function announceDevices(serverUserId: string): Promise<void> {
    const people = new Set([serverUserId]);
    for (const c of await listConversationsForUser(serverUserId)) {
      for (const id of c.other_server_user_ids) people.add(id);
    }
    const recipients = socketsOf(people);
    emitTo(recipients, "mls:devices:changed", { serverUserId });
  }

  return {
    "mls:keypackages:publish": async (
      payload: { accessToken: string; deviceId: string; keyPackages?: unknown[]; lastResort?: unknown },
      ack: Ack,
    ) => {
      ack = typeof ack === "function" ? ack : () => {};
      try {
        const auth = await begin("mls:keypackages:publish", RL_PUBLISH, payload, ack);
        if (!auth || !ownDevice(auth, payload.deviceId, ack, false)) return;
        const self = auth.tokenPayload.serverUserId;

        const regular = Array.isArray(payload.keyPackages) ? payload.keyPackages : [];
        const raw = [...regular.map((b) => ({ b, lastResort: false }))];
        if (payload.lastResort !== undefined && payload.lastResort !== null) raw.push({ b: payload.lastResort, lastResort: true });
        if (raw.length === 0 || regular.length > MLS_MAX_KEY_PACKAGES) {
          ack(fail("invalid_payload", `Send 1 to ${MLS_MAX_KEY_PACKAGES} KeyPackages, plus a last-resort one if you like.`));
          return;
        }

        const packages = [];
        for (const { b, lastResort } of raw) {
          const bytes = asBytes(b);
          if (!bytes || bytes.length > MAX_KEY_PACKAGE_BYTES) {
            ack(fail("invalid_key_package", "Each KeyPackage has to be binary and under 16 kB."));
            return;
          }
          const parsed = await parseKeyPackage(bytes);
          if (!parsed.ok) {
            const { error, message, serverTime } = parsed;
            ack(fail(error, message, serverTime === undefined ? {} : { serverTime }));
            return;
          }
          if (parsed.deviceId !== payload.deviceId) {
            ack(fail("device_mismatch", "That KeyPackage's device certificate names another device."));
            return;
          }
          packages.push({ ref: parsed.ref, data: bytes, lastResort, notBefore: parsed.notBefore, notAfter: parsed.notAfter });
        }

        const isNew = !isMlsDevice(self, payload.deviceId);
        const touched = touchMlsDevice(self, payload.deviceId);
        if (touched === "device_removed") {
          ack(fail("device_removed", "You removed this device from encrypted messages here."));
          return;
        }
        if (touched === "too_many_devices") {
          ack(fail("too_many_devices", `You have ${MLS_MAX_DEVICES} devices using encrypted messages here. Remove one in Settings first.`));
          return;
        }
        const result = addMlsKeyPackages(self, payload.deviceId, packages);
        ack({ ok: true, ...result });
        if (isNew) await announceDevices(self);
      } catch (err) {
        consola.error("mls:keypackages:publish failed", err);
        ack(fail("failed", "Could not store the KeyPackages"));
      }
    },

    /** Your own devices with no conversation named; with one, every member's device ids. */
    "mls:devices": async (payload: { accessToken: string; conversationId?: string }, ack: Ack) => {
      ack = typeof ack === "function" ? ack : () => {};
      try {
        const auth = await begin("mls:read", RL_READ, payload, ack);
        if (!auth) return;
        const self = auth.tokenPayload.serverUserId;
        if (payload.conversationId === undefined) {
          // Each with its last-resort KeyPackage, so your other devices can read its signed name.
          const named = lastResortMlsKeyPackages(self);
          ack({ ok: true, devices: listMlsDevices([self]).map((d) => ({ ...d, lastResortKeyPackage: named.get(d.deviceId) ?? null })) });
          return;
        }
        const memberIds = await dmOf(payload.conversationId, self, ack);
        if (!memberIds) return;
        const previewKeys = dmPreviewKeys(memberIds);
        const devices = listMlsDevices(memberIds).map((d) => {
          const p = previewKeys.get(d.deviceId);
          return { serverUserId: d.serverUserId, deviceId: d.deviceId, ...(p ? { dmPreviewKey: p.key, dmPreviewSig: p.sig } : {}) };
        });
        ack({ ok: true, devices });
      } catch (err) {
        consola.error("mls:devices failed", err);
        ack(fail("failed", "Could not list devices"));
      }
    },

    "mls:device:remove": async (payload: { accessToken: string; deviceId: string }, ack: Ack) => {
      ack = typeof ack === "function" ? ack : () => {};
      try {
        const auth = await begin("mls:keypackages:publish", RL_PUBLISH, payload, ack);
        if (!auth || !ownDevice(auth, payload.deviceId, ack)) return;
        removeMlsDevice(auth.tokenPayload.serverUserId, payload.deviceId);
        ack({ ok: true });
        await announceDevices(auth.tokenPayload.serverUserId);
      } catch (err) {
        consola.error("mls:device:remove failed", err);
        ack(fail("failed", "Could not remove the device"));
      }
    },

    /**
     * One KeyPackage for each device named, or for every device in the conversation
     * except the caller's. Handed out once; a device with none left is listed as missing.
     */
    "mls:keypackages:claim": async (
      payload: { accessToken: string; conversationId: string; deviceId: string; devices?: { serverUserId: string; deviceId: string }[] },
      ack: Ack,
    ) => {
      ack = typeof ack === "function" ? ack : () => {};
      try {
        const me = clientsInfo[clientId]?.serverUserId;
        const own = !!me && Array.isArray(payload?.devices) && payload.devices.length > 0 && payload.devices.every((d) => d?.serverUserId === me);
        const auth = await begin(own ? "mls:keypackages:claim:own" : "mls:keypackages:claim", own ? RL_OWN_DEVICE : RL_CLAIM, payload, ack);
        if (!auth || !ownDevice(auth, payload.deviceId, ack)) return;
        const self = auth.tokenPayload.serverUserId;
        const memberIds = await dmOf(payload.conversationId, self, ack);
        if (!memberIds) return;

        const known = listMlsDevices(memberIds);
        let targets = known.filter((d) => !(d.serverUserId === self && d.deviceId === payload.deviceId));
        if (payload.devices !== undefined) {
          if (!Array.isArray(payload.devices)) {
            ack(fail("invalid_payload", "devices has to be a list."));
            return;
          }
          const asked = new Set(payload.devices.map((d) => `${d?.serverUserId}\u0000${d?.deviceId}`));
          targets = targets.filter((d) => asked.has(`${d.serverUserId}\u0000${d.deviceId}`));
        }
        // A DM has nine other devices at most, so `more` is for later stages; name them to get them.
        const more = targets.slice(MAX_CLAIM_DEVICES).map((d) => ({ serverUserId: d.serverUserId, deviceId: d.deviceId }));
        targets = targets.slice(0, MAX_CLAIM_DEVICES);

        const peers = new Set(targets.map((d) => d.serverUserId).filter((id) => id !== self));
        if (peers.size > 0) {
          const refusal = await writeRefusal(auth, memberIds);
          if (refusal) {
            ack(refusal);
            return;
          }
          for (const peer of peers) {
            const user = await getUserByServerId(peer);
            // As dm:open answers it, so a block reads the same as somebody who isn't there.
            if (!user || (await eitherHasBlocked(auth.tokenPayload.grytUserId, user.gryt_user_id))) {
              ack(fail("unknown_member", "That person is not a member of this server"));
              return;
            }
          }
        }

        const keyPackages = [];
        const missing = [];
        for (const d of targets) {
          const kp = claimMlsKeyPackage(d.serverUserId, d.deviceId);
          if (kp) {
            keyPackages.push({ serverUserId: d.serverUserId, deviceId: d.deviceId, keyPackage: Buffer.from(kp.data), lastResort: kp.lastResort });
          } else {
            missing.push({ serverUserId: d.serverUserId, deviceId: d.deviceId });
          }
        }
        ack({ ok: true, keyPackages, missing, more });
      } catch (err) {
        consola.error("mls:keypackages:claim failed", err);
        ack(fail("failed", "Could not hand out KeyPackages"));
      }
    },

    /** The first group for a conversation wins. The loser drops its own and waits for a Welcome. */
    "mls:group:create": async (payload: { accessToken: string; conversationId: string; groupId: string }, ack: Ack) => {
      ack = typeof ack === "function" ? ack : () => {};
      try {
        const auth = await begin("mls:commit", RL_COMMIT, payload, ack);
        if (!auth) return;
        const self = auth.tokenPayload.serverUserId;
        const memberIds = await dmOf(payload.conversationId, self, ack);
        if (!memberIds) return;
        if (typeof payload.groupId !== "string" || !GROUP_ID.test(payload.groupId)) {
          ack(fail("invalid_group_id", "groupId has to be 1 to 64 bytes of lower-case hex."));
          return;
        }

        const result = createMlsGroup(payload.groupId, payload.conversationId, self);
        if (result.created) ack({ ok: true, group: groupView(result.group) });
        else if (result.group) ack(fail("group_exists", "This conversation already has a group.", { group: groupView(result.group) }));
        else ack(fail("group_id_taken", "Pick another group id."));
      } catch (err) {
        consola.error("mls:group:create failed", err);
        ack(fail("failed", "Could not create the group"));
      }
    },

    /* A fresh group when every device in the old one is gone, so nobody could add anyone. Proven from
       the stored GroupInfo, or without one, by every listed device registering after its last change. */
    "mls:group:replace": async (
      payload: { accessToken: string; conversationId: string; deviceId: string; oldGroupId: string; groupId: string },
      ack: Ack,
    ) => {
      ack = typeof ack === "function" ? ack : () => {};
      try {
        const auth = await begin("mls:commit", RL_COMMIT, payload, ack);
        if (!auth || !ownDevice(auth, payload.deviceId, ack)) return;
        const self = auth.tokenPayload.serverUserId;
        const memberIds = await dmOf(payload.conversationId, self, ack);
        if (!memberIds) return;
        if (typeof payload.groupId !== "string" || !GROUP_ID.test(payload.groupId)) {
          ack(fail("invalid_group_id", "groupId has to be 1 to 64 bytes of lower-case hex."));
          return;
        }
        const group = getMlsGroupForConversation(payload.conversationId);
        if (!group || group.groupId !== payload.oldGroupId) {
          ack(fail("stale_group", "That isn't this conversation's group anymore.", group ? { group: groupView(group) } : {}));
          return;
        }
        const info = getMlsGroupInfo(group.groupId);
        const tree = info ? groupInfoPeople(info.data) : null;
        const registered = listMlsDevices(memberIds);
        const headAt = tree ? null : mlsGroupHeadAt(group);
        const abandoned = tree
          ? ![...tree.devices].some((d) => registered.some((r) => r.deviceId === d))
          : !!headAt && registered.every((r) => r.createdAt > headAt);
        if (!abandoned) {
          ack(fail("not_abandoned", "Somebody in this group can still add devices."));
          return;
        }
        const result = replaceMlsGroup(payload.conversationId, group.groupId, payload.groupId, self);
        if (result.replaced) ack({ ok: true, group: groupView(result.group) });
        else ack(fail("stale_group", "That isn't this conversation's group anymore.", result.group ? { group: groupView(result.group) } : {}));
      } catch (err) {
        consola.error("mls:group:replace failed", err);
        ack(fail("failed", "Could not replace the group"));
      }
    },

    /**
     * A commit built on the group's current epoch, with the Welcome for anybody it adds.
     * Any other epoch is refused with the current one, and the client catches up and retries.
     */
    "mls:commit": async (
      payload: { accessToken: string; conversationId: string; deviceId: string; commit: unknown; welcome?: unknown },
      ack: Ack,
    ) => {
      ack = typeof ack === "function" ? ack : () => {};
      try {
        // Under the own-device budget until it's parsed; anything but adding your own devices pays RL_COMMIT too.
        const auth = await begin("mls:commit:any", RL_OWN_DEVICE, payload, ack);
        if (!auth || !ownDevice(auth, payload.deviceId, ack)) return;
        const self = auth.tokenPayload.serverUserId;
        const memberIds = await dmOf(payload.conversationId, self, ack);
        if (!memberIds) return;
        const group = getMlsGroupForConversation(payload.conversationId);
        if (!group) {
          ack(fail("no_group", "This conversation has no group yet."));
          return;
        }

        const commit = asBytes(payload.commit);
        const welcome = payload.welcome == null ? null : asBytes(payload.welcome);
        if (!commit || commit.length > MAX_HANDSHAKE_BYTES || (payload.welcome != null && (!welcome || welcome.length > MAX_HANDSHAKE_BYTES))) {
          ack(fail("invalid_payload", "commit and welcome have to be binary and under 256 kB."));
          return;
        }

        const parsed = await parseGroupMessage(commit);
        if (!parsed.ok) {
          ack(fail(parsed.error, parsed.message));
          return;
        }
        if (parsed.kind !== "commit") {
          ack(fail("not_a_commit", "Send proposals and application messages with mls:send."));
          return;
        }
        if (parsed.groupId !== group.groupId) {
          ack(fail("wrong_group", "That commit is for another group.", { group: groupView(group) }));
          return;
        }
        const added = memberDevicesFor(parsed.addedRefs, memberIds);
        if (!added) {
          ack(fail("not_a_member_device", "A commit here can only add devices of people in the conversation."));
          return;
        }
        const ownAdd = added.length > 0 && added.every((d) => d.serverUserId === self) && parsed.otherProposals === 0 && parsed.referencedProposals === 0;
        if (!ownAdd && limited("mls:commit", RL_COMMIT, ack)) return;
        if (parsed.joinerDeviceId !== undefined && (parsed.joinerDeviceId !== payload.deviceId || welcome)) {
          ack(fail("not_own_device", "A device joining by itself can only bring itself in, and makes no Welcome."));
          return;
        }
        // Members refuse a join by someone with no leaf left, and nobody gets past a commit they refuse.
        if (parsed.joinerPersonKey !== undefined) {
          const stored = getMlsGroupInfo(group.groupId);
          const tree = stored?.epoch === parsed.epoch ? groupInfoPeople(stored.data) : null;
          if (!tree?.people.has(parsed.joinerPersonKey)) {
            ack(fail("not_in_group", "None of this person's devices is in the group any more, so a member has to add this one."));
            return;
          }
        }

        const welcomes: MlsWelcomeFor[] = [];
        if (welcome) {
          const w = parseWelcome(welcome);
          if (!w.ok) {
            ack(fail(w.error, w.message));
            return;
          }
          const devices = memberDevicesFor(w.recipients, memberIds);
          if (!devices) {
            ack(fail("not_a_member_device", "That Welcome is for somebody outside the conversation."));
            return;
          }
          const seen = new Set<string>();
          for (const d of devices) {
            const key = `${d.serverUserId}\u0000${d.deviceId}`;
            if (seen.has(key)) continue;
            seen.add(key);
            welcomes.push({ ...d, data: welcome });
          }
        }

        const result = appendMlsCommit(
          { groupId: group.groupId, epoch: parsed.epoch, senderServerUserId: self, senderDeviceId: payload.deviceId, data: commit },
          welcomes,
        );
        if (!result.accepted) {
          if (result.reason === "stale_epoch") {
            ack(fail("stale_epoch", "Another commit got there first. Fetch the log and try again.", { epoch: result.epoch, headSeq: result.headSeq }));
          } else {
            ack(fail("no_group", "This conversation has no group yet."));
          }
          return;
        }

        const accepted = { ok: true, seq: result.seq, epoch: result.epoch };
        if (result.duplicate) {
          ack(accepted);
          return;
        }

        const entry: MlsLogEntry = {
          groupId: group.groupId, seq: result.seq, kind: "commit", epoch: parsed.epoch,
          senderServerUserId: self, senderDeviceId: payload.deviceId, data: commit, createdAt: result.createdAt,
        };
        await fanOut(memberIds, entry, payload.conversationId);
        welcomes.forEach((w, i) => {
          addAsks.get(payload.conversationId)?.delete(w.deviceId);
          const recipients = socketsOf([w.serverUserId]);
          emitTo(recipients, "mls:welcome", {
            welcomeId: result.welcomeIds[i],
            conversationId: payload.conversationId,
            groupId: group.groupId,
            deviceId: w.deviceId,
            data: Buffer.from(w.data),
            createdAt: result.createdAt,
          });
        });
        ack(accepted);
      } catch (err) {
        consola.error("mls:commit failed", err);
        ack(fail("failed", "Could not accept the commit"));
      }
    },

    /** An application message (PrivateMessage) or a proposal (PublicMessage). */
    "mls:send": async (
      payload: { accessToken: string; conversationId: string; deviceId: string; message: unknown; placeholder?: unknown; attachmentIds?: unknown; previews?: unknown },
      ack: Ack,
    ) => {
      ack = typeof ack === "function" ? ack : () => {};
      try {
        const auth = await begin("mls:send", RL_SEND, payload, ack);
        if (!auth || !ownDevice(auth, payload.deviceId, ack)) return;
        if (payload.placeholder !== undefined && typeof payload.placeholder !== "boolean") {
          ack(fail("invalid_payload", "placeholder has to be true or false."));
          return;
        }
        const raw = payload.attachmentIds;
        if (raw !== undefined && (!Array.isArray(raw) || !raw.every((id) => typeof id === "string" && id.length > 0 && id.length <= 128))) {
          ack(fail("invalid_payload", "attachmentIds has to be a list of upload ids."));
          return;
        }
        const attachmentIds = [...new Set((raw ?? []) as string[])];
        const self = auth.tokenPayload.serverUserId;
        const memberIds = await dmOf(payload.conversationId, self, ack);
        if (!memberIds) return;
        const group = getMlsGroupForConversation(payload.conversationId);
        if (!group) {
          ack(fail("no_group", "This conversation has no group yet."));
          return;
        }

        const bytes = asBytes(payload.message);
        if (!bytes || bytes.length > SEALED_MAX_LENGTH) {
          ack(fail("invalid_payload", "message has to be binary and under 64 kB."));
          return;
        }
        const parsed = await parseGroupMessage(bytes);
        if (!parsed.ok) {
          ack(fail(parsed.error, parsed.message));
          return;
        }
        if (parsed.kind === "commit") {
          ack(fail("use_commit", "Send commits with mls:commit, so they're ordered."));
          return;
        }
        if (parsed.groupId !== group.groupId) {
          ack(fail("wrong_group", "That message is for another group.", { group: groupView(group) }));
          return;
        }
        if (!memberDevicesFor(parsed.addedRefs, memberIds)) {
          ack(fail("not_a_member_device", "A proposal here can only add devices of people in the conversation."));
          return;
        }

        const application = parsed.kind === "application";
        if (!application && attachmentIds.length > 0) {
          ack(fail("invalid_payload", "Only an application message can carry files."));
          return;
        }
        let wasEmpty = false;
        if (application) {
          const refusal =
            (await sendRefusal(auth, payload.conversationId, memberIds)) ??
            (await attachmentRefusal(auth, payload.conversationId, attachmentIds));
          if (refusal) {
            ack(refusal);
            return;
          }
          wasEmpty = !(await getConversation(payload.conversationId))?.last_message_at;
          const spam = await droppedAsSpam(auth, payload.conversationId, memberIds, bytes.length, wasEmpty, attachmentIds.length);
          if (spam) {
            ack(spam);
            return;
          }
        }

        const result = appendMlsMessage(parsed.kind, {
          groupId: group.groupId, epoch: parsed.epoch, senderServerUserId: self, senderDeviceId: payload.deviceId, data: bytes,
          attachmentIds,
        });
        if (!result.accepted) {
          if (result.reason === "future_epoch") ack(fail("future_epoch", "That epoch hasn't happened yet.", { epoch: result.epoch }));
          else ack(fail("no_group", "This conversation has no group yet."));
          return;
        }
        if (result.duplicate) {
          ack({ ok: true, seq: result.seq });
          return;
        }

        if (application) {
          await touchConversation(payload.conversationId, new Date(result.createdAt)).catch((err) =>
            consola.warn("touchConversation failed", payload.conversationId, err),
          );
          // The first message is what puts the conversation in the other person's list.
          if (wasEmpty) {
            for (const id of memberIds) {
              const view = (await directConversationViews(id)).find((v) => v.conversation_id === payload.conversationId);
              const recipients = socketsOf([id]);
              if (view) emitTo(recipients, "dm:opened", view);
            }
          }
        }
        await fanOut(memberIds, {
          groupId: group.groupId, seq: result.seq, kind: parsed.kind, epoch: parsed.epoch,
          senderServerUserId: self, senderDeviceId: payload.deviceId, data: bytes, createdAt: result.createdAt,
        }, payload.conversationId);
        // A reaction, edit or delete says false, or old apps show a line for each one.
        if (application && payload.placeholder !== false) {
          try {
            const blockers = await blockersOfSender(self);
            // Who and which server, never what: the server can't read an MLS message (GRYT-1688).
            const preview = async () => messagePreview({ sender: (await getUserByServerId(self))?.nickname, body: "New direct message", conversationId: payload.conversationId });
            pushNotify(clientsInfo, memberIds.filter((id) => id !== self && !blockers.has(id)), "dm", payload.conversationId, { preview, sealedFor: sealedPreviews(payload.previews) });
          } catch (err) {
            consola.warn("mls push failed", payload.conversationId, err);
          }
          await writePlaceholder(self, memberIds, payload.conversationId, result.seq, result.createdAt).catch((err) =>
            consola.warn("mls placeholder failed", payload.conversationId, err),
          );
        }
        ack({ ok: true, seq: result.seq });
      } catch (err) {
        consola.error("mls:send failed", err);
        ack(fail("failed", "Could not send"));
      }
    },

    /**
     * Everything after the cursor, oldest first. `gap` says entries the cursor needed were
     * already swept, so the device has lost them and has to be re-added.
     */
    "mls:log:fetch": async (payload: { accessToken: string; conversationId: string; after: number; limit?: number }, ack: Ack) => {
      ack = typeof ack === "function" ? ack : () => {};
      try {
        const auth = await begin("mls:read", RL_READ, payload, ack);
        if (!auth) return;
        const self = auth.tokenPayload.serverUserId;
        const memberIds = await dmOf(payload.conversationId, self, ack);
        if (!memberIds) return;
        const after = payload.after;
        if (typeof after !== "number" || !Number.isSafeInteger(after) || after < 0) {
          ack(fail("invalid_payload", "after has to be a seq, 0 for the start."));
          return;
        }
        const limit = typeof payload.limit === "number" && payload.limit >= 1 ? Math.min(Math.floor(payload.limit), MAX_LOG_PAGE) : MAX_LOG_PAGE;
        const group = getMlsGroupForConversation(payload.conversationId);
        if (!group) {
          ack({ ok: true, group: null, entries: [], nextCursor: after, hasMore: false, gap: false });
          return;
        }

        const rows = listMlsLog(group.groupId, after, limit + 1);
        const page = rows.slice(0, limit);
        const blocked = await blockedServerIdsFor(self);
        const entries = page
          .filter((e) => e.kind === "commit" || !blocked.has(e.senderServerUserId))
          .map((e) => entryView(payload.conversationId, e));
        const oldest = oldestMlsSeq(group.groupId);
        const gap = after < group.headSeq && (oldest === null || oldest > after + 1);
        ack({
          ok: true,
          group: groupView(group),
          entries,
          nextCursor: page.length > 0 ? page[page.length - 1].seq : Math.max(after, gap ? group.headSeq : after),
          hasMore: rows.length > limit,
          gap,
        });
      } catch (err) {
        consola.error("mls:log:fetch failed", err);
        ack(fail("failed", "Could not read the log"));
      }
    },

    /** What a device needs on connect: its groups' heads, its Welcomes, and its package count. */
    "mls:sync": async (payload: { accessToken: string; deviceId: string }, ack: Ack) => {
      ack = typeof ack === "function" ? ack : () => {};
      try {
        const auth = await begin("mls:read", RL_READ, payload, ack);
        if (!auth || !ownDevice(auth, payload.deviceId, ack, false)) return;
        const self = auth.tokenPayload.serverUserId;
        const registered = isMlsDevice(self, payload.deviceId);
        if (registered) touchMlsDevice(self, payload.deviceId);
        // Oldest first, a page at a time. Acking them is what brings the next ones.
        const waiting = registered ? listMlsWelcomes(self, payload.deviceId) : [];

        ack({
          ok: true,
          registered,
          groups: listMlsGroupsForMember(self).map((g) => ({ ...groupView(g), oldestSeq: g.oldestSeq })),
          welcomes: waiting.slice(0, MAX_SYNC_WELCOMES).map((w) => ({ ...w, data: Buffer.from(w.data) })),
          moreWelcomes: waiting.length > MAX_SYNC_WELCOMES,
          keyPackages: { ...countMlsKeyPackages(self, payload.deviceId), target: MLS_MAX_KEY_PACKAGES },
        });
        if (!registered) return;
        for (const g of listMlsGroupsForMember(self)) {
          for (const a of openAddAsks(g.conversationId)) {
            if (a.deviceId !== payload.deviceId) socket.emit("mls:add:requested", { conversationId: g.conversationId, ...a });
          }
        }
      } catch (err) {
        consola.error("mls:sync failed", err);
        ack(fail("failed", "Could not sync"));
      }
    },

    /** A device of yours that isn't in the group asks the members' apps to add it (GRYT-1858). */
    "mls:add:request": async (payload: { accessToken: string; conversationId: string; deviceId: string }, ack: Ack) => {
      ack = typeof ack === "function" ? ack : () => {};
      try {
        const auth = await begin("mls:add:request", RL_ADD_REQUEST, payload, ack);
        if (!auth || !ownDevice(auth, payload.deviceId, ack)) return;
        const memberIds = await dmOf(payload.conversationId, auth.tokenPayload.serverUserId, ack);
        if (!memberIds) return;
        const refusal = await writeRefusal(auth, memberIds);
        if (refusal) {
          ack(refusal);
          return;
        }
        if (!getMlsGroupForConversation(payload.conversationId)) {
          ack(fail("no_group", "This conversation has no group yet."));
          return;
        }
        ack({ ok: true });
        const asks = addAsks.get(payload.conversationId) ?? new Map();
        asks.set(payload.deviceId, { serverUserId: auth.tokenPayload.serverUserId, at: Date.now() });
        addAsks.set(payload.conversationId, asks);
        emitTo(socketsOf(memberIds), "mls:add:requested", {
          conversationId: payload.conversationId,
          serverUserId: auth.tokenPayload.serverUserId,
          deviceId: payload.deviceId,
        });
      } catch (err) {
        consola.error("mls:add:request failed", err);
        ack(fail("failed", "Could not ask to be added"));
      }
    },

    /** A member's GroupInfo for the current epoch, so a device can join by itself (GRYT-1859). */
    "mls:groupinfo:put": async (payload: { accessToken: string; conversationId: string; deviceId: string; groupInfo: unknown }, ack: Ack) => {
      ack = typeof ack === "function" ? ack : () => {};
      try {
        const auth = await begin("mls:groupinfo:put", RL_GROUP_INFO, payload, ack);
        if (!auth || !ownDevice(auth, payload.deviceId, ack)) return;
        const memberIds = await dmOf(payload.conversationId, auth.tokenPayload.serverUserId, ack);
        if (!memberIds) return;
        const group = getMlsGroupForConversation(payload.conversationId);
        const bytes = asBytes(payload.groupInfo);
        if (!group || !bytes || bytes.length > MAX_HANDSHAKE_BYTES) {
          ack(fail(group ? "invalid_payload" : "no_group", group ? "groupInfo has to be binary and under 256 kB." : "This conversation has no group yet."));
          return;
        }
        const parsed = parseGroupInfo(bytes);
        if (!parsed.ok) {
          ack(fail(parsed.error, parsed.message));
          return;
        }
        if (parsed.groupId !== group.groupId || !setMlsGroupInfo(group.groupId, parsed.epoch, bytes)) {
          ack(fail("stale_epoch", "That GroupInfo isn't for this group's current epoch.", { group: groupView(group) }));
          return;
        }
        ack({ ok: true });
      } catch (err) {
        consola.error("mls:groupinfo:put failed", err);
        ack(fail("failed", "Could not store the GroupInfo"));
      }
    },

    "mls:groupinfo:get": async (payload: { accessToken: string; conversationId: string; deviceId: string }, ack: Ack) => {
      ack = typeof ack === "function" ? ack : () => {};
      try {
        const auth = await begin("mls:read", RL_READ, payload, ack);
        if (!auth || !ownDevice(auth, payload.deviceId, ack)) return;
        const memberIds = await dmOf(payload.conversationId, auth.tokenPayload.serverUserId, ack);
        if (!memberIds) return;
        const group = getMlsGroupForConversation(payload.conversationId);
        const info = group ? getMlsGroupInfo(group.groupId) : null;
        if (!group || !info || info.epoch !== group.epoch) {
          ack(fail(group ? "no_group_info" : "no_group", "There's nothing to join from yet."));
          return;
        }
        ack({ ok: true, epoch: info.epoch, groupInfo: Buffer.from(info.data) });
      } catch (err) {
        consola.error("mls:groupinfo:get failed", err);
        ack(fail("failed", "Could not read the GroupInfo"));
      }
    },

    /** Once a Welcome is processed and saved. Until then it stays, so a crash loses nothing. */
    "mls:welcome:ack": async (payload: { accessToken: string; deviceId: string; welcomeIds: string[] }, ack: Ack) => {
      ack = typeof ack === "function" ? ack : () => {};
      try {
        const auth = await begin("mls:read", RL_READ, payload, ack);
        if (!auth || !ownDevice(auth, payload.deviceId, ack)) return;
        if (!Array.isArray(payload.welcomeIds) || payload.welcomeIds.length > 100) {
          ack(fail("invalid_payload", "welcomeIds has to be a list of up to 100."));
          return;
        }
        const ids = payload.welcomeIds.filter((id): id is string => typeof id === "string");
        ack({ ok: true, deleted: deleteMlsWelcomes(auth.tokenPayload.serverUserId, payload.deviceId, ids) });
      } catch (err) {
        consola.error("mls:welcome:ack failed", err);
        ack(fail("failed", "Could not delete the Welcomes"));
      }
    },
  };
}
