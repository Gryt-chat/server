import consola from "consola";
import express from "express";
import type { Request, Response, NextFunction } from "express";
import multer from "multer";
import { v4 as uuidv4 } from "uuid";
import mime from "mime-types";
import { unlink } from "fs/promises";
import { putObject, getObject, STORAGE_DISABLED, uploadsDisabled, uploadsFolder } from "../storage";
import { insertFile, getFile, updateUserAvatar, setUserAvatar, setUserBanner, getServerConfig, getUserByServerId, DEFAULT_AVATAR_MAX_BYTES, DEFAULT_UPLOAD_MAX_BYTES } from "../db";
import { BANNER_BOX } from "../constants/media";
import { deleteUnreferencedFiles } from "../jobs/mediaSweep";
import { isSealedUpload } from "./uploadStorage";
import { requireBearerToken } from "../middleware/requireBearerToken";
import { verifyFileToken } from "../utils/jwt";
import { checkSignedFileUrl, readSignedFileUrl, type SignedFileUrl } from "../utils/fileUrl";
import { storeAvatarPicture } from "../services/avatarImage";
import { fileReadVerdict } from "../services/fileAccess";
import { RangeNotSatisfiableError } from "../utils/byteRange";
import { sendStoredBody } from "../utils/sendStoredBody";
import { ensurePermission } from "../middleware/requirePermission";
import { sanitizeSvg } from "../utils/svgSanitize";
import { QUARANTINE_PREFIX, quarantineUpload, settleQuarantine, waitOutOfQuarantine } from "../services/quarantineUpload";
import { broadcastMembersUpdate, emitToMember } from "../socket/utils/server";

/** How long a read waits for the worker to write a fresh upload out; a test sets it short. */
const QUARANTINE_WAIT_MS = Number(process.env.GRYT_QUARANTINE_WAIT_MS) || 15_000;

/* The newest pending avatar and banner per member. An older upload that settles after a
   newer one is dropped rather than applied over it. */
const pendingMedia = new Map<string, string>();

async function applyWhenSettled(purpose: "avatar" | "banner", serverUserId: string, fileId: string): Promise<void> {
  const slot = `${purpose}:${serverUserId}`;
  pendingMedia.set(slot, fileId);
  try {
    const verdict = await settleQuarantine(fileId);
    if (pendingMedia.get(slot) !== fileId) {
      await deleteUnreferencedFiles([fileId]);
      return;
    }
    pendingMedia.delete(slot);
    if (verdict !== "ready") {
      // A timeout leaves it in quarantine for the worker to finish; a refusal goes now.
      if (verdict === "refused") {
        await deleteUnreferencedFiles([fileId]);
        // Without this the uploader sees nothing happen (GRYT-1667). The words live in the client.
        emitToMember(serverUserId, "profile:media-refused", { purpose, fileId });
      }
      consola.info(`[uploads] ${purpose} ${fileId} not applied: ${verdict}`);
      return;
    }
    if (purpose === "avatar") {
      await updateUserAvatar(serverUserId, fileId);
    } else {
      const previous = (await getUserByServerId(serverUserId))?.banner_file_id ?? null;
      await setUserBanner(serverUserId, fileId);
      if (previous && previous !== fileId) await deleteUnreferencedFiles([previous]);
    }
    broadcastMembersUpdate();
  } catch (err) {
    consola.warn(`[uploads] Could not apply ${purpose} ${fileId}`, err);
  }
}
import { storeUploadedFile } from "../services/storeUploadedFile";
import { workerClearsQuarantine, workerTranscodesVideo } from "../services/workerCapabilities";
import { refusedForStorage } from "../settings/storageLimit";
import { attachmentDisposition } from "../utils/contentDisposition";

/** What a banner or avatar video may be sent as; the worker writes all of them out as AV1 MP4. */
const VIDEO_TYPES = new Set(["video/mp4", "video/webm", "video/quicktime"]);

/** SVG is on this list only because it has been through sanitizeSvg(), is drawn
    through `<img>`, and is sandboxed by the CSP below. That header is required. */
function isInlineSafe(contentType: string | undefined): boolean {
  if (!contentType) return false;
  const type = contentType.split(";")[0].trim().toLowerCase();
  return (
    type.startsWith("image/") ||
    type.startsWith("video/") ||
    type.startsWith("audio/")
  );
}

// Avatars and emoji stay in memory: both are re-encoded through sharp at once
// and carry their own ceilings, so a temp file would be written and deleted.

/** One ceiling, the operator's, refused as it streams rather than after the
    file has landed. Zero means unlimited. */
function uploadToDisk(field: string) {
  return function bufferUploadToDisk(req: Request, res: Response, next: NextFunction): void {
    Promise.resolve()
      .then(async () => {
        if (await refusedForStorage(res)) return;
        const cfg = await getServerConfig().catch(() => null);
        const maxBytes = typeof cfg?.upload_max_bytes === "number" ? cfg.upload_max_bytes : DEFAULT_UPLOAD_MAX_BYTES;
        const limits = typeof maxBytes === "number" && maxBytes > 0 ? { fileSize: maxBytes } : undefined;
        multer({ storage: multer.diskStorage({}), limits, defParamCharset: "utf8" }).single(field)(req, res, next);
      })
      .catch(next);
  };
}

/** Refuses an oversized avatar before it is in memory: this path re-encodes
    rather than streaming, so a later check governs storage, not allocation. */
function uploadAvatarToMemory(field: string) {
  return function bufferAvatarToMemory(req: Request, res: Response, next: NextFunction): void {
    Promise.resolve()
      .then(async () => {
        if (await refusedForStorage(res)) return;
        const cfg = await getServerConfig().catch(() => null);
        const avatarMax = typeof cfg?.avatar_max_bytes === "number" ? cfg.avatar_max_bytes : DEFAULT_AVATAR_MAX_BYTES;
        const uploadMax = typeof cfg?.upload_max_bytes === "number" ? cfg.upload_max_bytes : DEFAULT_UPLOAD_MAX_BYTES;
        // A video banner or avatar follows the upload limit; a picture is held to the avatar one below.
        const maxBytes = workerTranscodesVideo() && avatarMax > 0 && uploadMax > 0 ? Math.max(avatarMax, uploadMax) : avatarMax;
        const limits = typeof maxBytes === "number" && maxBytes > 0 ? { fileSize: maxBytes } : undefined;
        multer({ storage: multer.memoryStorage(), limits, defParamCharset: "utf8" }).single(field)(req, res, next);
      })
      .catch(next);
  };
}

/** Every exit path, including the ones that threw: otherwise a failed
    validation leaves its bytes on the host's disk. */
async function discardTemp(file: Express.Multer.File | undefined): Promise<void> {
  if (!file?.path) return;
  await unlink(file.path).catch((e: NodeJS.ErrnoException) => {
    if (e.code !== "ENOENT") consola.warn("upload temp cleanup failed", file.path, e);
  });
}

export const uploadsRouter = express.Router();

function parseDimField(val: unknown): number | null {
  if (typeof val === "string") {
    const n = Number(val);
    if (Number.isFinite(n) && n > 0) return Math.round(n);
  }
  return null;
}

uploadsRouter.post(
  "/",
  requireBearerToken,
  // Before multer, not after: refusing a hundred megabytes once it has already
  // been written to disk is a refusal that still cost the disk write.
  (req: Request, res: Response, next: NextFunction): void => {
    ensurePermission(req, res, "attach_files")
      .then((ok) => { if (ok) next(); })
      .catch(next);
  },
  uploadToDisk("file"),
  (req: Request, res: Response, next: NextFunction): void => {
    const file = req.file;
    if (!file) {
      res.status(400).json({ error: "file is required" });
      return;
    }
    const folder = uploadsFolder();

    Promise.resolve()
      .then(async () => {
        const cfg = await getServerConfig().catch(() => null);
        const maxBytes = (typeof cfg?.upload_max_bytes === "number" ? cfg.upload_max_bytes : DEFAULT_UPLOAD_MAX_BYTES);

        // Shared with the Discord importer, so both store a file the same way.
        const stored = await storeUploadedFile({
          folder,
          path: file.path,
          size: file.size,
          mimetype: file.mimetype,
          originalName: file.originalname,
          sealed: isSealedUpload(req.body),
          uploadedBy: req.tokenPayload?.serverUserId ?? null,
          maxBytes,
          claimedWidth: parseDimField(req.body?.width),
          claimedHeight: parseDimField(req.body?.height),
        });
        if (!stored.ok) {
          res.status(stored.status).json({ error: stored.error, message: stored.message });
          return;
        }
        res.status(201).json({ fileId: stored.fileId, key: stored.key, thumbnailKey: null, processing: !!stored.processing });
      })
      // Every exit path, including the early returns and anything that threw:
      // multer's temp file is ours and nothing else removes it.
      .finally(() => discardTemp(file))
      .catch(next);
  },
);

/** One pipeline for every picture. Only an avatar or a banner is put on the
    uploader's own row; a group picture doing that was GRYT-1182. */
const storeAvatarImage = (purpose: "avatar" | "group" | "webhook" | "banner") =>
  (req: Request, res: Response, next: NextFunction): void => {
    const file = req.file;
    if (!file) { res.status(400).json({ error: "file_required", message: "file is required" }); return; }
    const isVideo = VIDEO_TYPES.has((file.mimetype || "").toLowerCase()) && (purpose === "avatar" || purpose === "banner");
    if (isVideo && !workerTranscodesVideo()) {
      res.status(415).json({ error: "video_unsupported", message: "This server can't take a video here. Use a picture instead." });
      return;
    }
    if (!isVideo && !(file.mimetype || "").startsWith("image/")) { res.status(400).json({ error: "invalid_file", message: "Only image files are allowed" }); return; }

    const what = { avatar: "Avatar", group: "Group picture", webhook: "Webhook avatar", banner: "Banner" }[purpose];
    if (uploadsDisabled()) { res.status(503).json(STORAGE_DISABLED); return; }

    const folder = uploadsFolder();
    const serverUserId = req.tokenPayload?.serverUserId;
    if (!serverUserId) { res.status(401).json({ error: "auth_required" }); return; }

    Promise.resolve()
      .then(async () => {
        const cfg = await getServerConfig().catch(() => null);
        if (isVideo && cfg?.video_profiles_enabled === false) {
          res.status(415).json({ error: "video_disabled", message: "This server's owner has turned off video avatars and banners. Use a picture instead." });
          return;
        }
        const configured = isVideo ? cfg?.upload_max_bytes : cfg?.avatar_max_bytes;
        const fallback = isVideo ? DEFAULT_UPLOAD_MAX_BYTES : DEFAULT_AVATAR_MAX_BYTES;
        const maxBytes = typeof configured === "number" ? configured : fallback;

        // No exemption for animated files: a file over the limit is refused
        // whatever is in it.
        if (typeof maxBytes === "number" && maxBytes > 0 && file.size > maxBytes) {
          res.status(413).json({
            error: "file_too_large",
            message: `${what} too large. Max ${(maxBytes / (1024 * 1024)).toFixed(1)}MB.`,
          });
          return;
        }

        // SVG never reaches sharp. Stored as the sanitised vector; see
        // svgSanitize.ts for why that is enough.
        if ((file.mimetype || "").toLowerCase() === "image/svg+xml") {
          // A vector is not cut to the 5:2 box, so a banner is always a raster.
          if (purpose === "banner") {
            res.status(400).json({ error: "invalid_file", message: "A banner can't be an SVG." });
            return;
          }
          const svg = sanitizeSvg(file.buffer);
          if (!svg.valid) {
            res.status(400).json({ error: "invalid_file", message: svg.reason });
            return;
          }

          const fileId = uuidv4();
          const body = Buffer.from(svg.svg, "utf8");
          const key = `avatars/${fileId}.svg`;
          await putObject({ folder, key, body, contentType: "image/svg+xml" });

          // No thumbnail: a vector is already the small one, and anything
          // asking for a thumb falls back to the file.
          await insertFile({
            file_id: fileId,
            s3_key: key,
            mime: "image/svg+xml",
            size: body.length,
            width: svg.width,
            height: svg.height,
            thumbnail_key: null,
            original_name: file.originalname || null,
            uploaded_by_server_user_id: serverUserId,
          });

          if (purpose === "avatar") await setUserAvatar(serverUserId, fileId);
          res.json({ fileId, processing: false });
          return;
        }

        // With a worker that clears quarantine the server never decodes it, whatever the picture is for.
        // A video only ever gets here with a worker that transcodes it.
        const stored = isVideo || workerClearsQuarantine()
          ? { ok: true as const, processing: true, ...(await quarantineUpload({
              folder,
              use: purpose === "banner" ? "banners" : "avatars",
              bytes: file.buffer,
              mime: (file.mimetype || "application/octet-stream").toLowerCase(),
              originalName: file.originalname || null,
              uploadedBy: serverUserId,
            })) }
          : await storeAvatarPicture({
          folder,
          bytes: file.buffer,
          mime: file.mimetype || "",
          originalName: file.originalname || null,
          uploadedBy: serverUserId,
          maxBytes,
          what,
          ...(purpose === "banner" ? { box: BANNER_BOX, prefix: "banners" } : {}),
        });
        if (!stored.ok) {
          res.status(stored.status).json({ error: stored.error, message: stored.message });
          return;
        }

        if ((purpose === "avatar" || purpose === "banner") && stored.processing) {
          // Not theirs until the worker has written it out, so a refused file never replaces a working one.
          void applyWhenSettled(purpose, serverUserId, stored.fileId);
          res.status(201).json({ [purpose === "avatar" ? "avatarFileId" : "bannerFileId"]: stored.fileId, processing: true });
        } else if (purpose === "avatar") {
          await updateUserAvatar(serverUserId, stored.fileId);
          res.status(201).json({ avatarFileId: stored.fileId, processing: stored.processing });
        } else if (purpose === "banner") {
          const previous = (await getUserByServerId(serverUserId))?.banner_file_id ?? null;
          await setUserBanner(serverUserId, stored.fileId);
          if (previous && previous !== stored.fileId) await deleteUnreferencedFiles([previous]);
          res.status(201).json({ bannerFileId: stored.fileId, processing: stored.processing });
        } else {
          res.status(201).json({ fileId: stored.fileId, processing: stored.processing });
        }
      })
      .catch(next);
  };

uploadsRouter.post(
  "/avatar",
  requireBearerToken,
  /* `upload_avatar_image`, not `change_avatar`: this endpoint only ever gets a
     picture, so there is no flag for a modified client to lie about. */
  (req: Request, res: Response, next: NextFunction): void => {
    ensurePermission(req, res, "upload_avatar_image")
      .then((ok) => { if (ok) next(); })
      .catch(next);
  },
  uploadAvatarToMemory("file"),
  storeAvatarImage("avatar"),
);

uploadsRouter.post(
  "/banner",
  requireBearerToken,
  (req: Request, res: Response, next: NextFunction): void => {
    ensurePermission(req, res, "upload_banner_image")
      .then((ok) => { if (ok) next(); })
      .catch(next);
  },
  uploadAvatarToMemory("file"),
  storeAvatarImage("banner"),
);

// Ungated, unlike DELETE /avatar: losing the upload permission must not strand a banner.
uploadsRouter.delete(
  "/banner",
  requireBearerToken,
  (req: Request, res: Response, next: NextFunction): void => {
    const serverUserId = req.tokenPayload?.serverUserId;
    if (!serverUserId) { res.status(401).json({ error: "auth_required" }); return; }
    Promise.resolve()
      .then(async () => {
        const previous = (await getUserByServerId(serverUserId))?.banner_file_id ?? null;
        await setUserBanner(serverUserId, null);
        if (previous) await deleteUnreferencedFiles([previous]);
        res.status(200).json({ ok: true });
      })
      .catch(next);
  },
);

uploadsRouter.post(
  "/group-icon",
  requireBearerToken,
  // The permission the group handlers ask for, since only they use this file.
  (req: Request, res: Response, next: NextFunction): void => {
    ensurePermission(req, res, "send_direct_messages")
      .then((ok) => { if (ok) next(); })
      .catch(next);
  },
  uploadAvatarToMemory("file"),
  storeAvatarImage("group"),
);

uploadsRouter.post(
  "/webhook-avatar",
  requireBearerToken,
  // The permission every webhook route asks for, since only they use this file.
  (req: Request, res: Response, next: NextFunction): void => {
    ensurePermission(req, res, "manage_webhooks")
      .then((ok) => { if (ok) next(); })
      .catch(next);
  },
  uploadAvatarToMemory("file"),
  storeAvatarImage("webhook"),
);

uploadsRouter.delete(
  "/avatar",
  requireBearerToken,
  (req: Request, res: Response, next: NextFunction): void => {
    const serverUserId = req.tokenPayload?.serverUserId;
    if (!serverUserId) { res.status(401).json({ error: "auth_required" }); return; }

    // Same permission as setting one, or the gate bites in one direction and
    // "reset to default" walks around it.
    Promise.resolve()
      .then(async () => {
        if (!(await ensurePermission(req, res, "change_avatar"))) return;

        // Clear avatar reference (we intentionally do not delete old files from S3).
        // Passing null clears `avatar_file_id` in both user tables.
        await setUserAvatar(serverUserId, null);
        res.status(200).json({ ok: true });
      })
      .catch(next);
  }
);

interface FileReader { serverUserId: string; grytUserId: string }

/** Says who is asking, from a signed URL or the old `?t=` file token. Whether they
    may read this file is `fileReadVerdict`. */
async function fileReader(req: Request, fileId: string): Promise<FileReader | null> {
  const host = req.headers.host || "unknown";
  const signed = readSignedFileUrl(req.query as Record<string, unknown>);
  if (signed) return signedFileReader(signed, fileId, req.query.thumb === "1", host);

  // Old clients until GRYT-1586, which drops `?t=` once they have had a release to update.
  const raw = req.query.t;
  const token = typeof raw === "string" ? raw : null;
  if (!token) return null;

  const payload = verifyFileToken(token);
  if (!payload) return null;

  if (payload.serverHost !== host) return null;

  try {
    const cfg = await getServerConfig();
    const currentVersion = cfg?.token_version ?? 0;
    if ((payload.tokenVersion ?? 0) !== currentVersion) return null;

    // A file token lives twelve hours against an access token's fifteen
    // minutes, so an ended session would keep reading uploads all day.
    const member = await getUserByServerId(payload.serverUserId);
    if (!member) return null;
    if ((payload.userTokenVersion ?? 0) !== (member.token_version ?? 0)) return null;
  } catch {
    // The config is unreadable, so the version cannot be checked. Refuse rather
    // than serve: this is the path that had no check at all until GRYT-740.
    return null;
  }

  return payload;
}

export async function signedFileReader(signed: SignedFileUrl, fileId: string, thumb: boolean, serverHost: string): Promise<FileReader | null> {
  try {
    const cfg = await getServerConfig();
    const member = await getUserByServerId(signed.user);
    if (!member) return null;
    const valid = checkSignedFileUrl(signed, {
      fileId,
      thumb,
      serverHost,
      tokenVersion: cfg?.token_version ?? 0,
      userTokenVersion: member.token_version ?? 0,
    });
    return valid ? { serverUserId: member.server_user_id, grytUserId: member.gryt_user_id } : null;
  } catch {
    return null;
  }
}

uploadsRouter.get(
  "/files/:fileId",
  (req: Request, res: Response, next: NextFunction): void => {
    const fileId = String(req.params.fileId);
    if (!fileId) { res.status(400).json({ error: "fileId is required" }); return; }

    if (uploadsDisabled()) { res.status(503).json(STORAGE_DISABLED); return; }

    const folder = uploadsFolder();

    Promise.resolve()
      .then(async () => {
        // Before the lookup, so an unauthenticated caller cannot use the 404 to
        // learn which file ids exist.
        const reader = await fileReader(req, fileId);
        if (!reader) {
          res.status(401).json({ error: "auth_required", message: "A signed link or file token is required to read uploads." });
          return;
        }

        // Somebody else's file answers exactly like no file, so ids are not confirmed.
        const verdict = await fileReadVerdict(fileId, reader.serverUserId, reader.grytUserId);
        if (verdict === "undetermined") {
          res.status(503).json({ error: "unavailable", message: "Could not check that just now. Try again in a moment." });
          return;
        }
        const found = verdict === "allowed" ? await getFile(fileId) : null;
        if (!found) { res.status(404).json({ error: "File not found" }); return; }
        if (found.deleted_at) { res.status(410).json({ error: "file_deleted", message: "This file was deleted." }); return; }
        // Wait for the worker's copy, or say it isn't ready.
        const settled = await waitOutOfQuarantine(fileId, found, getFile, QUARANTINE_WAIT_MS);
        // A chat file the worker couldn't convert is still offered, but only ever as a download.
        const asRawDownload = settled === "refused" && req.query.thumb !== "1" && found.s3_key.startsWith(`${QUARANTINE_PREFIX}uploads/`);
        const fileMeta = asRawDownload ? found : settled;
        if (fileMeta === "refused") {
          res.setHeader("Cache-Control", "no-store");
          res.status(404).json({ error: "media_refused", message: "This file could not be processed." });
          return;
        }
        if (!fileMeta) {
          res.setHeader("Cache-Control", "no-store");
          res.status(503).json({ error: "media_not_ready", message: "This file is still being processed." });
          return;
        }

        const thumbKey = req.query.thumb === "1" ? fileMeta.thumbnail_key : null;
        const useThumb = Boolean(thumbKey);
        const s3Key = thumbKey || fileMeta.s3_key;
        const totalSize = useThumb ? null : (fileMeta.size ?? null);

        const rangeHeader = req.headers.range;

        // IMPORTANT: do not redirect to S3/MinIO endpoints. In dev those are often localhost,
        // and browsers cannot reach the server's localhost. Stream through the API instead.
        let obj: Awaited<ReturnType<typeof getObject>>;
        try {
          obj = await getObject({ folder, key: s3Key, range: rangeHeader || undefined });
        } catch (err) {
          if (!(err instanceof RangeNotSatisfiableError)) throw err;
          res.status(416).setHeader("Content-Range", `bytes */${err.size}`);
          res.setHeader("Content-Length", "0");
          res.end();
          return;
        }
        const body = obj.Body;
        if (!body) {
          res.status(502).json({ error: "s3_error", message: "Empty S3 response body" });
          return;
        }

        let contentType = useThumb
          ? (mime.lookup(fileMeta.thumbnail_key || "") || "image/avif")
          : (fileMeta.mime || undefined);
        if (asRawDownload) contentType = "application/octet-stream";
        if (contentType) res.setHeader("Content-Type", contentType);
        // `private`, not `public`: the URL carries a credential, and a shared
        // cache would hand one person's file to whoever asked next.
        res.setHeader("Cache-Control", "private, max-age=60");
        res.setHeader("Accept-Ranges", "bytes");

        // Uploads are served from the API's own origin, so a document that runs
        // here runs with the session. These three assume the checks were passed.
        res.setHeader("X-Content-Type-Options", "nosniff");
        res.setHeader("Content-Security-Policy", "default-src 'none'; sandbox");

        if (req.query.download === "1" || !isInlineSafe(contentType)) {
          const fileName = fileMeta.original_name || `${fileId}.${mime.extension(fileMeta.mime || "") || "bin"}`;
          res.setHeader("Content-Disposition", attachmentDisposition(fileName));
        }

        if (obj.ContentRange) {
          res.status(206);
          res.setHeader("Content-Range", obj.ContentRange);
        } else if (totalSize != null) {
          res.setHeader("Content-Length", String(totalSize));
        }

        if (obj.ContentLength != null) {
          res.setHeader("Content-Length", String(obj.ContentLength));
        }

        sendStoredBody(body, res, `file ${fileId}`);
      })
      .catch(next);
  },
);
