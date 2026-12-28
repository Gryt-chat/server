import express from "express";
import type { Request, Response, NextFunction } from "express";
import { getAllRegisteredUsers } from "../db";
import { requireBearerToken } from "../middleware/requireBearerToken";
import { ensurePermission } from "../middleware/requirePermission";

export const membersRouter = express.Router();

membersRouter.use(requireBearerToken);

membersRouter.get(
  "/",
  (req: Request, res: Response, next: NextFunction): void => {
    ensurePermission(req, res, "view_members")
      .then((allowed) => (allowed ? getAllRegisteredUsers() : null))
      .then((users) => {
        if (!users) return;
        const members = users
          .filter((u) => u.is_active)
          .map((user) => ({
            serverUserId: user.server_user_id,
            nickname: user.nickname,
            lastSeen: user.last_seen,
          }));
        res.json({ items: members });
      })
      .catch(next);
  },
);
