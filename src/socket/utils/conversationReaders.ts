import type { Server } from "socket.io";

import { getConversation, listConversationMemberIds } from "../../db";
import type { SFUClient } from "../../sfu/client";
import type { Clients } from "../../types";
import { recipientClientIds } from "./recipients";

/** Sockets that may read each conversation, for an event no requester's access covers: a moderator need not be in the DM. */
export async function readersByConversation(
  conversationIds: Iterable<string>,
  clientsInfo: Clients,
  sfuClient: SFUClient | null,
): Promise<Map<string, string[]>> {
  const readers = new Map<string, string[]>();
  for (const id of new Set(conversationIds)) {
    const dm = await getConversation(id);
    const access = dm
      ? { allowed: true as const, kind: "dm" as const, memberIds: await listConversationMemberIds(id), group: dm.kind === "group" }
      : { allowed: true as const, kind: "channel" as const };
    readers.set(id, await recipientClientIds(id, access, clientsInfo, sfuClient));
  }
  return readers;
}

/** Each socket hears only the conversations it can read, so the purge can't list someone's DMs to everybody. */
export function emitUserPurge(io: Server, senderServerUserId: string, readers: Map<string, string[]>): void {
  const byClient = new Map<string, string[]>();
  for (const [conversationId, clientIds] of readers) {
    for (const cid of clientIds) byClient.set(cid, [...(byClient.get(cid) ?? []), conversationId]);
  }
  for (const [cid, affected] of byClient) {
    io.sockets.sockets.get(cid)?.emit("chat:purge_user", { sender_server_user_id: senderServerUserId, affected_conversations: affected });
  }
}
