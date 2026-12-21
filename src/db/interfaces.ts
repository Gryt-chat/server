import type { ChannelPoster } from "../utils/channelPoster";
import type { PublicPoll, StoredPoll } from "../polls/poll";
import { randomBytes, scrypt as scryptCb, timingSafeEqual } from "crypto";
import { promisify } from "util";

import type { Permission } from "../constants/permissions";
import type { SpamSensitivity } from "../moderation/spamFilter";
import type { ChatVideoMode } from "../settings/chatVideoMode";
import type { PlanMode } from "../settings/planMode";
import type { CensorStyle, ProfanityMode } from "../utils/profanityFilter";

export type { ChatVideoMode, CensorStyle, ProfanityMode, SpamSensitivity };

/**
 * Not about identity tiers. A list, because the reader and the writer both check
 * against it and drifted when they each had their own.
 */
export const JOIN_POLICIES = ["invite", "open", "request"] as const;

export type JoinPolicy = (typeof JOIN_POLICIES)[number];

/** Whether an untrusted value is one of them. Refuses rather than defaulting. */
export function isJoinPolicy(v: unknown): v is JoinPolicy {
  return typeof v === "string" && (JOIN_POLICIES as readonly string[]).includes(v);
}

/** One row per identity, so asking repeatedly builds no queue, and kept after
    the decision, or a denial lets them ask again immediately. */
export interface ServerJoinRequestRecord {
  gryt_user_id: string;
  nickname: string;
  note: string | null;
  status: "pending" | "approved" | "denied";
  created_at: Date;
  decided_at: Date | null;
  decided_by_server_user_id: string | null;
}

const scrypt = promisify(scryptCb);

// ── User types ───────────────────────────────────────────────────

export interface UserRecord {
  gryt_user_id: string;
  server_user_id: string;
  nickname: string;
  avatar_file_id?: string;
  /** The member card banner. Only sent while they may upload; see `buildMemberList`. */
  banner_file_id: string | null;
  joined_with_invite_code?: string;
  created_at: Date;
  last_seen: Date;
  last_token_refresh?: Date;
  is_active: boolean;
  /** Per member, where `server_config.token_version` is everybody at once. A
      revoked session survives until it next speaks to the server. */
  token_version: number;
  /** Server mute and deafen, which belong to the user rather than the socket. */
  is_server_muted: boolean;
  is_server_deafened: boolean;
  /** When a timed mute lifts. Null means it stays until removed. */
  server_mute_expires_at: Date | null;
  /** A count and a time rather than the names. Zero means not since this was
      recorded, which for older rows is not the same as never. */
  nickname_change_count: number;
  nickname_changed_at: Date | null;
  /** Opaque on purpose: a server vouching for the binding would vouch for what a
      member has to check anyway. */
  dm_key_binding: string | null;
  /** Signed by the same identity key as `dm_key_binding`, which is checked on the way in. */
  person_key_binding: string | null;
  /** When a device with the current key was last connected, in ms, and what it calls itself. */
  dm_key_seen_at: number | null;
  dm_key_holder: string | null;
  /** The account key the identity service vouched for at this member's last certificate join. */
  account_key: string | null;
  /** Null when they have no designed look. Stored and passed on without being
      read — see `utils/wornString.ts`. */
  avatar_worn: string | null;
  /** JSON from `normaliseCardStyle`, never parsed here. Null is the default card. */
  card_style: string | null;
  bio: string | null;
  pronouns: string | null;
  status_line: string | null;
}

// ── Conversation types ───────────────────────────────────────────

/** `messages.conversation_id` holds both kinds of id, and which one it is
    decides who may read it. */
export interface ConversationRecord {
  conversation_id: string;
  /** A `dm`'s id is derived from its pair, so opening is idempotent. A `group`'s
      is random, because a derived id cannot survive an addition. */
  kind: "dm" | "group";
  /** What a group is called, when somebody named it. Always null on a `dm`. */
  name: string | null;
  /** Null means the clients draw one from the name: a stored generated image
      would freeze against a rename. */
  icon_file_id: string | null;
  /** JSON from utils/dmTheme, or null for the default look. Both kinds. */
  theme: string | null;
  /** Who last set or cleared the theme, and when. Null until somebody does. */
  theme_changed_by: string | null;
  theme_changed_at: Date | null;
  created_by_server_user_id: string | null;
  created_at: Date;
  last_message_at: Date | null;
}

// ── Message types ────────────────────────────────────────────────

export interface Reaction {
  src: string;
  amount: number;
  users: string[];
}

export interface ForumTag {
  id: string;
  name: string;
  emoji?: string | null;
  color?: string | null;
}

export type ThreadStatus = "open" | "solved" | "closed";

/** The root stays in the normal timeline and replies carry `thread_id` and are
    kept out of it. The counters are maintained on every reply and delete. */
export interface ThreadRecord {
  thread_id: string;
  conversation_id: string;
  root_message_id: string;
  title: string | null;
  created_by: string;
  status: ThreadStatus;
  /** Tag ids from the channel's forum_tags this topic carries. GRYT-981 Stage 3. */
  tags: string[];
  reply_count: number;
  locked: boolean;
  /** The reply that solved it, set with the status. Null when open or solved without one. */
  answer_message_id: string | null;
  created_at: Date;
  last_message_at: Date;
}

export interface MessageRecord {
  conversation_id: string;
  message_id: string;
  sender_server_id: string;
  text: string | null;
  /** Opaque, and `text` is null whenever it is set: there is no plaintext copy
      anywhere, which is the point. */
  sealed?: string | null;
  created_at: Date;
  edited_at?: Date | null;
  attachments: string[] | null;
  reactions: Reaction[] | null;
  reply_to_message_id?: string | null;
  /** Independent of `reply_to_message_id`, since a thread message may still
      quote one. Replies are filtered out of the channel timeline. */
  thread_id?: string | null;
  sender_nickname?: string;
  sender_avatar_file_id?: string;
  /** Whether a bot wrote this. Derived from the sender's id, never stored. */
  sender_is_bot?: boolean;
  profanity_matches?: { startIndex: number; endIndex: number }[];
  enriched_attachments?: EnrichedAttachment[];
  /** Only a webhook posts these. Their pictures are files on this server, never remote URLs. */
  cards?: StoredWebhookCard[] | null;
  /** `text` is a summary the server wrote for clients that can't draw cards. */
  text_fallback?: boolean;
  /** What a webhook posted under. Enrichment turns it into sender_nickname. */
  sender_display_name?: string | null;
  /** When it was pinned and by whom (GRYT-1619). Absent on a message that isn't. */
  pinned_at?: Date | null;
  pinned_by?: string | null;
  /** Set on the notice the server writes for apps from before MLS, sent as "system".
      Apps that read MLS hide these rows (GRYT-1508). */
  mls_placeholder?: MlsPlaceholder;
  /** Stored with every vote; clients get `publicPoll`'s view of it instead (GRYT-1732). */
  poll?: StoredPoll | PublicPoll;
}

export interface MlsPlaceholder {
  /** The entry in the conversation's MLS group log this row stands in for. */
  seq: number;
  /** Who really sent it, so a block hides the notice too. */
  sender_server_id: string;
}

export interface StoredWebhookCard {
  title?: string;
  url?: string;
  description?: string;
  /** `#rrggbb`. */
  color?: string;
  author?: { name: string; url?: string; icon_file_id?: string };
  fields?: { name: string; value: string; inline: boolean }[];
  image_file_id?: string;
  thumbnail_file_id?: string;
  footer?: { text: string; icon_file_id?: string };
  /** ISO 8601. */
  timestamp?: string;
}

export interface EnrichedAttachment {
  file_id: string;
  mime: string | null;
  size: number | null;
  original_name: string | null;
  width: number | null;
  height: number | null;
  has_thumbnail: boolean;
  /** Still with the image worker: the client shows a loader instead of fetching it (GRYT-1669). */
  processing?: boolean;
  /** The worker could not write it out, so it is never served. */
  refused?: boolean;
}

export interface FileRecord {
  file_id: string;
  s3_key: string;
  mime: string | null;
  size: number | null;
  width: number | null;
  height: number | null;
  thumbnail_key: string | null;
  /** Pixel size of the thumbnail, or null if it was made before this was recorded. */
  thumbnail_px: number | null;
  original_name: string | null;
  /** Dominant colour of the image as #rrggbb, or null if never computed. */
  dominant_color: string | null;
  /** Null for anything uploaded before GRYT-921, which recorded no uploader. */
  uploaded_by_server_user_id?: string | null;
  /** Set when an owner deleted it to free space. The row stays so its messages can say so. */
  deleted_at?: Date | null;
  created_at: Date;
}

/** What {@link FileRecord} is owned by, for deciding who may read it. */
export interface FileOwnership {
  uploadedBy: string | null;
  /** A member's avatar or banner, or a webhook's avatar, which every member sees. */
  isAvatar: boolean;
  /** Conversations with a message carrying it: channel ids and DM ids alike. */
  attachedTo: string[];
  /** Group conversations using it as their picture. */
  groupIconOf: string[];
}

// ── Server config types ──────────────────────────────────────────

// 100MB is what Cloudflare allows on Free and Pro, so a higher default only
// confuses anyone behind a tunnel. Memory is bounded by MAX_INPUT_PIXELS.
export const DEFAULT_AVATAR_MAX_BYTES = 8 * 1024 * 1024;
export const DEFAULT_UPLOAD_MAX_BYTES = 25 * 1024 * 1024;
export const DEFAULT_EMOJI_MAX_BYTES = 2 * 1024 * 1024;

/** The size cap is per file, so without this one message can name a hundred of
    them. */
export const DEFAULT_MAX_ATTACHMENTS_PER_MESSAGE = 50;
export const DEFAULT_VOICE_MAX_BITRATE_BPS = 96_000;

export interface ServerConfigRecord {
  owner_gryt_user_id: string | null;
  token_version: number;
  display_name: string | null;
  description: string | null;
  icon_url: string | null;
  password_salt: string | null;
  password_hash: string | null;
  password_algo: string | null;
  avatar_max_bytes: number | null;
  upload_max_bytes: number | null;
  emoji_max_bytes: number | null;
  voice_max_bitrate_bps: number | null;
  profanity_mode: ProfanityMode;
  profanity_censor_style: CensorStyle;
  system_channel_id: string | null;
  lan_open: boolean;
  join_policy: JoinPolicy;
  /** Split by tier, because a public server hands an account `member` and a
      local key `guest`. Both default to `member`. */
  default_role_account: string;
  default_role_local: string;
  bot_join_policy: BotJoinPolicy;
  discoverable: boolean;
  allow_dms: boolean;
  /** On unless the owner turns it off. */
  spam_filter_enabled: boolean;
  spam_filter_sensitivity: SpamSensitivity;
  /** Whether members may use a video avatar or banner, where the worker can transcode one. */
  video_profiles_enabled: boolean;
  chat_video_mode: ChatVideoMode;
  plan_video_max: string | null;
  plan_mode: PlanMode;
  /** Holds a linked device's sealed history for it (GRYT-2055). */
  link_history_enabled: boolean;
  /** Whether messages here may show other Gryt servers' custom emoji. Off: they load from another host. */
  external_emojis_enabled: boolean;
  is_configured: boolean;
  created_at: Date;
  updated_at: Date;
}

/** A bare string, since a server defines its own roles. An id with no definition
    resolves to the fallback rather than being rejected on read. */
export type ServerRole = string;

export interface ServerRoleRecord {
  server_user_id: string;
  role: ServerRole;
  created_at: Date;
  updated_at: Date;
}

/**
 * `rank` is who may act on whom and `permissions` what the holder may do.
 * The five `is_system` roles are editable and never deletable.
 */
export interface RoleDefinitionRecord {
  role_id: string;
  name: string;
  /** `#rrggbb`, or null to let the client pick. */
  color: string | null;
  rank: number;
  permissions: Permission[];
  is_system: boolean;
  /** Off until somebody ticks it, and never settable on owner, admin, or a role
      that grants permissions. The rules live in `services/inviteRoles.ts`. */
  grantable_by_invite: boolean;
  /** "Anyone can mention this role": pinging it then needs no Mention everyone. */
  mentionable: boolean;
  /** Both null is never and both set means both must be true, since time alone
      lands a trusted tier on an account that never spoke. Promotion only. */
  auto_grant_after_days: number | null;
  auto_grant_after_messages: number | null;
  created_at: Date;
  updated_at: Date;
}

/** Where a bot stands with the operator. */
export type BotStatus = "pending" | "approved" | "denied";

/**
 * `requested_permissions` is written once. `granted_permissions` is the bot's
 * whole set: it holds no roles, so no role edit widens one.
 */
export interface BotRecord {
  registration_id: string;
  bot_id: string | null;
  claim_token: string | null;
  nickname: string;
  description: string | null;
  requested_permissions: Permission[];
  granted_permissions: Permission[];
  /** Zero means it cannot kick, ban or mute anybody, which is where most bots
      should stay: deleting a message is not acting on a person. */
  rank: number;
  status: BotStatus;
  created_at: Date;
  updated_at: Date;
  decided_at: Date | null;
  decided_by_server_user_id: string | null;
  /** What an approved bot has asked for since, waiting on an admin (GRYT-2006). */
  more_permissions: Permission[];
  /** Asked for later and turned down, so the next knock doesn't ask again. */
  declined_permissions: Permission[];
}

/** `request` records a knock and admits nothing; `disabled` refuses at the door,
    for a server that only wants the bots it set up itself. */
export type BotJoinPolicy = "request" | "disabled";

export interface ServerBanRecord {
  gryt_user_id: string;
  banned_by_server_user_id: string;
  reason: string | null;
  created_at: Date;
  /** When the ban lifts by itself. Null means permanent. */
  expires_at: Date | null;
  /** Both null when the user row is gone, so callers must fall back to the id. */
  nickname: string | null;
  banned_by_nickname: string | null;
}

// ── Channel types ────────────────────────────────────────────────

/** The same three words the client's per-channel setting uses. */
export type ChannelNotificationLevel = "all" | "mentions" | "none";

export interface ServerChannelRecord {
  channel_id: string;
  name: string;
  type: "text" | "voice";
  position: number;
  description: string | null;
  require_push_to_talk: boolean;
  disable_rnnoise: boolean;
  max_bitrate: number | null;
  esports_mode: boolean;
  text_in_voice: boolean;
  /** A normal chat stream or a forum of topics. Voice channels ignore it. */
  layout: "chat" | "forum";
  /** Only bots, webhooks and system messages may post: a human holding
      send_messages is still refused, in the send path. */
  automated: boolean;
  /** What a member hears here until they pick their own level. Null follows
      the kind: an automated channel is "none", anything else "all". */
  default_notification: ChannelNotificationLevel | null;
  /** The tags a forum channel offers its topics. Empty on a normal channel. GRYT-981. */
  forum_tags: ForumTag[];
  poster: ChannelPoster | null;
  /** `#rrggbb`, tinting the channel's icon and header. */
  color: string | null;
  /** Null means anybody holding send_messages, which is every channel unless an
      operator narrows it. */
  post_min_rank: number | null;
  /** Null means no scope of its own. Never resolve a permission by reading
      this; `resolveChannelScopes` is the one answer, folder included. */
  permission_scope_id: string | null;
  /** Whether a channel with no scope of its own takes its folder's. False once
      somebody picks its permissions, which only shows for Everyone. */
  follows_folder: boolean;
  /** Migrated into a scope on upgrade and unread afterwards. Kept so a rollback
      still enforces the gate it had rather than losing it silently. */
  view_min_rank: number | null;
  created_at: Date;
  updated_at: Date;
}

/** Allow grants a permission the role lacks; deny takes one it holds. */
export type RuleEffect = "allow" | "deny";

/**
 * `is_template` tells a shared, named, listed template from the private scope
 * that belongs to one channel and dies with it.
 */
export interface ChannelPermissionScopeRecord {
  scope_id: string;
  name: string | null;
  is_template: boolean;
  is_system: boolean;
  created_at: Date;
  updated_at: Date;
}

/**
 * There is no row for inherit, that is the absence of one, so a permission added
 * to the catalogue later needs no backfill.
 */
export interface ChannelPermissionRuleRecord {
  scope_id: string;
  role_id: string;
  permission: string;
  effect: RuleEffect;
}

export type ServerSidebarItemKind =
  | "channel"
  | "separator"
  | "spacer"
  | "folder";

export interface ServerSidebarItemRecord {
  item_id: string;
  kind: ServerSidebarItemKind;
  position: number;
  channel_id: string | null;
  spacer_height: number | null;
  /** The name, for a separator or a folder. Null for the rest. */
  label: string | null;
  /** Only a channel may have one: the sidebar has one indent step, and a divider
      inside a folder divides nothing. */
  parent_item_id: string | null;
  /** A folder's scope, taken by every channel in it that follows it. */
  permission_scope_id: string | null;
  created_at: Date;
  updated_at: Date;
}

// ── Invite & audit types ─────────────────────────────────────────

export interface ServerInviteRecord {
  code: string;
  created_at: Date;
  created_by_server_user_id: string | null;
  expires_at: Date | null;
  max_uses: number;
  uses_remaining: number;
  uses_consumed: number;
  /** The role this invite grants on a first join, or null for none. */
  granted_role_id: string | null;
  /** A role that has climbed since is not the one that was agreed to, so the
      grant is refused. */
  granted_role_rank: number | null;
  revoked: boolean;
  note: string | null;
}

export interface ServerAuditRecord {
  created_at: Date;
  event_id: string;
  actor_server_user_id: string | null;
  action: string;
  target: string | null;
  meta_json: string | null;
}

// ── Emoji types ──────────────────────────────────────────────────

export interface EmojiRecord {
  name: string;
  file_id: string;
  s3_key: string;
  uploaded_by_server_user_id: string;
  created_at: Date;
}

export type EmojiJobStatus = "queued" | "processing" | "done" | "error" | "superseded";

export interface EmojiJobRecord {
  job_id: string;
  name: string;
  status: EmojiJobStatus;
  raw_s3_key: string;
  raw_content_type: string;
  raw_bytes: number;
  out_s3_key: string | null;
  out_content_type: string | null;
  file_id: string | null;
  error_message: string | null;
  uploaded_by_server_user_id: string;
  created_at: Date;
  updated_at: Date;
}

export interface EmojiJobListItem {
  job_id: string;
  name: string;
  status: EmojiJobStatus;
  error_message: string | null;
  created_at: Date;
  updated_at: Date;
}

// ── Image job types ─────────────────────────────────────────────

export type ImageJobStatus = "queued" | "processing" | "done" | "error";

export interface ImageJobRecord {
  job_id: string;
  file_id: string;
  status: ImageJobStatus;
  raw_s3_key: string;
  raw_content_type: string;
  raw_bytes: number;
  error_message: string | null;
  created_at: Date;
  updated_at: Date;
}

// ── Token types ──────────────────────────────────────────────────

export interface RefreshTokenRecord {
  token_id: string;
  gryt_user_id: string;
  server_user_id: string;
  created_at: Date;
  expires_at: Date;
  revoked: boolean;
}

// ── Report types ─────────────────────────────────────────────────

export interface ReportRecord {
  report_id: string;
  message_id: string;
  conversation_id: string;
  reporter_server_user_id: string;
  message_text: string | null;
  message_attachments: string[] | null;
  message_sender_server_id: string;
  message_sender_nickname: string | null;
  /** The reporter's own copy of an MLS message, which the server never had (GRYT-1557). */
  unverified: boolean;
  status: "pending" | "approved" | "deleted";
  resolved_by_server_user_id: string | null;
  created_at: Date;
  resolved_at: Date | null;
}

/**
 * `status` does not reuse the message queue's "approved", which applied to a
 * person reads as approving of them.
 */
export interface UserReportRecord {
  report_id: string;
  reported_server_user_id: string;
  /** Snapshot, so the row stays readable after they leave or are renamed. */
  reported_nickname: string | null;
  reporter_server_user_id: string;
  /** Snapshot too — see the table comment; the reporter often leaves. */
  reporter_nickname: string | null;
  reason: string;
  status: "pending" | "dismissed" | "actioned";
  resolved_by_server_user_id: string | null;
  created_at: Date;
  resolved_at: Date | null;
}

// ── Webhook types ────────────────────────────────────────────────

export interface WebhookRecord {
  webhook_id: string;
  token: string;
  channel_id: string;
  display_name: string;
  avatar_file_id: string | null;
  created_by_server_user_id: string;
  created_at: Date;
  updated_at: Date;
}

// ── Pure utility functions (no DB dependency) ────────────────────

export async function hashServerPassword(password: string): Promise<{ saltB64: string; hashB64: string; algo: string }> {
  const salt = randomBytes(16);
  const key = (await scrypt(password, salt, 32)) as Buffer;
  return { saltB64: salt.toString("base64"), hashB64: key.toString("base64"), algo: "scrypt" };
}

export async function verifyServerPassword(password: string, saltB64: string, hashB64: string): Promise<boolean> {
  try {
    const salt = Buffer.from(saltB64, "base64");
    const expected = Buffer.from(hashB64, "base64");
    const actual = (await scrypt(password, salt, expected.length)) as Buffer;
    if (actual.length !== expected.length) return false;
    return timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}
