import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";

import express from "express";
import sharp from "sharp";

import { getSqliteDb, initSqlite } from "../db/sqlite/connection";
import { getFile } from "../db/sqlite/messages";
import { createServerConfigIfNotExists, setServerRole, updateServerConfig } from "../db/sqlite/servers";
import { getUserByServerId, upsertUser } from "../db/sqlite/users";
import { refreshWorkerCapabilities } from "../services/workerCapabilities";
import { buildMemberList } from "../socket/utils/clients";
import { initStorage, putObject } from "../storage";
import { generateAccessToken, generateFileToken } from "../utils/jwt";

/* GRYT-1664: with a worker that clears quarantine, an avatar or banner is stored out of reach
   and nobody is ever served the bytes as sent; a read waits for the worker's copy instead. */

process.env.GRYT_QUARANTINE_WAIT_MS = "1500";
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { uploadsRouter } = require("./uploads") as typeof import("./uploads");

let dir: string;
let server: Server;
let base = "";
let host = "";

interface Member { serverUserId: string; grytUserId: string; nickname: string }

async function member(nickname: string): Promise<Member> {
  const grytUserId = `acct-quarantine-${nickname}`;
  const user = await upsertUser(grytUserId, nickname);
  await setServerRole(user.server_user_id, "member");
  return { serverUserId: user.server_user_id, grytUserId, nickname };
}

const auth = (who: Member) => ({ Authorization: `Bearer ${generateAccessToken({ ...who, serverHost: host, tokenVersion: 0 })}` });
const png = () => sharp({ create: { width: 800, height: 600, channels: 3, background: "#c83c5a" } }).png().toBuffer();
const workerSays = (capabilities: string[]) =>
  refreshWorkerCapabilities("http://worker.test", (async () => new Response(JSON.stringify({ capabilities }))) as typeof fetch);

async function upload(who: Member, path: "banner" | "avatar") {
  const form = new FormData();
  form.append("file", new Blob([new Uint8Array(await png())], { type: "image/png" }), "picture.png");
  const res = await fetch(`${base}/api/uploads/${path}`, { method: "POST", headers: auth(who), body: form });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

/** What the worker does when it finishes: the row moves out of quarantine, or the job is marked failed. */
const workerWritesOut = (fileId: string, key: string, mimeType: string) => {
  getSqliteDb().prepare("UPDATE files SET s3_key = ?, mime = ? WHERE file_id = ?").run(key, mimeType, fileId);
  getSqliteDb().prepare("UPDATE image_jobs SET status = 'done' WHERE file_id = ?").run(fileId);
};
const workerRefuses = (fileId: string) =>
  getSqliteDb().prepare("UPDATE image_jobs SET status = 'error', error_message = 'could not be decoded' WHERE file_id = ?").run(fileId);
const until = async (check: () => Promise<boolean>, ms = 4000) => {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) throw new Error("timed out waiting");
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
};

const read = (who: Member, fileId: string) =>
  fetch(`${base}/api/uploads/files/${fileId}?t=${encodeURIComponent(generateFileToken({ ...who, serverHost: host, tokenVersion: 0 }))}`);

before(async () => {
  dir = mkdtempSync(join(tmpdir(), "gryt-quarantine-"));
  process.env.DATA_DIR = dir;
  process.env.S3_BUCKET = "gryt-test";
  process.env.STORAGE_BACKEND = "filesystem";
  await initSqlite();
  initStorage();
  await createServerConfigIfNotExists();
  const app = express();
  app.use("/api/uploads", uploadsRouter);
  server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", () => resolve()));
  host = `127.0.0.1:${(server.address() as AddressInfo).port}`;
  base = `http://${host}`;
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  rmSync(dir, { recursive: true, force: true });
});

describe("uploads with a worker that clears quarantine", () => {
  it("stores a banner out of reach and queues it for the worker", async () => {
    assert.equal(await workerSays(["quarantine-v1"]), true);
    const alice = await member("alice");
    const res = await upload(alice, "banner");
    assert.equal(res.status, 201, JSON.stringify(res.body));
    const fileId = res.body.bannerFileId as string;
    assert.equal(res.body.processing, true);
    assert.equal((await getUserByServerId(alice.serverUserId))?.banner_file_id ?? null, null, "not theirs until written out");
    const file = await getFile(fileId);
    assert.ok(file?.s3_key.startsWith("quarantine/banners/"), file?.s3_key);
    const job = getSqliteDb().prepare("SELECT raw_s3_key, status FROM image_jobs WHERE file_id = ?").get(fileId) as { raw_s3_key: string; status: string };
    assert.deepEqual({ ...job }, { raw_s3_key: file!.s3_key, status: "queued" });

    workerWritesOut(fileId, `banners/${fileId}.avif`, "image/avif");
    await until(async () => (await getUserByServerId(alice.serverUserId))?.banner_file_id === fileId);
  });

  it("keeps the working avatar when the worker refuses the new one, and drops the refused file", async () => {
    await workerSays(["quarantine-v1"]);
    const erin = await member("erin");
    const first = (await upload(erin, "avatar")).body.avatarFileId as string;
    workerWritesOut(first, `avatars/${first}.avif`, "image/avif");
    await until(async () => (await getUserByServerId(erin.serverUserId))?.avatar_file_id === first);

    const second = (await upload(erin, "avatar")).body.avatarFileId as string;
    workerRefuses(second);
    const started = Date.now();
    const refused = await read(erin, second);
    assert.ok(refused.status === 404 || refused.status === 401, String(refused.status));
    assert.ok(Date.now() - started < 1000, "a refused file is answered at once, not after the wait");
    await until(async () => (await getFile(second)) === null);
    assert.equal((await getUserByServerId(erin.serverUserId))?.avatar_file_id, first);
  });

  it("applies only the newest of two uploads, whichever the worker finishes first", async () => {
    await workerSays(["quarantine-v1"]);
    const finn = await member("finn");
    const older = (await upload(finn, "banner")).body.bannerFileId as string;
    const newer = (await upload(finn, "banner")).body.bannerFileId as string;
    workerWritesOut(newer, `banners/${newer}.avif`, "image/avif");
    await until(async () => (await getUserByServerId(finn.serverUserId))?.banner_file_id === newer);
    workerWritesOut(older, `banners/${older}.avif`, "image/avif");
    await until(async () => (await getFile(older)) === null);
    assert.equal((await getUserByServerId(finn.serverUserId))?.banner_file_id, newer);
  });

  it("never serves the original: a read waits for the worker's copy, and says not ready if it never comes", async () => {
    await workerSays(["quarantine-v1"]);
    const bob = await member("bob");
    const fileId = (await upload(bob, "avatar")).body.avatarFileId as string;
    assert.ok((await getFile(fileId))?.s3_key.startsWith("quarantine/avatars/"));

    const notYet = await read(bob, fileId);
    assert.equal(notYet.status, 503);
    assert.equal(notYet.headers.get("cache-control"), "no-store");

    // The worker writes its copy and moves the row while a read is waiting.
    const waiting = read(bob, fileId);
    const fresh = Buffer.from("written out again by the worker");
    setTimeout(() => {
      void putObject({ folder: "gryt-test", key: `avatars/${fileId}.avif`, body: fresh, contentType: "image/avif" }).then(() =>
        getSqliteDb().prepare("UPDATE files SET s3_key = ?, mime = ?, size = ? WHERE file_id = ?").run(`avatars/${fileId}.avif`, "image/avif", fresh.length, fileId));
    }, 300);
    const res = await waiting;
    assert.equal(res.status, 200);
    assert.deepEqual(Buffer.from(await res.arrayBuffer()), fresh);
  });

  it("keeps the old path when the worker does not say it clears quarantine", async () => {
    assert.equal(await workerSays([]), false);
    const carol = await member("carol");
    const fileId = (await upload(carol, "banner")).body.bannerFileId as string;
    assert.ok((await getFile(fileId))?.s3_key.startsWith("banners/"));
  });

  it("takes a banner video only from a worker that transcodes, and never decodes it here", async () => {
    const dave = await member("dave");
    const sendVideo = async () => {
      const form = new FormData();
      form.append("file", new Blob([new Uint8Array(Buffer.from("not decoded by the server"))], { type: "video/mp4" }), "clip.mp4");
      const res = await fetch(`${base}/api/uploads/banner`, { method: "POST", headers: auth(dave), body: form });
      return { status: res.status, body: (await res.json()) as Record<string, unknown> };
    };

    await workerSays(["quarantine-v1"]);
    const refused = await sendVideo();
    assert.equal(refused.status, 415);
    assert.equal(refused.body.error, "video_unsupported");

    await workerSays(["quarantine-v1", "video-v1"]);
    const taken = await sendVideo();
    assert.equal(taken.status, 201, JSON.stringify(taken.body));
    const videoId = taken.body.bannerFileId as string;
    const file = await getFile(videoId);
    assert.ok(file?.s3_key.startsWith("quarantine/banners/"));
    assert.equal(file?.mime, "video/mp4");
    workerWritesOut(videoId, `banners/${videoId}.mp4`, "video/mp4");
    await until(async () => (await getUserByServerId(dave.serverUserId))?.banner_file_id === videoId);
    await updateServerConfig({ videoProfiles: false });
    const off = await sendVideo();
    assert.equal(off.status, 415, "the owner turned video off");
    assert.equal(off.body.error, "video_disabled");
    await updateServerConfig({ videoProfiles: true });

    const row = (await buildMemberList({})).find((m) => m.serverUserId === dave.serverUserId);
    assert.equal(row?.bannerVideo, true, "the member list says it plays");
    assert.equal(row?.avatarVideo, false);
  });

  it("sends a chat picture labelled as anything else to the worker, by its bytes", async () => {
    await workerSays(["quarantine-v1"]);
    const gina = await member("gina");
    const form = new FormData();
    form.append("file", new Blob([new Uint8Array(await png())], { type: "application/octet-stream" }), "picture.bin");
    const res = await fetch(`${base}/api/uploads`, { method: "POST", headers: auth(gina), body: form });
    const body = (await res.json()) as Record<string, unknown>;
    assert.equal(res.status, 201, JSON.stringify(body));
    assert.equal(body.processing, true);
    const file = await getFile(body.fileId as string);
    assert.ok(file?.s3_key.startsWith("quarantine/uploads/"), file?.s3_key);
    assert.equal(file?.mime, "image/png");
  });

  it("quarantines a chat video only where the worker transcodes chat videos", async () => {
    const hal = await member("hal");
    const mp4 = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from("ftypisom"), Buffer.alloc(16)]);
    const sendVideo = async () => {
      const form = new FormData();
      form.append("file", new Blob([new Uint8Array(mp4)], { type: "video/mp4" }), "clip.mp4");
      const res = await fetch(`${base}/api/uploads`, { method: "POST", headers: auth(hal), body: form });
      return (await res.json()) as Record<string, unknown>;
    };

    await workerSays(["quarantine-v1", "video-v1"]);
    const raw = await sendVideo();
    assert.equal(raw.processing, false);
    assert.ok((await getFile(raw.fileId as string))?.s3_key.startsWith("uploads/"));

    await workerSays(["quarantine-v1", "video-v1", "chatvideo-v1"]);
    const held = await sendVideo();
    assert.equal(held.processing, true);
    assert.ok((await getFile(held.fileId as string))?.s3_key.startsWith("quarantine/uploads/"));
  });

  it("marks a quarantined attachment as processing, then refused once the worker gives up", async () => {
    await workerSays(["quarantine-v1"]);
    const ivy = await member("ivy");
    const form = new FormData();
    form.append("file", new Blob([new Uint8Array(await png())], { type: "image/png" }), "picture.png");
    const fileId = ((await (await fetch(`${base}/api/uploads`, { method: "POST", headers: auth(ivy), body: form })).json()) as { fileId: string }).fileId;
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { enrichAttachments } = require("../socket/handlers/chat") as typeof import("../socket/handlers/chat");
    const message = { conversation_id: "general", message_id: "m1", sender_server_id: ivy.serverUserId, text: "look", created_at: new Date(), attachments: [fileId], reactions: null };
    const first = (await enrichAttachments([message]))[0].enriched_attachments?.[0];
    assert.deepEqual([first?.processing, first?.refused], [true, false]);
    workerRefuses(fileId);
    const after = (await enrichAttachments([message]))[0].enriched_attachments?.[0];
    assert.deepEqual([after?.processing, after?.refused], [false, true]);
  });

  it("offers a chat file the worker refused as a plain download, never inline and with no thumbnail", async () => {
    await workerSays(["quarantine-v1"]);
    const jo = await member("jo");
    const form = new FormData();
    form.append("file", new Blob([new Uint8Array(await png())], { type: "image/png" }), "picture.png");
    const fileId = ((await (await fetch(`${base}/api/uploads`, { method: "POST", headers: auth(jo), body: form })).json()) as { fileId: string }).fileId;
    workerRefuses(fileId);
    const res = await read(jo, fileId);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-type"), "application/octet-stream");
    assert.match(res.headers.get("content-disposition") ?? "", /^attachment; filename="picture\.png"/);
    assert.equal(res.headers.get("x-content-type-options"), "nosniff");
    assert.equal(Buffer.from(await res.arrayBuffer()).subarray(1, 4).toString(), "PNG");
    const thumb = await fetch(`${base}/api/uploads/files/${fileId}?thumb=1&t=${encodeURIComponent(generateFileToken({ ...jo, serverHost: host, tokenVersion: 0 }))}`);
    assert.equal(thumb.status, 404);
  });

  it("takes a group picture through quarantine too", async () => {
    await workerSays(["quarantine-v1"]);
    const jo = await member("jo");
    const form = new FormData();
    form.append("file", new Blob([new Uint8Array(await png())], { type: "image/png" }), "group.png");
    const raw = await fetch(`${base}/api/uploads/group-icon`, { method: "POST", headers: auth(jo), body: form });
    const res = { status: raw.status, body: (await raw.json()) as Record<string, unknown> };
    assert.equal(res.status, 201, JSON.stringify(res.body));
    const id = (res.body.fileId ?? res.body.avatarFileId) as string;
    assert.ok((await getFile(id))?.s3_key.startsWith("quarantine/avatars/"));
  });

  it("hands an emoji to the worker and takes back only its copy", async () => {
    await workerSays(["quarantine-v1"]);
    // A stand-in worker: writes its own bytes for whatever lands in quarantine/emojis/.
    const fake = setInterval(() => {
      const row = getSqliteDb().prepare("SELECT file_id FROM files WHERE s3_key LIKE 'quarantine/emojis/%' LIMIT 1").get() as { file_id: string } | undefined;
      if (!row) return;
      void putObject({ folder: "gryt-test", key: `emojis/${row.file_id}.avif`, body: Buffer.from("worker copy"), contentType: "image/avif" }).then(() =>
        workerWritesOut(row.file_id, `emojis/${row.file_id}.avif`, "image/avif"));
    }, 50);
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { processEmojiToOptimizedImage } = require("../utils/emojiProcessing") as typeof import("../utils/emojiProcessing");
      const out = await processEmojiToOptimizedImage(await png(), "image/png");
      assert.deepEqual([out.processed.toString(), out.ext, out.contentType], ["worker copy", "avif", "image/avif"]);
      const left = getSqliteDb().prepare("SELECT COUNT(*) AS n FROM files WHERE s3_key LIKE '%emojis/%'").get() as { n: number };
      assert.equal(left.n, 0, "the temporary file is gone; the caller stores its own");
    } finally {
      clearInterval(fake);
    }
  });
});
