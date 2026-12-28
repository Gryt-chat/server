import express from "express";
import type { Request, Response, NextFunction } from "express";
import { listMessages } from "../db";
import { requireBearerToken } from "../middleware/requireBearerToken";
import { pollForViewer } from "../socket/handlers/chat";
import { DENIAL_RESPONSES, resolveConversationAccess } from "../socket/utils/conversationAccess";
import { VOICE_TEXT_OFF, voiceText } from "../socket/utils/recipients";

export const messagesRouter = express.Router();

export function pageLimit(raw: Request["query"][string]): number {
  return raw ? Math.min(Math.max(Number(raw), 1), 200) : 50;
}

messagesRouter.use(requireBearerToken);

messagesRouter.get(
  "/:conversationId",
  (req: Request, res: Response, next: NextFunction): void => {
    const { conversationId } = req.params as { conversationId: string };
    const limit = pageLimit(req.query.limit);
    const before = req.query.before ? new Date(String(req.query.before)) : undefined;

    // A bearer token says they are a member, not that this conversation is one
    // of theirs. Same rule as the socket path, from the same file.
    Promise.resolve()
      .then(() => resolveConversationAccess(conversationId, req.tokenPayload?.serverUserId))
      .then((access) => {
        if (!access.allowed) {
          const { error, message, status } = DENIAL_RESPONSES[access.reason];
          res.status(status).json({ error, message });
          return undefined;
        }
        return voiceText(conversationId).then((on) => {
          if (on === false) {
            res.status(403).json({ error: "text_disabled", message: VOICE_TEXT_OFF });
            return undefined;
          }
          return listMessages(conversationId, limit, before).then((messages) => {
            res.json({ items: messages.map((m) => pollForViewer(m, req.tokenPayload?.serverUserId)) });
          });
        });
      })
      .catch(next);
  },
);
