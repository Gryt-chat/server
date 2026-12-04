/**
 * What a member may do. `rank` is separate and only decides who may act on whom.
 */
export const PERMISSIONS = [
  // ── Text ──────────────────────────────────────────────────────────
  /** See what has been said. A role without it is in the server and blind. */
  "read_messages",
  "send_messages",
  /** Start or post in a DM. `server_config.allow_dms` overrides this, and
      reading an existing conversation is not gated on it. */
  "send_direct_messages",
  /** Start a group, or add somebody to one. Talking in a group you are in is
      `send_direct_messages`. */
  "create_groups",
  /** Edit a message you sent. Somebody else's is `manage_messages`. */
  "edit_own_messages",
  /** Delete a message you sent. Somebody else's is `manage_messages`. */
  "delete_own_messages",
  "attach_files",
  "add_reactions",
  /** Pick emojis from other servers. Client-side, like link previews, and only
      while `server_config.external_emojis` is on. */
  "use_external_emojis",
  /** Channel-scoped for messages; `user:report` asks for it at server scope. */
  "report_messages",
  /** Unfurl links. Reader-side: the displaying client fetches the preview. */
  "use_link_previews",
  /** Ping with @everyone, @here or any role. Without it those go out as plain
      text; a role marked mentionable needs nothing. */
  "mention_everyone",

  // ── Voice ─────────────────────────────────────────────────────────
  /** Enter a voice channel at all. Without it the channel is not joinable. */
  "join_voice",
  /** Be unmuted once in. `join_voice` without this is a listener. */
  "speak",
  "share_video",
  "share_screen",
  /** Answering a call is `join_voice` instead, so gating both cannot leave
      somebody unable to pick up. */
  "start_calls",

  // ── Self and other members ────────────────────────────────────────
  "change_nickname",
  /** Free text about yourself that the whole server reads, like a nickname. */
  "set_activity",
  /** Choose an owl, or clear one. A string the client draws, not a file. */
  "change_avatar",
  /** Split from `change_avatar`: this one puts a stranger's file in front of
      everybody. */
  "upload_avatar_image",
  /** Put a banner image across their member card. */
  "upload_banner_image",
  /** See who else is here. */
  "view_members",
  /** Mint an invite code. */
  "create_invite",
  /** See every invite this server has issued, and revoke them. */
  "manage_invites",

  // ── Moderation ────────────────────────────────────────────────────
  /** Delete or edit somebody else's message. Your own never needs it. */
  "manage_messages",
  "kick_members",
  "ban_members",
  /** Read the ban list without being able to add to it. */
  "view_bans",
  /** Server mute, and time somebody out. */
  "mute_members",
  /** Server deafen. Separate because it decides what somebody may *hear*. */
  "deafen_members",
  /** Pull somebody out of a voice channel. */
  "disconnect_members",
  /** Read the reported-messages queue. */
  "view_reports",
  /** Act on what is in it. */
  "manage_reports",
  "manage_join_requests",

  // ── Administration ────────────────────────────────────────────────
  "manage_channels",
  /** The sidebar's layout: separators, spacers, and what order things are in. */
  "manage_sidebar",
  "manage_emojis",
  "manage_webhooks",
  /** Edit role definitions, and assign roles to members. */
  "manage_roles",
  /** Answer a bot at the door, and decide what it may do. */
  "manage_bots",
  /** Server name, description, icon, limits, join policy, the lot. */
  "manage_server",
  /** Owner-only by default: the one action that makes an account into
      another account. */
  "replace_identity",
  "view_audit_log",
  /** Whether this server is running a current build. */
  "view_server_status",
  /** Live voice rooms, latency and SFU numbers. What an AI debugging the server reads. */
  "view_diagnostics",
] as const;

export type Permission = (typeof PERMISSIONS)[number];

/**
 * Denying `read_messages` here stops the server naming the channel at all,
 * rather than greying it out. See services/channelPermissions.
 */
export const CHANNEL_PERMISSIONS = [
  "read_messages",
  "send_messages",
  "edit_own_messages",
  "delete_own_messages",
  "attach_files",
  "add_reactions",
  "report_messages",
  "use_link_previews",
  "mention_everyone",
  "manage_messages",
  "join_voice",
  "speak",
  "share_video",
  "share_screen",
] as const;

export type ChannelPermission = (typeof CHANNEL_PERMISSIONS)[number];

const CHANNEL_PERMISSION_SET: ReadonlySet<string> = new Set(CHANNEL_PERMISSIONS);

/** Whether this permission means anything when scoped to one channel. */
export function isChannelPermission(value: unknown): value is ChannelPermission {
  return typeof value === "string" && CHANNEL_PERMISSION_SET.has(value);
}

const PERMISSION_SET: ReadonlySet<string> = new Set(PERMISSIONS);

export function isPermission(value: unknown): value is Permission {
  return typeof value === "string" && PERMISSION_SET.has(value);
}

/** A role edited by a newer server can name a permission this build lacks.
    Dropping it fails shut. */
export function normalizePermissions(value: unknown): Permission[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<Permission>();
  for (const entry of value) {
    if (isPermission(entry)) seen.add(entry);
  }
  return PERMISSIONS.filter((p) => seen.has(p));
}

// ── Built-in roles ──────────────────────────────────────────────────

/**
 * Editable but never deletable: the defaults and the owner fall back to them.
 */
export interface BuiltInRole {
  id: string;
  name: string;
  rank: number;
  color: string | null;
  permissions: readonly Permission[];
}

const EVERY_PERMISSION = PERMISSIONS;

/** Not a floor. The set every role gets on upgrade, since none of these had
    a gate before. */
const OPEN_TO_EVERYONE = [
  "read_messages",
  "view_members",
  "report_messages",
  "use_link_previews",
] as const satisfies readonly Permission[];

/** The read-only tier. Seeded with the four above; read-only includes reading. */
const GUEST_PERMISSIONS = OPEN_TO_EVERYONE;

/** What a plain member could do before permissions existed. */
const MEMBER_PERMISSIONS = [
  ...OPEN_TO_EVERYONE,
  "send_messages",
  "send_direct_messages",
  "create_groups",
  "edit_own_messages",
  "delete_own_messages",
  "attach_files",
  "add_reactions",
  "use_external_emojis",
  "join_voice",
  "speak",
  "share_video",
  "share_screen",
  "start_calls",
  "change_nickname",
  "set_activity",
  "change_avatar",
  "upload_avatar_image",
  "upload_banner_image",
] as const satisfies readonly Permission[];

/** Shorter than the name suggests: `mod` gated exactly kick, mute and deafen.
    Adding more would widen the role. */
const MOD_PERMISSIONS = [
  ...MEMBER_PERMISSIONS,
  "kick_members",
  "mute_members",
  "deafen_members",
  "disconnect_members",
] as const satisfies readonly Permission[];

/** An admin who could grant `manage_roles` could hand themselves every other
    permission on the list. */
const ADMIN_PERMISSIONS = EVERY_PERMISSION.filter(
  (p) =>
    p !== "manage_roles" &&
    p !== "manage_server" &&
    p !== "replace_identity" &&
    // Owner-only to begin with: approving a bot grants permissions to
    // something nobody in the room can vouch for.
    p !== "manage_bots" &&
    p !== "view_diagnostics",
) as Permission[];

/** Spaced so a custom role slots between two built-ins without renumbering. */
export const BUILT_IN_ROLES: readonly BuiltInRole[] = [
  { id: "owner", name: "Owner", rank: 100, color: null, permissions: EVERY_PERMISSION },
  { id: "admin", name: "Admin", rank: 80, color: null, permissions: ADMIN_PERMISSIONS },
  { id: "mod", name: "Moderator", rank: 60, color: null, permissions: MOD_PERMISSIONS },
  { id: "member", name: "Member", rank: 40, color: null, permissions: MEMBER_PERMISSIONS },
  { id: "guest", name: "Guest", rank: 10, color: null, permissions: GUEST_PERMISSIONS },
];

/** Permissions that can acquire more permissions. Asked away from role editing
    too: an invite binding a role is a grant nobody watches happen. */
export const ESCALATION_PERMISSIONS: ReadonlySet<string> = new Set([
  "manage_roles",
  "manage_server",
  "replace_identity",
  "manage_bots",
]);

/** `admin` holds none of ESCALATION_PERMISSIONS, so a permission test alone
    would let an invite hand it out. */
export const ADMIN_ONLY_ROLE_IDS: ReadonlySet<string> = new Set(["owner", "admin"]);

const SYSTEM_ROLE_IDS: ReadonlySet<string> = new Set(BUILT_IN_ROLES.map((r) => r.id));

export function isSystemRole(roleId: string): boolean {
  return SYSTEM_ROLE_IDS.has(roleId);
}

/** The role somebody falls back to when theirs was deleted or never existed. */
export const FALLBACK_ROLE_ID = "member";

/** The role that always holds every permission, whatever its row says. */
export const OWNER_ROLE_ID = "owner";

/** Ids are compared exactly, so a role sometimes `Trusted` and sometimes
    `trusted` is two roles. */
export const ROLE_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,31}$/;

export function isValidRoleId(value: unknown): value is string {
  return typeof value === "string" && ROLE_ID_PATTERN.test(value);
}

// ── Upgrading an existing server ────────────────────────────────────

/**
 * A build that adds a permission does not touch stored roles, so an upgrade
 * needs this to keep behaving the same. Grants only; nothing here takes away.
 */
export interface PermissionBackfill {
  version: number;
  permission: Permission;
  /** The permission this was carved out of, or `everyone` for a new gate. */
  grantedWith: Permission | "everyone";
}

/** Bump this when adding a batch, and give the new entries the new number. */
export const PERMISSION_SCHEMA_VERSION = 12;

export const PERMISSION_BACKFILLS: readonly PermissionBackfill[] = [
  // Had no gate before: anybody admitted to the server could do all four.
  { version: 2, permission: "read_messages", grantedWith: "everyone" },
  { version: 2, permission: "view_members", grantedWith: "everyone" },
  { version: 2, permission: "report_messages", grantedWith: "everyone" },
  { version: 2, permission: "use_link_previews", grantedWith: "everyone" },

  { version: 2, permission: "edit_own_messages", grantedWith: "send_messages" },
  { version: 2, permission: "delete_own_messages", grantedWith: "send_messages" },

  { version: 2, permission: "deafen_members", grantedWith: "mute_members" },
  { version: 2, permission: "disconnect_members", grantedWith: "mute_members" },
  { version: 2, permission: "view_bans", grantedWith: "ban_members" },
  { version: 2, permission: "view_reports", grantedWith: "manage_reports" },
  { version: 2, permission: "manage_sidebar", grantedWith: "manage_channels" },
  { version: 2, permission: "replace_identity", grantedWith: "manage_server" },
  { version: 2, permission: "view_server_status", grantedWith: "view_audit_log" },

  // GRYT-460. Bots did not exist, so this goes to `manage_server` — the owner.
  { version: 3, permission: "manage_bots", grantedWith: "manage_server" },

  { version: 4, permission: "send_direct_messages", grantedWith: "send_messages" },

  // GRYT-712.
  { version: 5, permission: "start_calls", grantedWith: "send_direct_messages" },

  // GRYT-866.
  { version: 6, permission: "upload_avatar_image", grantedWith: "change_avatar" },

  /* Carved out of `change_nickname`, so a role that had nicknames taken away
     does not get this handed to it by an upgrade. */
  { version: 7, permission: "set_activity", grantedWith: "change_nickname" },

  // GRYT-1342. Groups needed only `send_direct_messages` before.
  { version: 8, permission: "create_groups", grantedWith: "send_direct_messages" },

  // GRYT-1455. A new gate, so admin-level roles only; members never get it here.
  { version: 9, permission: "mention_everyone", grantedWith: "manage_channels" },

  // Banners used the avatar-image gate before this was split out.
  { version: 10, permission: "upload_banner_image", grantedWith: "upload_avatar_image" },

  // GRYT-2005. Owner-only to begin with, like `manage_bots`.
  { version: 11, permission: "view_diagnostics", grantedWith: "manage_server" },

  // GRYT-2650. With only the server switch, anyone who could post could use them.
  { version: 12, permission: "use_external_emojis", grantedWith: "send_messages" },
];

/** Pure: getting this wrong is a silent privilege change in either direction. */
export function backfillFor(
  current: readonly string[],
  fromVersion: number,
  toVersion: number = PERMISSION_SCHEMA_VERSION,
): Permission[] {
  const held = new Set(current);
  const gained: Permission[] = [];

  for (const entry of PERMISSION_BACKFILLS) {
    if (entry.version <= fromVersion || entry.version > toVersion) continue;
    if (held.has(entry.permission)) continue;
    if (entry.grantedWith !== "everyone" && !held.has(entry.grantedWith)) continue;
    gained.push(entry.permission);
    // Added as we go, so a chain lands in one pass without ordering the list.
    held.add(entry.permission);
  }

  return gained;
}
