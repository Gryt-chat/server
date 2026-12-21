import consola from "consola";
import { mayInChannel, mayViewChannel } from "../../services/channelPermissions";
import type { HandlerContext, EventHandlerMap } from "./types";
import { requireAuth, requireOutranks, requirePermission } from "../middleware/auth";
import { evictUser, resolveGrytUserId } from "../../moderation/evict";
import { syncAllClients, broadcastMemberList } from "../utils/clients";
import { resolveConversationAccess } from "../utils/conversationAccess";
import { emitUserPurge, readersByConversation } from "../utils/conversationReaders";
import {
  getMessageById,
  getUserByServerId,
  insertReport,
  getAggregatedPendingReports,
  resolveAllReportsForMessage,
  deleteMessage,
  deleteAllMessagesByUser,
  hasUserReportedMessage,
  insertServerAudit,
  banUser,
  getFilesByIds,
  insertUserReport,
  hasUserReportedUser,
  getAggregatedPendingUserReports,
  resolveUserReportsFor,
  getConversation,
  isConversationMember,
} from "../../db";
import { checkRateLimit, type RateLimitRule } from "../../utils/rateLimiter";

const RL_REPORT: RateLimitRule = { limit: 10, windowMs: 60_000, scorePerAction: 2, maxScore: 10, scoreDecayMs: 5_000 };
const RL_REPORT_ADMIN: RateLimitRule = { limit: 30, windowMs: 60_000, scorePerAction: 1, maxScore: 15, scoreDecayMs: 3_000 };

/** Required, not optional: a report with nothing attached tells a moderator to
    go and look without saying where. */
const REASON_MAX = 1000;

/** The MLS content format's own limits, in @gryt/core: an id and a message's text. */
const MLS_ID_MAX = 64;
const MLS_TEXT_MAX = 32_000;

type MlsCopy = { senderServerUserId: string; text: string };

/** Null for anything off. The text is kept as sent, so a moderator reads what the reporter's app showed. */
function readMlsCopy(value: unknown): MlsCopy | null {
  if (!value || typeof value !== "object") return null;
  const { senderServerUserId, text } = value as Record<string, unknown>;
  if (typeof senderServerUserId !== "string" || !senderServerUserId) return null;
  if (typeof text !== "string" || text.length > MLS_TEXT_MAX) return null;
  return { senderServerUserId, text };
}

export function registerReportHandlers(ctx: HandlerContext): EventHandlerMap {
  const { io, socket, clientId, serverId, clientsInfo, sfuClient } = ctx;

  function rlCheck(event: string, rule: RateLimitRule) {
    const ip = ctx.getClientIp();
    const userId = clientsInfo[clientId]?.serverUserId;
    return checkRateLimit(event, userId, ip, rule);
  }

  /**
   * The server never had an MLS message, so it takes the reporter's copy and marks it unverified.
   * Both have to be in the conversation, and it has to be somebody else's message.
   */
  async function reportMlsCopy(reporterId: string, conversationId: string, messageId: string, raw: unknown): Promise<void> {
    const copy = readMlsCopy(raw);
    if (!copy || typeof messageId !== "string" || messageId.length > MLS_ID_MAX) {
      socket.emit("chat:error", "Invalid report payload");
      return;
    }
    const conversation = await getConversation(conversationId);
    const inIt =
      !!conversation &&
      (await isConversationMember(conversationId, reporterId)) &&
      (await isConversationMember(conversationId, copy.senderServerUserId));
    if (!inIt) {
      // One answer for "no such DM" and "not yours", so this can't be used to probe either.
      socket.emit("chat:error", "Message not found");
      return;
    }
    if (copy.senderServerUserId === reporterId) {
      socket.emit("chat:error", "You cannot report your own message");
      return;
    }
    if (await hasUserReportedMessage(messageId, reporterId)) {
      socket.emit("report:already_reported", { messageId });
      return;
    }

    const senderUser = await getUserByServerId(copy.senderServerUserId);
    await insertReport({
      message_id: messageId,
      conversation_id: conversationId,
      reporter_server_user_id: reporterId,
      message_text: copy.text,
      message_attachments: null,
      message_sender_server_id: copy.senderServerUserId,
      message_sender_nickname: senderUser?.nickname ?? null,
      unverified: true,
    });

    socket.emit("report:submitted", { messageId });

    insertServerAudit({
      actorServerUserId: reporterId,
      action: "message_report",
      target: messageId,
      meta: { conversationId, unverified: true },
    }).catch((e) => consola.warn("audit log write failed", e));
  }

  return {
    "chat:report": async (payload: {
      accessToken: string;
      conversationId: string;
      messageId: string;
      /** The reporter's decrypted copy of an MLS message (decision 11, GRYT-1557). */
      mls?: unknown;
    }) => {
      try {
        const rl = rlCheck("chat:report", RL_REPORT);
        if (!rl.allowed) {
          socket.emit("chat:error", {
            error: "rate_limited",
            retryAfterMs: rl.retryAfterMs,
            message: `Too fast. Wait ${Math.ceil((rl.retryAfterMs || 0) / 1000)}s.`,
          });
          return;
        }

        if (!payload?.conversationId || !payload?.messageId || !payload?.accessToken) {
          socket.emit("chat:error", "Invalid report payload");
          return;
        }

        const auth = await requireAuth(socket, payload);
        if (!auth) return;

        // Where the message is, which already folds in the server-wide answer.
        // `user:report` below has no channel and stays server-wide.
        if (!(await mayInChannel(payload.conversationId, auth.tokenPayload.serverUserId, "report_messages", auth.tokenPayload.grytUserId))) {
          socket.emit("chat:error", {
            error: "forbidden",
            message: "You do not have permission to report messages here.",
            permission: "report_messages",
          });
          return;
        }

        if (payload.mls !== undefined) {
          await reportMlsCopy(auth.tokenPayload.serverUserId, payload.conversationId, payload.messageId, payload.mls);
          return;
        }

        // A conversation you can't read answers like a missing message, so this can't probe either.
        const access = await resolveConversationAccess(payload.conversationId, auth.tokenPayload.serverUserId);
        const message = access.allowed ? await getMessageById(payload.conversationId, payload.messageId) : null;
        if (!message) {
          socket.emit("chat:error", "Message not found");
          return;
        }

        if (message.sender_server_id === auth.tokenPayload.serverUserId) {
          socket.emit("chat:error", "You cannot report your own message");
          return;
        }

        const alreadyReported = await hasUserReportedMessage(
          payload.messageId,
          auth.tokenPayload.serverUserId,
        );
        if (alreadyReported) {
          socket.emit("report:already_reported", { messageId: payload.messageId });
          return;
        }

        const senderUser = await getUserByServerId(message.sender_server_id);

        await insertReport({
          message_id: message.message_id,
          conversation_id: message.conversation_id,
          reporter_server_user_id: auth.tokenPayload.serverUserId,
          message_text: message.text,
          message_attachments: message.attachments,
          message_sender_server_id: message.sender_server_id,
          message_sender_nickname: senderUser?.nickname ?? null,
        });

        socket.emit("report:submitted", { messageId: payload.messageId });

        insertServerAudit({
          actorServerUserId: auth.tokenPayload.serverUserId,
          action: "message_report",
          target: payload.messageId,
          meta: { conversationId: payload.conversationId },
        }).catch((e) => consola.warn("audit log write failed", e));
      } catch (err) {
        consola.error("chat:report failed", err);
        socket.emit("chat:error", "Failed to submit report");
      }
    },

    /** No rank check: reporting somebody who outranks you is exactly the report
        that must not be refused. Nothing reaches the reported person. */
    "user:report": async (payload: {
      accessToken: string;
      serverUserId: string;
      reason: string;
    }) => {
      try {
        const rl = rlCheck("user:report", RL_REPORT);
        if (!rl.allowed) {
          socket.emit("chat:error", {
            error: "rate_limited",
            retryAfterMs: rl.retryAfterMs,
            message: `Too fast. Wait ${Math.ceil((rl.retryAfterMs || 0) / 1000)}s.`,
          });
          return;
        }

        const reason = typeof payload?.reason === "string" ? payload.reason.trim() : "";
        if (!payload?.serverUserId || !payload?.accessToken || !reason) {
          socket.emit("chat:error", "Invalid report payload");
          return;
        }
        if (reason.length > REASON_MAX) {
          socket.emit("chat:error", `Keep the reason under ${REASON_MAX} characters.`);
          return;
        }

        const auth = await requireAuth(socket, payload, { permission: "report_messages" });
        if (!auth) return;

        if (payload.serverUserId === auth.tokenPayload.serverUserId) {
          socket.emit("chat:error", "You cannot report yourself");
          return;
        }

        const target = await getUserByServerId(payload.serverUserId);
        if (!target) {
          socket.emit("chat:error", "User not found");
          return;
        }

        const alreadyReported = await hasUserReportedUser(
          payload.serverUserId,
          auth.tokenPayload.serverUserId,
        );
        if (alreadyReported) {
          socket.emit("report:user_already_reported", { serverUserId: payload.serverUserId });
          return;
        }

        await insertUserReport({
          reported_server_user_id: payload.serverUserId,
          reported_nickname: target.nickname ?? null,
          reporter_server_user_id: auth.tokenPayload.serverUserId,
          reporter_nickname: auth.tokenPayload.nickname ?? null,
          reason,
        });

        socket.emit("report:user_submitted", { serverUserId: payload.serverUserId });

        /* The reason stays out of the audit log: `view_audit_log` is a wider set
           than the reports queue's, and this is an account of being harassed. */
        insertServerAudit({
          actorServerUserId: auth.tokenPayload.serverUserId,
          action: "user_report",
          target: payload.serverUserId,
        }).catch((e) => consola.warn("audit log write failed", e));
      } catch (err) {
        consola.error("user:report failed", err);
        socket.emit("chat:error", "Failed to submit report");
      }
    },

    "reports:list": async (payload: { accessToken: string }) => {
      try {
        const rl = rlCheck("reports:list", RL_REPORT_ADMIN);
        if (!rl.allowed) {
          socket.emit("server:error", {
            error: "rate_limited",
            retryAfterMs: rl.retryAfterMs,
            message: `Too fast. Wait ${Math.ceil((rl.retryAfterMs || 0) / 1000)}s.`,
          });
          return;
        }

        const auth = await requireAuth(socket, payload, { permission: "view_reports" });
        if (!auth) return;

        const aggregated = await getAggregatedPendingReports();

        /* Two halves of one queue, opened together, so a separate event would be
           a second round trip and a second badge counting the same worry. */
        const userReports = await getAggregatedPendingUserReports();

        // `view_reports` is not `read_messages`, so the queue would otherwise
        // name a hidden channel. Dropped, at the cost of an unseen report.
        const readable = await Promise.all(
          aggregated.map((r) =>
            mayViewChannel(r.conversation_id, auth.tokenPayload.serverUserId, auth.tokenPayload.grytUserId),
          ),
        );
        const visibleReports = aggregated.filter((_, i) => readable[i]);

        const allFileIds = new Set<string>();
        for (const r of visibleReports) {
          if (r.message_attachments) r.message_attachments.forEach((id) => allFileIds.add(id));
        }
        const fileMap = allFileIds.size > 0 ? await getFilesByIds([...allFileIds]) : new Map();

        socket.emit("reports:list", {
          serverId,
          userReports: userReports.map((r) => ({
            reportedServerUserId: r.reported_server_user_id,
            reportedNickname: r.reported_nickname,
            reportCount: r.report_count,
            reporters: r.reporters,
            reasons: r.reasons.map((x) => ({
              reporterServerUserId: x.reporter_server_user_id,
              reporterNickname: x.reporter_nickname,
              reason: x.reason,
              createdAt: x.created_at,
            })),
            firstReportedAt: r.first_reported_at,
            reportIds: r.report_ids,
          })),
          reports: visibleReports.map((r) => ({
            messageId: r.message_id,
            conversationId: r.conversation_id,
            messageText: r.message_text,
            attachments: r.message_attachments ?? null,
            enrichedAttachments: r.message_attachments?.map((id) => {
              const f = fileMap.get(id);
              if (!f) return { file_id: id, mime: null, size: null, original_name: null, width: null, height: null, has_thumbnail: false };
              return {
                file_id: f.file_id,
                mime: f.mime,
                size: f.size,
                original_name: f.original_name,
                width: f.width,
                height: f.height,
                has_thumbnail: !!f.thumbnail_key,
              };
            }) ?? null,
            senderServerUserId: r.message_sender_server_id,
            senderNickname: r.message_sender_nickname,
            // Only when true, so a card from before this reads the same as it did.
            ...(r.unverified ? { unverified: true } : {}),
            reportCount: r.report_count,
            reporters: r.reporters,
            firstReportedAt: r.first_reported_at,
            reportIds: r.report_ids,
          })),
        });
      } catch (err) {
        consola.error("reports:list failed", err);
        socket.emit("server:error", { error: "reports_failed", message: "Failed to load reports." });
      }
    },

    "reports:resolve": async (payload: {
      accessToken: string;
      messageId: string;
      conversationId: string;
      action: "approve" | "delete" | "delete_all_and_ban";
      senderServerUserId?: string;
    }) => {
      try {
        const rl = rlCheck("reports:resolve", RL_REPORT_ADMIN);
        if (!rl.allowed) {
          socket.emit("server:error", {
            error: "rate_limited",
            retryAfterMs: rl.retryAfterMs,
            message: `Too fast. Wait ${Math.ceil((rl.retryAfterMs || 0) / 1000)}s.`,
          });
          return;
        }

        if (!payload?.messageId || !payload?.action || !payload?.accessToken) {
          socket.emit("server:error", { error: "invalid_payload", message: "Missing required fields." });
          return;
        }

        const auth = await requireAuth(socket, payload, { permission: "manage_reports" });
        if (!auth) return;

        if (payload.action === "approve") {
          await resolveAllReportsForMessage(
            payload.messageId,
            "approved",
            auth.tokenPayload.serverUserId,
            payload.conversationId || undefined,
          );

          insertServerAudit({
            actorServerUserId: auth.tokenPayload.serverUserId,
            action: "report_approve",
            target: payload.messageId,
          }).catch((e) => consola.warn("audit log write failed", e));

          socket.emit("reports:resolved", {
            messageId: payload.messageId,
            action: "approve",
          });
        } else if (payload.action === "delete") {
          const resolved = await resolveAllReportsForMessage(
            payload.messageId,
            "deleted",
            auth.tokenPayload.serverUserId,
            payload.conversationId || undefined,
          );
          // Only a reported message: manage_reports is not a way to delete any message by id.
          // An MLS message was never here to delete, and announcing one would name the DM to everybody.
          if (resolved > 0 && payload.conversationId && (await getMessageById(payload.conversationId, payload.messageId))) {
            await deleteMessage(payload.conversationId, payload.messageId);
            const readers = (await readersByConversation([payload.conversationId], clientsInfo, sfuClient)).get(payload.conversationId) ?? [];
            for (const cid of readers) {
              io.sockets.sockets.get(cid)?.emit("chat:deleted", {
                conversation_id: payload.conversationId,
                message_id: payload.messageId,
              });
            }
          }

          insertServerAudit({
            actorServerUserId: auth.tokenPayload.serverUserId,
            action: "report_delete",
            target: payload.messageId,
            meta: { conversationId: payload.conversationId },
          }).catch((e) => consola.warn("audit log write failed", e));

          socket.emit("reports:resolved", {
            messageId: payload.messageId,
            action: "delete",
          });
        } else if (payload.action === "delete_all_and_ban") {
          if (!payload.senderServerUserId) {
            socket.emit("server:error", { error: "invalid_payload", message: "senderServerUserId required for ban." });
            return;
          }

          // This path had no hierarchy check, so the reports panel could ban
          // the owner — through a different screen than the one that refuses.
          if (!(await requireOutranks(socket, auth, payload.senderServerUserId, "ban"))) return;

          await resolveAllReportsForMessage(
            payload.messageId,
            "deleted",
            auth.tokenPayload.serverUserId,
          );

          const deletedMessages = await deleteAllMessagesByUser(payload.senderServerUserId);

          // Also resolve any other pending reports about this user's messages
          const allPending = await getAggregatedPendingReports();
          for (const report of allPending) {
            if (report.message_sender_server_id === payload.senderServerUserId) {
              await resolveAllReportsForMessage(
                report.message_id,
                "deleted",
                auth.tokenPayload.serverUserId,
              );
            }
          }

          const readers = await readersByConversation(deletedMessages.map((d) => d.conversation_id), clientsInfo, sfuClient);
          for (const del of deletedMessages) {
            for (const cid of readers.get(del.conversation_id) ?? []) {
              io.sockets.sockets.get(cid)?.emit("chat:deleted", {
                conversation_id: del.conversation_id,
                message_id: del.message_id,
              });
            }
          }
          emitUserPurge(io, payload.senderServerUserId, readers);

          // Same eviction as server:ban: an inline copy meant a ban from the
          // reports panel skipped whatever the real one learned to do.
          const targetGrytUserId = await resolveGrytUserId(
            clientsInfo,
            payload.senderServerUserId,
          );

          if (targetGrytUserId) {
            const banReason = "Banned via report review (all messages deleted)";
            await banUser(targetGrytUserId, auth.tokenPayload.serverUserId, banReason);
            await evictUser({
              io,
              clientsInfo,
              serverId,
              sfuClient,
              targetServerUserId: payload.senderServerUserId,
              targetGrytUserId,
              action: "ban",
              reason: banReason,
            });
          }

          insertServerAudit({
            actorServerUserId: auth.tokenPayload.serverUserId,
            action: "report_delete_all_and_ban",
            target: payload.senderServerUserId,
            meta: {
              deletedCount: deletedMessages.length,
              affectedConversations: [...readers.keys()],
              banned: !!targetGrytUserId,
            },
          }).catch((e) => consola.warn("audit log write failed", e));

          socket.emit("reports:resolved", {
            messageId: payload.messageId,
            action: "delete_all_and_ban",
            deletedCount: deletedMessages.length,
          });

          syncAllClients(io, clientsInfo);
          broadcastMemberList(io, clientsInfo, serverId);
        }
      } catch (err) {
        consola.error("reports:resolve failed", err);
        socket.emit("server:error", { error: "resolve_failed", message: "Failed to resolve report." });
      }
    },

    /** `manage_reports` gets the card, not the buttons: kicking still asks for
        `kick_members`, or the queue outranks the screen next to it. */
    "reports:resolve_user": async (payload: {
      accessToken: string;
      reportedServerUserId: string;
      action: "dismiss" | "kick" | "ban";
      reason?: string;
    }) => {
      try {
        const rl = rlCheck("reports:resolve_user", RL_REPORT_ADMIN);
        if (!rl.allowed) {
          socket.emit("server:error", {
            error: "rate_limited",
            retryAfterMs: rl.retryAfterMs,
            message: `Too fast. Wait ${Math.ceil((rl.retryAfterMs || 0) / 1000)}s.`,
          });
          return;
        }

        if (!payload?.reportedServerUserId || !payload?.action || !payload?.accessToken) {
          socket.emit("server:error", { error: "invalid_payload", message: "Missing required fields." });
          return;
        }
        if (!["dismiss", "kick", "ban"].includes(payload.action)) {
          socket.emit("server:error", { error: "invalid_payload", message: "Unknown action." });
          return;
        }

        const auth = await requireAuth(socket, payload, { permission: "manage_reports" });
        if (!auth) return;

        if (payload.action === "dismiss") {
          const closed = await resolveUserReportsFor(
            payload.reportedServerUserId,
            "dismissed",
            auth.tokenPayload.serverUserId,
          );

          insertServerAudit({
            actorServerUserId: auth.tokenPayload.serverUserId,
            action: "user_report_dismiss",
            target: payload.reportedServerUserId,
            meta: { closed },
          }).catch((e) => consola.warn("audit log write failed", e));

          socket.emit("reports:user_resolved", {
            reportedServerUserId: payload.reportedServerUserId,
            action: "dismiss",
          });
          return;
        }

        const action = payload.action;
        if (!requirePermission(socket, auth, action === "ban" ? "ban_members" : "kick_members")) return;
        if (!(await requireOutranks(socket, auth, payload.reportedServerUserId, action))) return;

        /* Before the eviction, which can throw partway through and leave a card
           in the queue that no button can clear. */
        await resolveUserReportsFor(
          payload.reportedServerUserId,
          "actioned",
          auth.tokenPayload.serverUserId,
        );

        const targetGrytUserId = await resolveGrytUserId(
          clientsInfo,
          payload.reportedServerUserId,
        );

        if (targetGrytUserId) {
          const reason =
            payload.reason?.trim()?.slice(0, REASON_MAX) ||
            (action === "ban" ? "Banned via report review" : "Kicked via report review");

          /* Ban row before eviction, so a reconnect cannot land in the gap.
             The same order `server:ban` uses. */
          if (action === "ban") {
            await banUser(targetGrytUserId, auth.tokenPayload.serverUserId, reason);
          }

          await evictUser({
            io,
            clientsInfo,
            serverId,
            sfuClient,
            targetServerUserId: payload.reportedServerUserId,
            targetGrytUserId,
            action,
            reason,
          });
        }

        insertServerAudit({
          actorServerUserId: auth.tokenPayload.serverUserId,
          action: action === "ban" ? "user_report_ban" : "user_report_kick",
          target: payload.reportedServerUserId,
          meta: { evicted: !!targetGrytUserId },
        }).catch((e) => consola.warn("audit log write failed", e));

        socket.emit("reports:user_resolved", {
          reportedServerUserId: payload.reportedServerUserId,
          action,
        });

        syncAllClients(io, clientsInfo);
        broadcastMemberList(io, clientsInfo, serverId);
      } catch (err) {
        consola.error("reports:resolve_user failed", err);
        socket.emit("server:error", { error: "resolve_failed", message: "Failed to resolve report." });
      }
    },
  };
}
