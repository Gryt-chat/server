import { randomUUID } from "crypto";

import type { ThreadRecord, ThreadStatus } from "../interfaces";
import { fromIso, getSqliteDb, toIso } from "./connection";

/*
 * The root stays in the channel timeline and the replies carry a `thread_id`
 * that `listMessages` filters out. The counters save the summary a scan.
 */

function rowToThread(r: Record<string, unknown>): ThreadRecord {
  return {
    thread_id: r.thread_id as string,
    conversation_id: r.conversation_id as string,
    root_message_id: r.root_message_id as string,
    title: (r.title as string) ?? null,
    created_by: r.created_by as string,
    status: ((r.status as string) ?? "open") as ThreadStatus,
    tags: r.tags ? (JSON.parse(r.tags as string) as string[]) : [],
    reply_count: Number(r.reply_count ?? 0),
    locked: Number(r.locked ?? 0) === 1,
    answer_message_id: (r.answer_message_id as string) ?? null,
    created_at: fromIso(r.created_at as string),
    last_message_at: fromIso(r.last_message_at as string),
  };
}

export async function createThread(record: {
  conversation_id: string;
  root_message_id: string;
  created_by: string;
  title?: string | null;
  tags?: string[];
  thread_id?: string;
  created_at?: Date;
}): Promise<ThreadRecord> {
  const db = getSqliteDb();
  const thread_id = record.thread_id ?? randomUUID();
  const created_at = record.created_at ?? new Date();
  const tags = Array.isArray(record.tags) && record.tags.length > 0 ? JSON.stringify(record.tags.slice(0, 20)) : null;
  db.prepare(
    `INSERT INTO threads (thread_id, conversation_id, root_message_id, title, created_by, status, reply_count, locked, created_at, last_message_at, tags)
     VALUES (?, ?, ?, ?, ?, 'open', 0, 0, ?, ?, ?)`,
  ).run(
    thread_id,
    record.conversation_id,
    record.root_message_id,
    record.title ?? null,
    record.created_by,
    toIso(created_at),
    toIso(created_at),
    tags,
  );
  return {
    thread_id,
    conversation_id: record.conversation_id,
    root_message_id: record.root_message_id,
    title: record.title ?? null,
    created_by: record.created_by,
    status: "open",
    tags: Array.isArray(record.tags) ? record.tags.slice(0, 20) : [],
    reply_count: 0,
    locked: false,
    answer_message_id: null,
    created_at,
    last_message_at: created_at,
  };
}

export async function getThread(threadId: string): Promise<ThreadRecord | null> {
  const db = getSqliteDb();
  const r = db.prepare(`SELECT * FROM threads WHERE thread_id = ?`).get(threadId) as
    | Record<string, unknown>
    | undefined;
  return r ? rowToThread(r) : null;
}

/** At most one thread hangs off a given message — the root_message_id is unique. */
export async function getThreadByRoot(rootMessageId: string): Promise<ThreadRecord | null> {
  const db = getSqliteDb();
  const r = db.prepare(`SELECT * FROM threads WHERE root_message_id = ?`).get(rootMessageId) as
    | Record<string, unknown>
    | undefined;
  return r ? rowToThread(r) : null;
}

/** Most-recently-active first, which is how a forum index wants them (GRYT-981, Stage 2). */
export async function listThreadsByConversation(conversationId: string): Promise<ThreadRecord[]> {
  const db = getSqliteDb();
  const rows = db
    .prepare(`SELECT * FROM threads WHERE conversation_id = ? ORDER BY last_message_at DESC`)
    .all(conversationId) as Record<string, unknown>[];
  return rows.map(rowToThread);
}

/* The threads hanging off a page of messages, in one statement (GRYT-1386).
   On root_message_id alone: adding the conversation loses that unique index. */
export async function listThreadsByRootMessageIds(
  conversationId: string,
  rootMessageIds: string[],
): Promise<ThreadRecord[]> {
  if (rootMessageIds.length === 0) return [];
  const db = getSqliteDb();
  const placeholders = rootMessageIds.map(() => "?").join(",");
  const rows = db
    .prepare(`SELECT * FROM threads WHERE root_message_id IN (${placeholders})`)
    .all(...rootMessageIds) as Record<string, unknown>[];
  return rows.map(rowToThread).filter((t) => t.conversation_id === conversationId);
}

/** Distinct people in a thread: the root author plus everyone who replied. */
export async function countThreadParticipants(threadId: string, rootMessageId: string): Promise<number> {
  const db = getSqliteDb();
  const row = db
    .prepare(`SELECT COUNT(DISTINCT sender_server_id) AS c FROM messages WHERE thread_id = ? OR message_id = ?`)
    .get(threadId, rootMessageId) as { c: number } | undefined;
  return Number(row?.c ?? 0);
}

/** Everyone who wrote in a thread, the root's author included. */
export async function listThreadParticipants(threadId: string, rootMessageId: string): Promise<string[]> {
  const db = getSqliteDb();
  const rows = db
    .prepare(`SELECT DISTINCT sender_server_id AS id FROM messages WHERE thread_id = ? OR message_id = ?`)
    .all(threadId, rootMessageId) as { id: string }[];
  return rows.map((r) => r.id);
}

/** Up to three people who replied most recently in each thread, newest first. The root author isn't counted. */
export async function listRecentRepliers(threadIds: string[]): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  if (threadIds.length === 0) return out;
  const db = getSqliteDb();
  const rows = db
    .prepare(
      `SELECT thread_id, sender_server_id, MAX(created_at) AS at FROM messages
        WHERE thread_id IN (${threadIds.map(() => "?").join(",")})
        GROUP BY thread_id, sender_server_id
        ORDER BY at DESC`,
    )
    .all(...threadIds) as { thread_id: string; sender_server_id: string }[];
  for (const r of rows) {
    const list = out.get(r.thread_id) ?? [];
    if (list.length < 3) list.push(r.sender_server_id);
    out.set(r.thread_id, list);
  }
  return out;
}

export async function bumpThreadOnReply(threadId: string, at: Date): Promise<ThreadRecord | null> {
  const db = getSqliteDb();
  const res = db
    .prepare(`UPDATE threads SET reply_count = reply_count + 1, last_message_at = ? WHERE thread_id = ?`)
    .run(toIso(at), threadId);
  if (res.changes === 0) return null;
  return getThread(threadId);
}

export async function decrementThreadReply(threadId: string): Promise<ThreadRecord | null> {
  const db = getSqliteDb();
  // MAX(0, ...) so a double-delete or a drifted counter can never go negative.
  db.prepare(`UPDATE threads SET reply_count = MAX(0, reply_count - 1) WHERE thread_id = ?`).run(threadId);
  return getThread(threadId);
}

export async function setThreadTags(threadId: string, tags: string[]): Promise<ThreadRecord | null> {
  const db = getSqliteDb();
  const value = Array.isArray(tags) && tags.length > 0 ? JSON.stringify(tags.slice(0, 20)) : null;
  const res = db.prepare(`UPDATE threads SET tags = ? WHERE thread_id = ?`).run(value, threadId);
  if (res.changes === 0) return null;
  return getThread(threadId);
}

/** open, solved (answered, still repliable) or closed (locked). Anything but solved drops the answer. */
export async function setThreadStatus(
  threadId: string,
  status: ThreadStatus,
  answerMessageId: string | null = null,
): Promise<ThreadRecord | null> {
  const db = getSqliteDb();
  const answer = status === "solved" ? answerMessageId : null;
  const res = db.prepare(`UPDATE threads SET status = ?, answer_message_id = ? WHERE thread_id = ?`).run(status, answer, threadId);
  if (res.changes === 0) return null;
  return getThread(threadId);
}

/** Returns what it pointed at and the files the replies attached, so the caller can tell
    clients and clean up. The root message is the caller's own `deleteMessage`. */
export async function deleteThread(
  threadId: string,
): Promise<{ conversation_id: string; root_message_id: string; reply_files: string[] } | null> {
  const db = getSqliteDb();
  const t = await getThread(threadId);
  if (!t) return null;
  const rows = db.prepare(`SELECT attachments FROM messages WHERE thread_id = ? AND attachments IS NOT NULL`).all(threadId) as { attachments: string }[];
  const replyFiles = rows.flatMap((r) => {
    try {
      const ids: unknown = JSON.parse(r.attachments);
      return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string") : [];
    } catch {
      return [];
    }
  });
  db.prepare(`DELETE FROM messages WHERE thread_id = ?`).run(threadId);
  db.prepare(`DELETE FROM threads WHERE thread_id = ?`).run(threadId);
  return { conversation_id: t.conversation_id, root_message_id: t.root_message_id, reply_files: replyFiles };
}
