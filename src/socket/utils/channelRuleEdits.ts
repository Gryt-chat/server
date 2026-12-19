import type { Permission } from "../../constants/permissions";
import { isChannelPermission } from "../../constants/permissions";
import { listPermissionRules, listRoleDefinitions } from "../../db";
import type { AuthResult } from "../middleware/auth";

type Rule = { roleId: string; permission: string; effect: string };

const key = (roleId: string, permission: string, allow: boolean) => `${String(roleId).trim().slice(0, 64)}\u0000${permission}\u0000${allow ? 1 : 0}`;

/** Why the change from `old` to `next` is refused, or null. Rules already there pass untouched. */
export function rulesRefusal(
  old: ReadonlySet<string>,
  next: ReadonlySet<string>,
  rankOf: (roleId: string) => number | undefined,
  editor: { rank: number; permissions: ReadonlySet<Permission> },
): string | null {
  const changed = [...next].filter((k) => !old.has(k)).concat([...old].filter((k) => !next.has(k)));
  for (const k of changed) {
    const [roleId, permission, allow] = k.split("\u0000");
    const rank = rankOf(roleId);
    if (rank !== undefined && rank >= editor.rank) return "Cannot change channel rules for a role at or above your own.";
    if (allow === "1" && next.has(k) && !editor.permissions.has(permission as Permission)) return "Cannot allow a permission you do not have.";
  }
  return null;
}

export async function channelRulesRefusal(auth: AuthResult, oldScopeId: string | null | undefined, rules: Rule[] | undefined): Promise<string | null> {
  if (auth.isOwner) return null;
  const old = new Set(oldScopeId ? (await listPermissionRules(oldScopeId)).map((r) => key(r.role_id, r.permission, r.effect === "allow")) : []);
  const next = new Set(
    (rules ?? [])
      .filter((r) => isChannelPermission(r.permission) && (r.effect === "allow" || r.effect === "deny"))
      .map((r) => key(r.roleId, r.permission, r.effect === "allow")),
  );
  const ranks = new Map((await listRoleDefinitions()).map((d) => [d.role_id, d.rank]));
  return rulesRefusal(old, next, (r) => ranks.get(r), auth);
}
