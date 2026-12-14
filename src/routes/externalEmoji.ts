import type { Request, Response, Router } from "express";

import { getServerConfig } from "../db";
import { readSignedFileUrl } from "../utils/fileUrl";
import { createPreviewImages } from "../utils/previewImages";
import { signedFileReader } from "./uploads";

/** Signed by the client like an upload id, so an `<img>` can load it and nobody else can use the proxy. */
export const externalEmojiFileId = (src: string) => `external-emoji:${src}`;

/** Another Gryt server's emoji image, and nothing else: the reader's server is not an open proxy. */
export function isExternalEmojiUrl(src: string): boolean {
  try {
    const url = new URL(src);
    return /^https?:$/.test(url.protocol) && !url.username && !url.password
      && [...url.searchParams.keys()].every((k) => k === "v")
      && /^\/api\/emojis\/img\/[^/]+$/.test(url.pathname);
  } catch {
    return false;
  }
}

/** Fetched here so whoever runs the other server never sees the reader (GRYT-2715). */
export function registerExternalEmojiRoute(router: Router, images = createPreviewImages()): void {
  router.get("/external", (req: Request, res: Response, next): void => {
    const src = typeof req.query.src === "string" ? req.query.src : "";
    Promise.resolve()
      .then(async () => {
        const signed = readSignedFileUrl(req.query);
        const reader = signed ? await signedFileReader(signed, externalEmojiFileId(src), false, req.headers.host || "unknown") : null;
        if (!reader) {
          res.status(401).json({ error: "auth_required", message: "A signed link is required." });
          return;
        }
        const cfg = await getServerConfig();
        const id = cfg?.external_emojis_enabled === true && isExternalEmojiUrl(src) ? images.remember(src) : null;
        const image = id ? await images.load(id) : null;
        if (!image) {
          res.status(404).json({ error: "not_found" });
          return;
        }
        res.setHeader("Content-Type", image.type);
        res.setHeader("Content-Length", String(image.body.byteLength));
        res.setHeader("Cache-Control", "private, max-age=3600");
        res.setHeader("X-Content-Type-Options", "nosniff");
        res.setHeader("Content-Security-Policy", "default-src 'none'; sandbox");
        res.end(image.body);
      })
      .catch(next);
  });
}
