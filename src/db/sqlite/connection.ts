import { existsSync, mkdirSync } from "fs";
import { DatabaseSync } from "node:sqlite";
import { dirname, join } from "path";

import { AVATAR_THUMB_PX } from "../../constants/media";
import { migrateRankGatesToScopes } from "./rankGateMigration";
import { reissueAccessTokensAfterLeak } from "./tokenReissueMigration";
import {
  backfillFor,
  BUILT_IN_ROLES,
  PERMISSION_SCHEMA_VERSION,
} from "../../constants/permissions";

/** So the query modules can type their parameters without importing the driver.
    This file is the only one that knows which driver is in use. */
export type { SQLInputValue } from "node:sqlite";

let db: DatabaseSync | null = null;

export function getSqliteDb(): DatabaseSync {
  if (!db) throw new Error("SQLite not initialized. Call initSqlite() first.");
  return db;
}

export type WriteProbeResult = "ok" | "busy" | "failed";

/** Writes a row and rolls it back. BEGIN IMMEDIATE alone succeeds on a read-only
    file, and busy_timeout is 0 here so a writer in another process can't stall us. */
export function probeSqliteWrite(d: DatabaseSync | null = db): WriteProbeResult {
  if (!d) return "failed";
  if (d.isTransaction) return "busy";
  const { timeout } = d.prepare("PRAGMA busy_timeout").get() as { timeout: number };
  d.exec("PRAGMA busy_timeout = 0");
  try {
    d.exec("BEGIN IMMEDIATE");
    try {
      d.exec("INSERT OR REPLACE INTO schema_meta (key, value) VALUES ('write_probe', '')");
    } finally {
      d.exec("ROLLBACK");
    }
    return "ok";
  } catch (e) {
    const code = (e as { errcode?: number }).errcode ?? 0;
    // SQLITE_BUSY and SQLITE_LOCKED, including their extended codes.
    return (code & 0xff) === 5 || (code & 0xff) === 6 ? "busy" : "failed";
  } finally {
    d.exec(`PRAGMA busy_timeout = ${timeout}`);
  }
}

export async function initSqlite(): Promise<void> {
  const dataDir = process.env.DATA_DIR || "./data";
  const dbPath = join(dataDir, "gryt.db");

  const dir = dirname(dbPath);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });

  db = new DatabaseSync(dbPath);

  // The order matters: WAL is what lets the image worker write to this file from
  // its own process while the server holds it open.
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA busy_timeout = 5000");
  db.exec("PRAGMA foreign_keys = ON");

  createSchema(db);
  runMigrations(db);
}

function createSchema(d: DatabaseSync): void {
  d.exec(`
    CREATE TABLE IF NOT EXISTS server_config (
      id TEXT PRIMARY KEY DEFAULT 'config',
      owner_gryt_user_id TEXT,
      token_version INTEGER NOT NULL DEFAULT 0,
      display_name TEXT,
      description TEXT,
      icon_url TEXT,
      password_salt TEXT,
      password_hash TEXT,
      password_algo TEXT,
      avatar_max_bytes INTEGER,
      upload_max_bytes INTEGER,
      emoji_max_bytes INTEGER,
      voice_max_bitrate_bps INTEGER,
      profanity_mode TEXT NOT NULL DEFAULT 'censor',
      profanity_censor_style TEXT NOT NULL DEFAULT 'emoji',
      system_channel_id TEXT,
      avatar_thumb_px INTEGER,
      lan_open INTEGER NOT NULL DEFAULT 0,
      discoverable INTEGER NOT NULL DEFAULT 1,
      allow_dms INTEGER NOT NULL DEFAULT 1,
      spam_filter INTEGER NOT NULL DEFAULT 1,
      spam_sensitivity TEXT NOT NULL DEFAULT 'normal',
      video_profiles INTEGER NOT NULL DEFAULT 1,
      chat_video_mode TEXT NOT NULL DEFAULT 'original',
      plan_video_max TEXT,
      plan_mode TEXT NOT NULL DEFAULT 'active',
      link_history INTEGER NOT NULL DEFAULT 1,
      external_emojis INTEGER NOT NULL DEFAULT 0,
      is_configured INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS users (
      gryt_user_id TEXT NOT NULL UNIQUE,
      server_user_id TEXT NOT NULL UNIQUE,
      nickname TEXT NOT NULL,
      avatar_file_id TEXT,
      joined_with_invite_code TEXT,
      is_active INTEGER NOT NULL DEFAULT 1,
      is_server_muted INTEGER NOT NULL DEFAULT 0,
      is_server_deafened INTEGER NOT NULL DEFAULT 0,
      server_mute_expires_at TEXT,
      token_version INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      last_seen TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_users_gryt_id ON users(gryt_user_id);
    CREATE INDEX IF NOT EXISTS idx_users_server_id ON users(server_user_id);

    -- Who holds which role. One row per pair, so somebody can hold several.
    --
    -- The primary key used to be server_user_id alone, which made a second role
    -- unrepresentable rather than merely unimplemented. Servers replacing a
    -- Discord arrive with roles that stack -- a moderator who is also a
    -- contributor -- and collapsing those into one on the way in loses the part
    -- the operator cared about. See migrateRolesToMultiple below for how an
    -- existing database gets here.
    --
    -- Which of somebody's roles is the one shown next to their name is not
    -- decided here. It is the highest ranked, and rank lives in
    -- role_definitions, so services/permissions.ts answers it.
    CREATE TABLE IF NOT EXISTS roles (
      server_user_id TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'member',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (server_user_id, role)
    );
    -- Every holder of one role: what deleting a role definition asks, and what
    -- the member list asks once per connect.
    CREATE INDEX IF NOT EXISTS idx_roles_role ON roles(role);

    -- What a role is, as opposed to who holds one. roles.role points at role_id
    -- here, deliberately without a foreign key: a role that is deleted while
    -- somebody holds it leaves that row dangling, and the read path resolves a
    -- dangling id to the fallback role. ON DELETE SET DEFAULT would have to
    -- name a default in the schema, and there is no single right answer -- the
    -- fallback is a policy decision that belongs in code.
    --
    -- Permissions are a JSON array of strings rather than a bitfield or a join
    -- table. A bitfield saves nothing at this size and turns "which permissions
    -- does this role have" into an archaeology exercise the first time a bit is
    -- reused; a join table is three more queries for a row that is always read
    -- whole.
    -- Where migrations that are not "does this column exist" record what they
    -- have done. The permission backfill needs it: what it has to do depends on
    -- which release last touched the role rows, and no column shape says that.
    --
    -- Not a column on server_config, which is where a single-row setting would
    -- normally go, because that row is created lazily on first join — so a
    -- database that has never been joined has nowhere to write the stamp.
    CREATE TABLE IF NOT EXISTS schema_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    -- Bots, and what an operator agreed to let each one do.
    --
    -- Deliberately not the roles table. A bot's permissions are frozen at the
    -- moment somebody approved them and belong to the bot, not to a tier it
    -- shares with others: editing a role must never be a way to widen what a
    -- bot can do, and a bot must never be able to widen it by asking again.
    --
    -- bot_id is null until an identity claims the row, which is how a
    -- pre-approved registration works: the operator writes down what a bot may
    -- do before there is a bot, hands out claim_token, and the first identity to
    -- present it becomes that registration. A knock arrives the other way round,
    -- with the id known and no token.
    CREATE TABLE IF NOT EXISTS bots (
      registration_id TEXT PRIMARY KEY,
      bot_id TEXT UNIQUE,
      claim_token TEXT UNIQUE,
      nickname TEXT NOT NULL,
      description TEXT,
      requested_permissions TEXT NOT NULL DEFAULT '[]',
      granted_permissions TEXT NOT NULL DEFAULT '[]',
      rank INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'pending',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      decided_at TEXT,
      decided_by_server_user_id TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_bots_status ON bots(status);

    CREATE TABLE IF NOT EXISTS role_definitions (
      role_id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      color TEXT,
      rank INTEGER NOT NULL DEFAULT 0,
      permissions TEXT NOT NULL DEFAULT '[]',
      is_system INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS bans (
      gryt_user_id TEXT PRIMARY KEY,
      banned_by_server_user_id TEXT NOT NULL,
      reason TEXT,
      created_at TEXT NOT NULL,
      expires_at TEXT
    );

    -- Who somebody does not want to hear from.
    --
    -- A personal act, not a moderator one: no permission is needed, it works
    -- against somebody who outranks you, and nobody but the blocker ever sees
    -- a row. The bans table is the moderator's and this is deliberately
    -- separate from it.
    --
    -- Keyed on gryt_user_id on both sides, the same as bans. A block keyed on
    -- server_user_id would last only until the blocked person rejoined with a
    -- fresh local identity, which is one tap. Every row in users has both
    -- columns and both are NOT NULL UNIQUE, local identities included, so this
    -- costs nothing to look up.
    --
    -- No reason column. The list is read by one person about people they can
    -- already see, and a reason field is somewhere for the blocker to write
    -- something the blocked person must never read.
    CREATE TABLE IF NOT EXISTS blocks (
      blocker_gryt_user_id TEXT NOT NULL,
      blocked_gryt_user_id TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (blocker_gryt_user_id, blocked_gryt_user_id)
    );
    -- Delivery asks who has blocked this sender on every message, which is the
    -- opposite direction from the one the primary key serves.
    CREATE INDEX IF NOT EXISTS idx_blocks_blocked ON blocks(blocked_gryt_user_id);

    -- Who may message or ring somebody here (GRYT-1470). No row means the
    -- defaults in contactPrefs.ts, so changing one is a code change. Keyed on
    -- gryt_user_id like blocks, so it outlasts leaving and rejoining.
    CREATE TABLE IF NOT EXISTS contact_prefs (
      gryt_user_id TEXT PRIMARY KEY,
      messages TEXT NOT NULL,
      calls TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    -- Phones to wake through the push relay (GRYT-1656). The capability is all the
    -- relay needs; the server never sees the Apple or Google token behind it.
    CREATE TABLE IF NOT EXISTS push_devices (
      server_user_id TEXT NOT NULL,
      install_id TEXT NOT NULL,
      capability TEXT NOT NULL,
      muted TEXT NOT NULL DEFAULT '[]',
      loud TEXT NOT NULL DEFAULT '[]',
      everyone INTEGER NOT NULL DEFAULT 0,
      preview_key TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (server_user_id, install_id)
    );

    -- Friends on this server (GRYT-1471), one row per pair with the smaller id
    -- first. Each person's whole list is on their own devices.
    CREATE TABLE IF NOT EXISTS friendships (
      a_gryt_user_id TEXT NOT NULL,
      b_gryt_user_id TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (a_gryt_user_id, b_gryt_user_id)
    );
    CREATE INDEX IF NOT EXISTS idx_friendships_b ON friendships(b_gryt_user_id);

    -- Requests still waiting. ignored = declined, which the sender isn't told.
    CREATE TABLE IF NOT EXISTS friend_requests (
      from_gryt_user_id TEXT NOT NULL,
      to_gryt_user_id TEXT NOT NULL,
      ignored INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      PRIMARY KEY (from_gryt_user_id, to_gryt_user_id)
    );
    CREATE INDEX IF NOT EXISTS idx_friend_requests_to ON friend_requests(to_gryt_user_id);

    CREATE TABLE IF NOT EXISTS join_requests (
      gryt_user_id TEXT PRIMARY KEY,
      nickname TEXT NOT NULL,
      note TEXT,
      status TEXT NOT NULL DEFAULT 'pending',
      created_at TEXT NOT NULL,
      decided_at TEXT,
      decided_by_server_user_id TEXT
    );

    CREATE TABLE IF NOT EXISTS channels (
      channel_id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      type TEXT NOT NULL DEFAULT 'text',
      position INTEGER NOT NULL DEFAULT 0,
      description TEXT,
      require_push_to_talk INTEGER NOT NULL DEFAULT 0,
      disable_rnnoise INTEGER NOT NULL DEFAULT 0,
      max_bitrate INTEGER,
      esports_mode INTEGER NOT NULL DEFAULT 0,
      text_in_voice INTEGER NOT NULL DEFAULT 0,
      -- How a text channel is presented (chat stream vs forum of topics) and
      -- whether only bots/webhooks/system may post. GRYT-981 / GRYT-982.
      layout TEXT NOT NULL DEFAULT 'chat',
      automated INTEGER NOT NULL DEFAULT 0,
      forum_tags TEXT,
      -- 'all' | 'mentions' | 'none', or NULL to follow the kind. GRYT-1302.
      default_notification TEXT,
      -- Both of these are migrated into channel_permission_scopes on upgrade
      -- and nothing reads them afterwards. They stay so that a server rolled
      -- back to an older build still enforces the gate it had, which a dropped
      -- column would lose silently. migrateRankGatesToScopes in
      -- migrations/rankGates.ts is the one-way door, and schema_meta records
      -- that it has run.
      post_min_rank INTEGER,
      view_min_rank INTEGER,
      -- Which permission scope decides what each role may do here.
      --
      -- NULL means the channel has no scope of its own. It takes its folder's
      -- while follows_folder is 1, and otherwise every role gets exactly what its
      -- server-wide definition gives it. resolveChannelScopes decides which.
      permission_scope_id TEXT,
      -- 0 once somebody picks the channel's permissions for it. Only Everyone
      -- needs it, since a scope of its own wins whatever this says.
      follows_folder INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    -- A named set of per-role rules, shared by every channel that points at it.
    --
    -- Templates are the reason this is its own table rather than columns on
    -- channels. Discord puts the overwrites on the channel, which works until
    -- you have forty channels that were meant to match: there is then no way to
    -- change them together, and they drift apart one edit at a time. A scope
    -- that several channels share can be edited once.
    --
    -- "Custom" is not a special case. Choosing it makes a private scope owned by
    -- that one channel: is_template 0, no name. So there is exactly one
    -- lookup path and no branch anywhere that resolves a permission.
    CREATE TABLE IF NOT EXISTS channel_permission_scopes (
      scope_id TEXT PRIMARY KEY,
      -- NULL for a channel's private scope. Templates are the named ones, and
      -- they are the only ones the settings UI lists.
      name TEXT,
      is_template INTEGER NOT NULL DEFAULT 0,
      -- A template the server ships and will not let you delete.
      is_system INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    -- One row per thing a scope actually changes.
    --
    -- Absence is "inherit", which is why there is no row for it. A scope that
    -- hides a channel from three roles is three rows, not thirteen permissions
    -- times five roles — and a permission added to the catalogue later needs no
    -- backfill, because every scope already inherits it.
    --
    -- effect is 'allow' or 'deny'. Allow is not redundant with inheriting: it
    -- grants a permission the role does not hold server-wide, which is how one
    -- channel lets a role post when it may not post anywhere else.
    CREATE TABLE IF NOT EXISTS channel_permission_rules (
      scope_id TEXT NOT NULL,
      role_id TEXT NOT NULL,
      permission TEXT NOT NULL,
      effect TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (scope_id, role_id, permission)
    );

    CREATE TABLE IF NOT EXISTS sidebar_items (
      item_id TEXT PRIMARY KEY,
      kind TEXT NOT NULL DEFAULT 'channel',
      position INTEGER NOT NULL DEFAULT 0,
      channel_id TEXT,
      spacer_height INTEGER,
      label TEXT,
      parent_item_id TEXT,
      -- A folder's scope, which its channels take unless they have their own.
      permission_scope_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS messages (
      conversation_id TEXT NOT NULL,
      message_id TEXT NOT NULL,
      sender_server_id TEXT NOT NULL,
      text TEXT,
      attachments TEXT,
      reactions TEXT,
      reply_to_message_id TEXT,
      thread_id TEXT,
      edited_at TEXT,
      created_at TEXT NOT NULL,
      PRIMARY KEY (conversation_id, message_id)
    );
    CREATE INDEX IF NOT EXISTS idx_messages_conv_time ON messages(conversation_id, created_at);
    -- How many messages one person has sent, which is half of what an
    -- automatic promotion is measured on. Without it that count is a full scan
    -- of the table on every message anybody sends.
    CREATE INDEX IF NOT EXISTS idx_messages_sender ON messages(sender_server_id);
    -- A thread hangs off one root message in a conversation. The root stays in
    -- the timeline; the replies carry messages.thread_id and are kept out of it.
    -- root_message_id is unique: a message roots at most one thread. GRYT-981.
    CREATE TABLE IF NOT EXISTS threads (
      thread_id TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL,
      root_message_id TEXT NOT NULL,
      title TEXT,
      created_by TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'open',
      reply_count INTEGER NOT NULL DEFAULT 0,
      locked INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      last_message_at TEXT NOT NULL,
      tags TEXT
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_threads_root ON threads(root_message_id);
    CREATE INDEX IF NOT EXISTS idx_threads_conv ON threads(conversation_id, last_message_at);

    CREATE TABLE IF NOT EXISTS conversations (
      conversation_id TEXT PRIMARY KEY,
      kind TEXT NOT NULL DEFAULT 'dm',
      name TEXT,
      icon_file_id TEXT,
      theme TEXT,
      theme_changed_by TEXT,
      theme_changed_at TEXT,
      created_by_server_user_id TEXT,
      created_at TEXT NOT NULL,
      last_message_at TEXT
    );

    CREATE TABLE IF NOT EXISTS conversation_members (
      conversation_id TEXT NOT NULL,
      server_user_id TEXT NOT NULL,
      hidden_at TEXT,
      created_at TEXT NOT NULL,
      PRIMARY KEY (conversation_id, server_user_id)
    );
    CREATE INDEX IF NOT EXISTS idx_conversation_members_user ON conversation_members(server_user_id);

    CREATE TABLE IF NOT EXISTS files (
      file_id TEXT PRIMARY KEY,
      s3_key TEXT NOT NULL,
      mime TEXT,
      size INTEGER,
      width INTEGER,
      height INTEGER,
      thumbnail_key TEXT,
      thumbnail_px INTEGER,
      original_name TEXT,
      dominant_color TEXT,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS invites (
      code TEXT PRIMARY KEY,
      created_by_server_user_id TEXT,
      expires_at TEXT,
      max_uses INTEGER NOT NULL DEFAULT 1,
      uses_remaining INTEGER NOT NULL DEFAULT 1,
      uses_consumed INTEGER NOT NULL DEFAULT 0,
      revoked INTEGER NOT NULL DEFAULT 0,
      note TEXT,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS audit_log (
      event_id TEXT PRIMARY KEY,
      actor_server_user_id TEXT,
      action TEXT NOT NULL,
      target TEXT,
      meta_json TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_audit_time ON audit_log(created_at);

    CREATE TABLE IF NOT EXISTS refresh_tokens (
      token_id TEXT PRIMARY KEY,
      gryt_user_id TEXT NOT NULL,
      server_user_id TEXT NOT NULL,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      revoked INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_refresh_tokens_gryt ON refresh_tokens(gryt_user_id);

    CREATE TABLE IF NOT EXISTS emojis (
      name TEXT PRIMARY KEY,
      file_id TEXT NOT NULL,
      s3_key TEXT NOT NULL,
      uploaded_by_server_user_id TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS emoji_jobs (
      job_id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'queued',
      raw_s3_key TEXT NOT NULL,
      raw_content_type TEXT NOT NULL,
      raw_bytes INTEGER NOT NULL DEFAULT 0,
      out_s3_key TEXT,
      out_content_type TEXT,
      file_id TEXT,
      error_message TEXT,
      uploaded_by_server_user_id TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_emoji_jobs_status ON emoji_jobs(status, created_at);
    CREATE INDEX IF NOT EXISTS idx_emoji_jobs_created ON emoji_jobs(created_at);
    CREATE INDEX IF NOT EXISTS idx_emoji_jobs_name ON emoji_jobs(name, updated_at);

    CREATE TABLE IF NOT EXISTS reports (
      report_id TEXT PRIMARY KEY,
      message_id TEXT NOT NULL,
      conversation_id TEXT NOT NULL,
      reporter_server_user_id TEXT NOT NULL,
      message_text TEXT,
      message_attachments TEXT,
      message_sender_server_id TEXT NOT NULL,
      message_sender_nickname TEXT,
      status TEXT NOT NULL DEFAULT 'pending',
      resolved_by_server_user_id TEXT,
      resolved_at TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_reports_status ON reports(status, created_at);

    -- Who a message named, resolved to ids when it was sent.
    --
    -- Stored rather than derived, for two reasons. Working it out on read means
    -- re-parsing every message in every channel to answer "have I been
    -- mentioned", which is the question asked most often and by every client on
    -- connect. And it means parsing against *today's* nicknames: somebody who
    -- renames themselves would collect mentions they never received, and lose
    -- the ones they did.
    --
    -- The row is the fact that it happened. seen_at is the only part that
    -- changes, and it is per mention rather than per channel because a channel
    -- being read does not mean the question aimed at you in it was answered.
    CREATE TABLE IF NOT EXISTS mentions (
      conversation_id TEXT NOT NULL,
      message_id TEXT NOT NULL,
      server_user_id TEXT NOT NULL,
      created_at TEXT NOT NULL,
      seen_at TEXT,
      PRIMARY KEY (message_id, server_user_id),
      -- The one foreign key in the schema, and it earns its place: a mention of
      -- a deleted message is a badge that scrolls to a gap. Messages are
      -- deleted from four places -- the delete handler, the empty-attachment
      -- prune, a ban with content purge, and deleting a conversation -- and
      -- the fifth one written later would be the one that forgot. Composite
      -- because that is the messages primary key.
      FOREIGN KEY (conversation_id, message_id)
        REFERENCES messages(conversation_id, message_id) ON DELETE CASCADE
    );
    -- The only question this table is asked: what has this person not seen.
    -- Partial, because the rows already seen are the ones nobody comes back for
    -- and they are most of the table within a day.
    CREATE INDEX IF NOT EXISTS idx_mentions_unseen
      ON mentions(server_user_id, created_at) WHERE seen_at IS NULL;

    -- Position is the message's own (created_at, id) pair, never when anybody looked. No foreign
    -- key: deleting the message somebody stopped at must not forget where they were.
    CREATE TABLE IF NOT EXISTS read_markers (
      server_user_id TEXT NOT NULL,
      conversation_id TEXT NOT NULL,
      read_through_at TEXT NOT NULL,
      read_through_message_id TEXT NOT NULL,
      PRIMARY KEY (server_user_id, conversation_id)
    );

    -- A report about a person rather than about one message.
    --
    -- Its own table rather than a nullable message_id on reports, because the
    -- two are aggregated differently: the message queue groups by message and
    -- counts reporters, this one groups by the person reported. Sharing a
    -- table would have meant every query in either path filtering on a kind
    -- column it did not otherwise care about.
    --
    -- reason is required. A message report needs none, because the message is
    -- the evidence. A report about a person with nothing attached says only
    -- that somebody is unhappy, and a moderator cannot act on that.
    --
    -- Both nicknames are snapshots, for the same reason the message queue
    -- snapshots the sender's: the row has to stay readable after they leave.
    -- The reporter's is snapshotted too, which the message queue does not do —
    -- somebody reported for harassment is often banned, and the person who
    -- reported them often leaves. Resolving the name at read time then puts a
    -- raw user id where the card says who this came from.
    CREATE TABLE IF NOT EXISTS user_reports (
      report_id TEXT PRIMARY KEY,
      reported_server_user_id TEXT NOT NULL,
      reported_nickname TEXT,
      reporter_server_user_id TEXT NOT NULL,
      reporter_nickname TEXT,
      reason TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      resolved_by_server_user_id TEXT,
      resolved_at TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_user_reports_status ON user_reports(status, created_at);

    CREATE TABLE IF NOT EXISTS webhooks (
      webhook_id TEXT PRIMARY KEY,
      token TEXT NOT NULL,
      channel_id TEXT NOT NULL,
      display_name TEXT NOT NULL DEFAULT 'Webhook',
      avatar_file_id TEXT,
      created_by_server_user_id TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_webhooks_channel ON webhooks(channel_id);

    CREATE TABLE IF NOT EXISTS image_jobs (
      job_id TEXT PRIMARY KEY,
      file_id TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'queued',
      raw_s3_key TEXT NOT NULL,
      raw_content_type TEXT NOT NULL,
      raw_bytes INTEGER NOT NULL DEFAULT 0,
      error_message TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_image_jobs_status ON image_jobs(status, created_at);

    -- MLS delivery service (GRYT-1500). Blobs are MLS wire bytes the server can't
    -- open. Keyed on server_user_id like conversations, since the groups are theirs.
    CREATE TABLE IF NOT EXISTS mls_devices (
      server_user_id TEXT NOT NULL,
      device_id TEXT NOT NULL,
      created_at TEXT NOT NULL,
      last_seen_at TEXT NOT NULL,
      PRIMARY KEY (server_user_id, device_id)
    );

    -- Devices their owner removed (GRYT-1555). Kept for good: a phone in a drawer can
    -- come back after any window we'd pick, and a row is a few dozen bytes.
    CREATE TABLE IF NOT EXISTS mls_removed_devices (
      server_user_id TEXT NOT NULL,
      device_id TEXT NOT NULL,
      removed_at TEXT NOT NULL,
      PRIMARY KEY (server_user_id, device_id)
    );

    -- data goes to NULL when a package is handed out. The row stays until the
    -- retention sweep, so a Welcome naming the ref can still find its device.
    CREATE TABLE IF NOT EXISTS mls_key_packages (
      key_package_ref TEXT PRIMARY KEY,
      server_user_id TEXT NOT NULL,
      device_id TEXT NOT NULL,
      data BLOB,
      last_resort INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      claimed_at TEXT,
      not_before INTEGER NOT NULL DEFAULT 0,
      not_after INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_mls_key_packages_device
      ON mls_key_packages(server_user_id, device_id, last_resort, claimed_at);

    -- One group per conversation. head_seq is kept here rather than read off the
    -- log, because the log gets swept and a cursor must never be handed out twice.
    CREATE TABLE IF NOT EXISTS mls_groups (
      group_id TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL UNIQUE,
      epoch INTEGER NOT NULL,
      head_seq INTEGER NOT NULL,
      created_by_server_user_id TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS mls_log (
      group_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      kind TEXT NOT NULL,
      epoch INTEGER NOT NULL,
      sender_server_user_id TEXT NOT NULL,
      sender_device_id TEXT NOT NULL,
      data BLOB NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (group_id, seq)
    );
    CREATE INDEX IF NOT EXISTS idx_mls_log_created ON mls_log(created_at);

    -- Uploads an MLS message carries (GRYT-1523). The keys are inside the message; this
    -- only keeps the media sweep off them, and they go with the log entry.
    CREATE TABLE IF NOT EXISTS mls_attachments (
      file_id TEXT NOT NULL,
      group_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      PRIMARY KEY (file_id, group_id, seq),
      FOREIGN KEY (group_id, seq) REFERENCES mls_log(group_id, seq) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_mls_attachments_entry ON mls_attachments(group_id, seq);

    CREATE TABLE IF NOT EXISTS mls_welcomes (
      welcome_id TEXT PRIMARY KEY,
      server_user_id TEXT NOT NULL,
      device_id TEXT NOT NULL,
      group_id TEXT NOT NULL,
      data BLOB NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_mls_welcomes_device ON mls_welcomes(server_user_id, device_id);
    CREATE INDEX IF NOT EXISTS idx_mls_welcomes_created ON mls_welcomes(created_at);
  `);
}

/**
 * Full-text index over channel messages (GRYT-1738), kept in step by triggers. It follows the
 * messages table by rowid, so a manual VACUUM (which can renumber rowids) needs a 'rebuild'.
 */
function ensureSearchIndex(d: DatabaseSync): void {
  const exists = d.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'messages_fts'`).get();
  if (!exists) {
    // unicode61 with diacritics removed, so "skal" finds "skål" and "cafe" finds "café".
    d.exec(`CREATE VIRTUAL TABLE messages_fts USING fts5(
      text, content = 'messages', content_rowid = 'rowid',
      tokenize = 'unicode61 remove_diacritics 2'
    )`);
  }
  d.exec(`
    CREATE TRIGGER IF NOT EXISTS messages_fts_insert AFTER INSERT ON messages BEGIN
      INSERT INTO messages_fts(rowid, text) VALUES (new.rowid, new.text);
    END;
    CREATE TRIGGER IF NOT EXISTS messages_fts_delete AFTER DELETE ON messages BEGIN
      INSERT INTO messages_fts(messages_fts, rowid, text) VALUES ('delete', old.rowid, old.text);
    END;
    CREATE TRIGGER IF NOT EXISTS messages_fts_update AFTER UPDATE OF text ON messages BEGIN
      INSERT INTO messages_fts(messages_fts, rowid, text) VALUES ('delete', old.rowid, old.text);
      INSERT INTO messages_fts(rowid, text) VALUES (new.rowid, new.text);
    END;
  `);
  // Messages from before the index existed. Once, on the upgrade that creates it.
  if (!exists) d.exec(`INSERT INTO messages_fts(messages_fts) VALUES ('rebuild')`);
}

function hasColumn(d: DatabaseSync, table: string, column: string): boolean {
  const cols = d.prepare(`PRAGMA table_info(${table})`).all() as unknown as {
    name: string;
  }[];
  return cols.some((c) => c.name === column);
}

function runMigrations(d: DatabaseSync): void {
  ensureSearchIndex(d);
  // A known bot asking for more, and what was turned down (GRYT-2006).
  if (!hasColumn(d, "bots", "more_permissions")) {
    d.exec("ALTER TABLE bots ADD COLUMN more_permissions TEXT NOT NULL DEFAULT '[]'");
  }
  if (!hasColumn(d, "bots", "declined_permissions")) {
    d.exec("ALTER TABLE bots ADD COLUMN declined_permissions TEXT NOT NULL DEFAULT '[]'");
  }
  // Conversations muted on that phone (GRYT-1689). Only dev servers ever had the table without it.
  if (!hasColumn(d, "push_devices", "muted")) {
    d.exec("ALTER TABLE push_devices ADD COLUMN muted TEXT NOT NULL DEFAULT '[]'");
  }
  // Conversations at "All messages", and whether @everyone gets through (GRYT-1696). Old phones send neither.
  if (!hasColumn(d, "push_devices", "loud")) {
    d.exec("ALTER TABLE push_devices ADD COLUMN loud TEXT NOT NULL DEFAULT '[]'");
  }
  if (!hasColumn(d, "push_devices", "everyone")) {
    d.exec("ALTER TABLE push_devices ADD COLUMN everyone INTEGER NOT NULL DEFAULT 0");
  }
  // The key a phone's previews are sealed to (GRYT-1688). Null for an app that sends none: it gets the fixed text.
  if (!hasColumn(d, "push_devices", "preview_key")) {
    d.exec("ALTER TABLE push_devices ADD COLUMN preview_key TEXT");
  }
  // The phone's MLS device and the key a DM sender seals its line to, signed by that device (GRYT-2275).
  if (!hasColumn(d, "push_devices", "mls_device_id")) {
    d.exec("ALTER TABLE push_devices ADD COLUMN mls_device_id TEXT");
    d.exec("ALTER TABLE push_devices ADD COLUMN dm_preview_key TEXT");
    d.exec("ALTER TABLE push_devices ADD COLUMN dm_preview_sig TEXT");
  }

  const cols = d.prepare("PRAGMA table_info(users)").all() as { name: string }[];
  const colNames = new Set(cols.map((c) => c.name));

  if (!colNames.has("created_at")) {
    d.exec("ALTER TABLE users ADD COLUMN created_at TEXT DEFAULT ''");
    d.exec("UPDATE users SET created_at = last_seen WHERE created_at = '' OR created_at IS NULL");
  } else {
    const needsBackfill = d.prepare(
      "SELECT COUNT(*) AS cnt FROM users WHERE created_at = '' OR created_at IS NULL",
    ).get() as { cnt: number };
    if (needsBackfill.cnt > 0) {
      d.exec("UPDATE users SET created_at = last_seen WHERE created_at = '' OR created_at IS NULL");
    }
  }

  // Additive with a constant default, so existing tokens still match. No index:
  // one would have to be built after this column, and createSchema runs first.
  if (!hasColumn(d, "users", "token_version")) {
    d.exec("ALTER TABLE users ADD COLUMN token_version INTEGER NOT NULL DEFAULT 0");
  }

  if (!hasColumn(d, "channels", "post_min_rank")) {
    d.exec("ALTER TABLE channels ADD COLUMN post_min_rank INTEGER");
  }

  // NULL on every existing row, or a migration guessing a threshold hides
  // channels people were already using.
  if (!hasColumn(d, "channels", "view_min_rank")) {
    d.exec("ALTER TABLE channels ADD COLUMN view_min_rank INTEGER");
  }

  if (!hasColumn(d, "channels", "permission_scope_id")) {
    d.exec("ALTER TABLE channels ADD COLUMN permission_scope_id TEXT");
  }

  // 0 on every existing row: each of those was copied from the server's own message.
  if (!hasColumn(d, "reports", "unverified")) {
    d.exec("ALTER TABLE reports ADD COLUMN unverified INTEGER NOT NULL DEFAULT 0");
  }

  // NULL is the top level, so an upgrade leaves the sidebar exactly as it was.
  if (!hasColumn(d, "sidebar_items", "parent_item_id")) {
    d.exec("ALTER TABLE sidebar_items ADD COLUMN parent_item_id TEXT");
  }

  // No backfill: every folder starts with no scope, so a channel following one
  // reads through to the server-wide answer it had before.
  if (!hasColumn(d, "sidebar_items", "permission_scope_id")) {
    d.exec("ALTER TABLE sidebar_items ADD COLUMN permission_scope_id TEXT");
  }
  if (!hasColumn(d, "channels", "follows_folder")) {
    d.exec("ALTER TABLE channels ADD COLUMN follows_folder INTEGER NOT NULL DEFAULT 1");
  }

  // Older databases predate both tables. CREATE TABLE IF NOT EXISTS above only
  // runs against a fresh file, so upgrading needs them here as well.
  d.exec(`
    CREATE TABLE IF NOT EXISTS channel_permission_scopes (
      scope_id TEXT PRIMARY KEY,
      name TEXT,
      is_template INTEGER NOT NULL DEFAULT 0,
      is_system INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS channel_permission_rules (
      scope_id TEXT NOT NULL,
      role_id TEXT NOT NULL,
      permission TEXT NOT NULL,
      effect TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (scope_id, role_id, permission)
    );
    CREATE INDEX IF NOT EXISTS idx_channel_permission_rules_scope
      ON channel_permission_rules (scope_id);
  `);

  // Off until somebody ticks it: rank alone makes every role below the creator
  // silently grantable the moment it exists.
  if (!hasColumn(d, "role_definitions", "grantable_by_invite")) {
    d.exec("ALTER TABLE role_definitions ADD COLUMN grantable_by_invite INTEGER NOT NULL DEFAULT 0");
  }

  // GRYT-1455. Off, so a role nobody opened up needs Mention everyone to ping.
  if (!hasColumn(d, "role_definitions", "mentionable")) {
    d.exec("ALTER TABLE role_definitions ADD COLUMN mentionable INTEGER NOT NULL DEFAULT 0");
  }

  // What named them: user, role, here or everyone. Existing rows were all users.
  if (!hasColumn(d, "mentions", "kind")) {
    d.exec("ALTER TABLE mentions ADD COLUMN kind TEXT NOT NULL DEFAULT 'user'");
  }

  // The snapshot is the whole defence against the role being edited upward:
  // without it the link hands out whatever it grew into.
  if (!hasColumn(d, "invites", "granted_role_id")) {
    d.exec("ALTER TABLE invites ADD COLUMN granted_role_id TEXT");
  }
  if (!hasColumn(d, "invites", "granted_role_rank")) {
    d.exec("ALTER TABLE invites ADD COLUMN granted_role_rank INTEGER");
  }

  if (!hasColumn(d, "server_config", "lan_open")) {
    d.exec("ALTER TABLE server_config ADD COLUMN lan_open INTEGER NOT NULL DEFAULT 0");
  }

  if (!hasColumn(d, "server_config", "discoverable")) {
    d.exec("ALTER TABLE server_config ADD COLUMN discoverable INTEGER NOT NULL DEFAULT 1");
  }

  // Not derived from JWT_SECRET, so rotating that does not take voice down, and
  // deliberately not on ServerConfigRecord, which names its fields one by one.
  if (!hasColumn(d, "server_config", "sfu_secret")) {
    d.exec("ALTER TABLE server_config ADD COLUMN sfu_secret TEXT");
  }

  // Text rather than a boolean, because the third answer is holding somebody for
  // a moderator and two flags can disagree. Then a rename count, not the names.
  if (!hasColumn(d, "users", "nickname_change_count")) {
    d.exec("ALTER TABLE users ADD COLUMN nickname_change_count INTEGER NOT NULL DEFAULT 0");
  }

  if (!hasColumn(d, "users", "nickname_changed_at")) {
    d.exec("ALTER TABLE users ADD COLUMN nickname_changed_at TEXT");
  }

  // A KeyPackage's lifetime, in seconds (GRYT-1510). Rows from before it read as
  // expired, so they're never handed out and the next sweep retires them.
  if (!hasColumn(d, "mls_key_packages", "not_after")) {
    d.exec("ALTER TABLE mls_key_packages ADD COLUMN not_before INTEGER NOT NULL DEFAULT 0");
    d.exec("ALTER TABLE mls_key_packages ADD COLUMN not_after INTEGER NOT NULL DEFAULT 0");
  }

  // The latest GroupInfo a member uploaded, so a device of theirs can join by itself (GRYT-1859).
  if (!hasColumn(d, "mls_groups", "group_info")) {
    d.exec("ALTER TABLE mls_groups ADD COLUMN group_info BLOB");
    d.exec("ALTER TABLE mls_groups ADD COLUMN group_info_epoch INTEGER");
  }

  if (!hasColumn(d, "server_config", "join_policy")) {
    d.exec("ALTER TABLE server_config ADD COLUMN join_policy TEXT NOT NULL DEFAULT 'invite'");
  }

  // Written by the image worker, which already decodes every upload. Null where
  // it could not read one, and consumers fall back rather than backfilling.
  if (!hasColumn(d, "files", "dominant_color")) {
    d.exec("ALTER TABLE files ADD COLUMN dominant_color TEXT");
  }

  // So a consumer can tell whether a thumbnail is still the size we would write.
  // Null is "unknown, rebuild it" to the image worker.
  if (!hasColumn(d, "files", "thumbnail_px")) {
    d.exec("ALTER TABLE files ADD COLUMN thumbnail_px INTEGER");
  }

  // Published for the image worker, which shares no package with this one, and
  // written every start so it tracks the constant rather than the row's age.
  if (!hasColumn(d, "server_config", "avatar_thumb_px")) {
    d.exec("ALTER TABLE server_config ADD COLUMN avatar_thumb_px INTEGER");
  }

  // NULL is permanent, as in invites.expires_at. Nullable because there is no
  // sensible constant default, and every ban predating this column is permanent.
  if (!hasColumn(d, "bans", "expires_at")) {
    d.exec("ALTER TABLE bans ADD COLUMN expires_at TEXT");
  }

  // Mute and deafen belong to the user, not the connection, which reset them on
  // reconnect. A constant default is legal on ADD COLUMN, so no backfill.
  if (!hasColumn(d, "users", "is_server_muted")) {
    d.exec("ALTER TABLE users ADD COLUMN is_server_muted INTEGER NOT NULL DEFAULT 0");
  }
  if (!hasColumn(d, "users", "is_server_deafened")) {
    d.exec("ALTER TABLE users ADD COLUMN is_server_deafened INTEGER NOT NULL DEFAULT 0");
  }

  // Same shape as a temporary ban: NULL means until somebody removes it, and it
  // is evaluated on read rather than swept.
  if (!hasColumn(d, "users", "server_mute_expires_at")) {
    d.exec("ALTER TABLE users ADD COLUMN server_mute_expires_at TEXT");
  }
  // Both start at 'member', the role everybody used to get, so these appearing
  // changes nothing until somebody edits them.
  if (!hasColumn(d, "server_config", "default_role_account")) {
    d.exec("ALTER TABLE server_config ADD COLUMN default_role_account TEXT NOT NULL DEFAULT 'member'");
  }
  if (!hasColumn(d, "server_config", "default_role_local")) {
    d.exec("ALTER TABLE server_config ADD COLUMN default_role_local TEXT NOT NULL DEFAULT 'member'");
  }

  // NULL means that half is not asked, and both NULL is never granted
  // automatically — which is every role that existed before this.
  if (!hasColumn(d, "role_definitions", "auto_grant_after_days")) {
    d.exec("ALTER TABLE role_definitions ADD COLUMN auto_grant_after_days INTEGER");
  }
  if (!hasColumn(d, "role_definitions", "auto_grant_after_messages")) {
    d.exec("ALTER TABLE role_definitions ADD COLUMN auto_grant_after_messages INTEGER");
  }

  // `request` writes one pending row per bot identity and admits nothing, so the
  // default widens only a rate-limited row in a table that grants nothing.
  if (!hasColumn(d, "server_config", "bot_join_policy")) {
    d.exec("ALTER TABLE server_config ADD COLUMN bot_join_policy TEXT NOT NULL DEFAULT 'request'");
  }

  // Null is no designed look, which is not the string for a look with every slot
  // empty — that one draws differently. Never parsed here.
  if (!hasColumn(d, "users", "avatar_worn")) {
    d.exec("ALTER TABLE users ADD COLUMN avatar_worn TEXT");
  }

  // The member card. Null is the default, and the style is JSON checked by utils/memberCard.
  for (const column of ["card_style", "bio", "pronouns", "status_line"]) {
    if (!hasColumn(d, "users", column)) d.exec(`ALTER TABLE users ADD COLUMN ${column} TEXT`);
  }

  // Off stops conversations being opened or posted in and keeps the rows. The
  // name is groups only: a copy of a person's name would go stale.
  if (!hasColumn(d, "conversations", "name")) {
    d.exec("ALTER TABLE conversations ADD COLUMN name TEXT");
  }

  // Uploads only. A group without one is drawn from its name by the clients, so
  // the generated icon follows a rename rather than being stored.
  if (!hasColumn(d, "conversations", "icon_file_id")) {
    d.exec("ALTER TABLE conversations ADD COLUMN icon_file_id TEXT");
  }

  // JSON checked by utils/dmTheme. Null is the default look.
  if (!hasColumn(d, "conversations", "theme")) {
    d.exec("ALTER TABLE conversations ADD COLUMN theme TEXT");
  }
  if (!hasColumn(d, "conversations", "theme_changed_by")) {
    d.exec("ALTER TABLE conversations ADD COLUMN theme_changed_by TEXT");
    d.exec("ALTER TABLE conversations ADD COLUMN theme_changed_at TEXT");
  }

  // The member card banner, an upload like `avatar_file_id`.
  if (!hasColumn(d, "users", "banner_file_id")) {
    d.exec("ALTER TABLE users ADD COLUMN banner_file_id TEXT");
  }

  // Unused since GRYT-1379: hiding a conversation is a client-side, per-device
  // thing now. Kept so an older binary rolling back still finds the column.
  if (!hasColumn(d, "conversation_members", "hidden_at")) {
    d.exec("ALTER TABLE conversation_members ADD COLUMN hidden_at TEXT");
  }

  if (!hasColumn(d, "server_config", "allow_dms")) {
    d.exec("ALTER TABLE server_config ADD COLUMN allow_dms INTEGER NOT NULL DEFAULT 1");
  }

  // On by default for existing servers too (GRYT-1472).
  if (!hasColumn(d, "server_config", "spam_filter")) {
    d.exec("ALTER TABLE server_config ADD COLUMN spam_filter INTEGER NOT NULL DEFAULT 1");
  }
  if (!hasColumn(d, "server_config", "spam_sensitivity")) {
    d.exec("ALTER TABLE server_config ADD COLUMN spam_sensitivity TEXT NOT NULL DEFAULT 'normal'");
  }
  // On by default: it only takes effect where the worker can transcode video (GRYT-1664).
  if (!hasColumn(d, "server_config", "video_profiles")) {
    d.exec("ALTER TABLE server_config ADD COLUMN video_profiles INTEGER NOT NULL DEFAULT 1");
  }
  if (!hasColumn(d, "server_config", "chat_video_mode")) {
    d.exec("ALTER TABLE server_config ADD COLUMN chat_video_mode TEXT NOT NULL DEFAULT 'original'");
  }
  // Set by a host through management only (GRYT-2171). Null falls back to GRYT_PLAN_VIDEO_MAX.
  if (!hasColumn(d, "server_config", "plan_video_max")) {
    d.exec("ALTER TABLE server_config ADD COLUMN plan_video_max TEXT");
  }
  // Set by a host through management only (GRYT-2172).
  if (!hasColumn(d, "server_config", "plan_mode")) {
    d.exec("ALTER TABLE server_config ADD COLUMN plan_mode TEXT NOT NULL DEFAULT 'active'");
  }

  if (!hasColumn(d, "server_config", "link_history")) {
    d.exec("ALTER TABLE server_config ADD COLUMN link_history INTEGER NOT NULL DEFAULT 1");
  }
  // Off by default: another server's emoji loads from that host, which then sees who read it (GRYT-1660).
  if (!hasColumn(d, "server_config", "external_emojis")) {
    d.exec("ALTER TABLE server_config ADD COLUMN external_emojis INTEGER NOT NULL DEFAULT 0");
  }
  // From this upgrade on, or everybody's unopened channels would light up with old messages (GRYT-1977).
  if (!hasColumn(d, "server_config", "unread_from")) {
    d.exec("ALTER TABLE server_config ADD COLUMN unread_from TEXT");
    d.prepare("UPDATE server_config SET unread_from = ?").run(new Date().toISOString());
  }

  // Stored and handed back whole, and never read here. One column rather than a
  // key beside a signature, so the two cannot be mixed between members.
  if (!hasColumn(d, "users", "dm_key_binding")) {
    d.exec("ALTER TABLE users ADD COLUMN dm_key_binding TEXT");
  }

  // A key reset with no device and no words (GRYT-1886): the new binding, and when it may take over.
  if (!hasColumn(d, "users", "dm_key_reset_binding")) {
    d.exec("ALTER TABLE users ADD COLUMN dm_key_reset_binding TEXT");
    d.exec("ALTER TABLE users ADD COLUMN dm_key_reset_at INTEGER");
  }

  // When a device with the account's key was last here, and its name: a key nobody uses can hand over.
  if (!hasColumn(d, "users", "dm_key_seen_at")) {
    d.exec("ALTER TABLE users ADD COLUMN dm_key_seen_at INTEGER");
    d.exec("ALTER TABLE users ADD COLUMN dm_key_holder TEXT");
    d.prepare("UPDATE users SET dm_key_seen_at = ? WHERE dm_key_binding IS NOT NULL").run(Date.now());
  }

  // The last signed handover, so contacts who trusted the old key can trust the new one too.
  if (!hasColumn(d, "users", "dm_key_handover")) {
    d.exec("ALTER TABLE users ADD COLUMN dm_key_handover TEXT");
    d.exec("ALTER TABLE users ADD COLUMN dm_key_handover_from TEXT");
  }

  // The account key a certificate named, so any connection of this member can move a server to it.
  if (!hasColumn(d, "users", "account_key")) {
    d.exec("ALTER TABLE users ADD COLUMN account_key TEXT");
  }

  // Handover asks, so a restart doesn't lose one (GRYT-2023).
  d.exec(`CREATE TABLE IF NOT EXISTS dm_key_asks (
    server_user_id TEXT NOT NULL,
    binding TEXT NOT NULL,
    device_name TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (server_user_id, binding)
  )`);

  // The MLS person key binding (GRYT-1515). Checked against the DM key binding's
  // signer when it's published, then stored whole like that one.
  if (!hasColumn(d, "users", "person_key_binding")) {
    d.exec("ALTER TABLE users ADD COLUMN person_key_binding TEXT");
  }

  // The whole envelope, untouched. With it set `text` is null and there is
  // nothing to filter or moderate, so a channel cannot hold one.
  if (!hasColumn(d, "messages", "sealed")) {
    d.exec("ALTER TABLE messages ADD COLUMN sealed TEXT");
  }

  // Null for a normal message. The threads table itself is created by
  // createSchema, which runs IF NOT EXISTS on every boot.
  if (!hasColumn(d, "messages", "thread_id")) {
    d.exec("ALTER TABLE messages ADD COLUMN thread_id TEXT");
  }

  // Here rather than createSchema, which runs first: beside the other message
  // indexes it threw `no such column`, aborting the schema on every upgrade.
  d.exec("CREATE INDEX IF NOT EXISTS idx_messages_thread ON messages(thread_id)");

  // Existing channels default to a normal chat everyone can post in.
  if (!hasColumn(d, "channels", "layout")) {
    d.exec("ALTER TABLE channels ADD COLUMN layout TEXT NOT NULL DEFAULT 'chat'");
  }
  if (!hasColumn(d, "channels", "automated")) {
    d.exec("ALTER TABLE channels ADD COLUMN automated INTEGER NOT NULL DEFAULT 0");
  }
  // NULL on every existing channel, so automated ones go quiet by default. GRYT-1302.
  if (!hasColumn(d, "channels", "default_notification")) {
    d.exec("ALTER TABLE channels ADD COLUMN default_notification TEXT");
  }

  // A forum channel's tag palette, and the tag ids a topic carries. Both JSON,
  // additive, defaulting to none. GRYT-981 Stage 3.
  if (!hasColumn(d, "channels", "forum_tags")) {
    d.exec("ALTER TABLE channels ADD COLUMN forum_tags TEXT");
  }
  // The channel's poster (JSON, checked by utils/channelPoster) and colour. Null is none.
  for (const column of ["poster", "color"]) {
    if (!hasColumn(d, "channels", column)) d.exec(`ALTER TABLE channels ADD COLUMN ${column} TEXT`);
  }
  if (!hasColumn(d, "threads", "tags")) {
    d.exec("ALTER TABLE threads ADD COLUMN tags TEXT");
  }
  if (!hasColumn(d, "threads", "answer_message_id")) {
    d.exec("ALTER TABLE threads ADD COLUMN answer_message_id TEXT");
  }

  // Webhook cards, and the name and picture a webhook posted under. Both used to live
  // only in the live broadcast, so a reload showed the webhook's current ones. GRYT-1186.
  if (!hasColumn(d, "messages", "cards")) {
    d.exec("ALTER TABLE messages ADD COLUMN cards TEXT");
  }
  if (!hasColumn(d, "messages", "text_fallback")) {
    d.exec("ALTER TABLE messages ADD COLUMN text_fallback INTEGER NOT NULL DEFAULT 0");
  }
  if (!hasColumn(d, "messages", "sender_display_name")) {
    d.exec("ALTER TABLE messages ADD COLUMN sender_display_name TEXT");
  }
  if (!hasColumn(d, "messages", "sender_avatar_file_id")) {
    d.exec("ALTER TABLE messages ADD COLUMN sender_avatar_file_id TEXT");
  }
  // A poll and its votes, as JSON (GRYT-1732). NULL on every other message.
  if (!hasColumn(d, "messages", "poll")) {
    d.exec("ALTER TABLE messages ADD COLUMN poll TEXT");
  }
  // A placeholder the server writes for apps from before MLS, and whose MLS message
  // it stands in for (GRYT-1508). NULL on every other row.
  if (!hasColumn(d, "messages", "mls_seq")) {
    d.exec("ALTER TABLE messages ADD COLUMN mls_seq INTEGER");
    d.exec("ALTER TABLE messages ADD COLUMN mls_sender_server_id TEXT");
  }
  // Pinned messages (GRYT-1619): when and by whom. NULL on a message that isn't pinned.
  if (!hasColumn(d, "messages", "pinned_at")) {
    d.exec("ALTER TABLE messages ADD COLUMN pinned_at TEXT");
    d.exec("ALTER TABLE messages ADD COLUMN pinned_by TEXT");
  }
  d.exec("CREATE INDEX IF NOT EXISTS idx_messages_pinned ON messages(conversation_id, pinned_at) WHERE pinned_at IS NOT NULL");
  // One stored file per picture a webhook sends, however often it sends it.
  d.exec(`CREATE TABLE IF NOT EXISTS webhook_media (
    webhook_id TEXT NOT NULL,
    sha256 TEXT NOT NULL,
    file_id TEXT NOT NULL,
    PRIMARY KEY (webhook_id, sha256)
  )`);
  // One row per Discord import run (GRYT-1613). The rows it writes carry ids
  // derived from Discord's, so this only tracks progress, never what exists.
  d.exec(`CREATE TABLE IF NOT EXISTS discord_imports (
    import_id TEXT PRIMARY KEY,
    folder TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'queued',
    started_by_server_user_id TEXT NOT NULL,
    progress TEXT,
    warnings TEXT,
    error_message TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    finished_at TEXT
  )`);
  d.exec("CREATE INDEX IF NOT EXISTS idx_discord_imports_status ON discord_imports(status, created_at)");
  // One row at most: a Gryt server links to one Discord server, through its owner's own app.
  d.exec(`CREATE TABLE IF NOT EXISTS discord_bridge (
    id TEXT PRIMARY KEY CHECK (id = 'bridge'),
    application_id TEXT NOT NULL,
    bot_token TEXT NOT NULL,
    guild_id TEXT,
    guild_name TEXT,
    status TEXT NOT NULL DEFAULT 'connecting',
    direction TEXT,
    copy_status TEXT NOT NULL DEFAULT 'idle',
    copy_progress TEXT,
    copy_started_by TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`);
  // The copy columns came after the table shipped.
  for (const [col, def] of [["direction", "TEXT"], ["copy_status", "TEXT NOT NULL DEFAULT 'idle'"], ["copy_progress", "TEXT"], ["copy_started_by", "TEXT"]]) {
    if (!hasColumn(d, "discord_bridge", col)) d.exec(`ALTER TABLE discord_bridge ADD COLUMN ${col} ${def}`);
  }
  // Which Discord message is which Gryt message, for replies, edits, deletes and reactions across.
  d.exec(`CREATE TABLE IF NOT EXISTS discord_bridge_messages (
    gryt_message_id TEXT PRIMARY KEY,
    gryt_conversation_id TEXT NOT NULL,
    discord_channel_id TEXT NOT NULL,
    discord_message_id TEXT NOT NULL UNIQUE,
    from_gryt INTEGER NOT NULL DEFAULT 0
  )`);
  // A Discord person shown as a Gryt member. Messages keep their Discord sender, so removing the row undoes it.
  d.exec(`CREATE TABLE IF NOT EXISTS discord_member_links (
    discord_user_id TEXT PRIMARY KEY,
    server_user_id TEXT NOT NULL,
    linked_by TEXT NOT NULL,
    proof TEXT NOT NULL,
    created_at TEXT NOT NULL
  )`);
  // People the owner left out of the bridge: a Discord user id, or a Gryt member's server user id.
  d.exec(`CREATE TABLE IF NOT EXISTS discord_bridge_excluded (
    kind TEXT NOT NULL CHECK (kind IN ('discord', 'gryt')),
    id TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (kind, id)
  )`);
  if (!hasColumn(d, "discord_bridge", "sync_new_channels")) d.exec("ALTER TABLE discord_bridge ADD COLUMN sync_new_channels INTEGER NOT NULL DEFAULT 1");
  // Kinds of change the owner switched off, as JSON; and whether the copy takes Discord's name and icon.
  if (!hasColumn(d, "discord_bridge", "sync_off")) d.exec("ALTER TABLE discord_bridge ADD COLUMN sync_off TEXT NOT NULL DEFAULT '[]'");
  // Written into the Discord app's description too, so a second Gryt server can tell the app is taken.
  if (!hasColumn(d, "discord_bridge", "claim_id")) d.exec("ALTER TABLE discord_bridge ADD COLUMN claim_id TEXT");
  if (!hasColumn(d, "discord_bridge", "copy_identity")) d.exec("ALTER TABLE discord_bridge ADD COLUMN copy_identity INTEGER NOT NULL DEFAULT 0");
  // Where each Discord channel's history copy stopped, so a restart picks up there.
  d.exec(`CREATE TABLE IF NOT EXISTS discord_bridge_channels (
    discord_channel_id TEXT PRIMARY KEY,
    gryt_channel_id TEXT NOT NULL,
    backfill_before TEXT,
    backfill_done INTEGER NOT NULL DEFAULT 0
  )`);
  for (const col of ["webhook_id", "webhook_token"]) {
    if (!hasColumn(d, "discord_bridge_channels", col)) d.exec(`ALTER TABLE discord_bridge_channels ADD COLUMN ${col} TEXT`);
  }
  // Set by the owner's channel matching: copy into this Gryt channel, or leave the Discord one out.
  if (!hasColumn(d, "discord_bridge_channels", "skip")) d.exec("ALTER TABLE discord_bridge_channels ADD COLUMN skip INTEGER NOT NULL DEFAULT 0");

  migrateFileOwnership(d);
  clearHiddenConversations(d);

  d.prepare("UPDATE server_config SET avatar_thumb_px = ?").run(AVATAR_THUMB_PX);

  // Before the built-in roles are seeded, because seeding writes rows through
  // the normal path and the table has to be the right shape first.
  migrateRolesToMultiple(d);

  seedBuiltInRoles(d);
  backfillRolePermissions(d);

  // After the roles, whose ranks it reads, and before anything serves a request,
  // or a gated channel is open to everybody in between.
  migrateRankGatesToScopes(d);

  // Last, and only on an existing server: retires access tokens minted before
  // the GRYT-1239 fix, since one that leaked cannot be recalled.
  reissueAccessTokensAfterLeak(d);
}

export const HIDDEN_CONVERSATIONS_KEY = "hidden_conversations_cleared";

/**
 * Anything hidden before GRYT-1379 is still filtered out of the old client's
 * list, and the new one cannot show what it is not sent. Once, then stamped.
 */
export function clearHiddenConversations(d: DatabaseSync): void {
  if (readSchemaMeta(d, HIDDEN_CONVERSATIONS_KEY)) return;

  const result = d
    .prepare(`UPDATE conversation_members SET hidden_at = NULL WHERE hidden_at IS NOT NULL`)
    .run();
  if (Number(result.changes) > 0) {
    console.log(`[conversations] unhid ${result.changes} conversation membership(s)`);
  }
  writeSchemaMeta(d, HIDDEN_CONVERSATIONS_KEY, "1");
}

/**
 * SQLite cannot widen a primary key in place, so this is the standard rebuild.
 * A rollback leaves the wider table and an old build's inserts fail loudly.
 */
function migrateRolesToMultiple(d: DatabaseSync): void {
  const cols = d.prepare("PRAGMA table_info(roles)").all() as unknown as {
    name: string;
    pk: number;
  }[];
  if (cols.length === 0) return; // No table yet; createSchema made the new one.

  const keyed = cols.filter((c) => c.pk > 0).map((c) => c.name);
  if (keyed.includes("role")) return; // Already been through this.

  d.exec("BEGIN");
  try {
    d.exec(`
      CREATE TABLE roles_multi (
        server_user_id TEXT NOT NULL,
        role TEXT NOT NULL DEFAULT 'member',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (server_user_id, role)
      );
      INSERT INTO roles_multi (server_user_id, role, created_at, updated_at)
        SELECT server_user_id, role, created_at, updated_at FROM roles;
      DROP TABLE roles;
      ALTER TABLE roles_multi RENAME TO roles;
      CREATE INDEX IF NOT EXISTS idx_roles_role ON roles(role);
    `);
    d.exec("COMMIT");
  } catch (err) {
    d.exec("ROLLBACK");
    throw err;
  }
}

/** What a file read is checked against (GRYT-921). Backfilled once, in the same
    transaction that creates the table, so no attachment is ever unowned. */
function migrateFileOwnership(d: DatabaseSync): void {
  if (!hasColumn(d, "files", "deleted_at")) {
    d.exec("ALTER TABLE files ADD COLUMN deleted_at TEXT");
  }
  if (!hasColumn(d, "files", "uploaded_by_server_user_id")) {
    d.exec("ALTER TABLE files ADD COLUMN uploaded_by_server_user_id TEXT");
  }

  d.exec("CREATE INDEX IF NOT EXISTS idx_users_avatar_file ON users(avatar_file_id)");
  d.exec("CREATE INDEX IF NOT EXISTS idx_conversations_icon_file ON conversations(icon_file_id)");
  d.exec("CREATE INDEX IF NOT EXISTS idx_webhooks_avatar_file ON webhooks(avatar_file_id)");

  const exists = d
    .prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'message_attachments'`)
    .get();
  if (exists) return;

  d.exec("BEGIN");
  try {
    d.exec(`
      CREATE TABLE message_attachments (
        file_id TEXT NOT NULL,
        conversation_id TEXT NOT NULL,
        message_id TEXT NOT NULL,
        PRIMARY KEY (file_id, conversation_id, message_id),
        FOREIGN KEY (conversation_id, message_id)
          REFERENCES messages(conversation_id, message_id) ON DELETE CASCADE
      );
      CREATE INDEX idx_message_attachments_message
        ON message_attachments(conversation_id, message_id);
      INSERT OR IGNORE INTO message_attachments (file_id, conversation_id, message_id)
        SELECT j.value, m.conversation_id, m.message_id
        FROM messages m,
          json_each(CASE WHEN json_valid(m.attachments) THEN m.attachments ELSE '[]' END) j
        WHERE j.type = 'text';
    `);
    d.exec("COMMIT");
  } catch (err) {
    d.exec("ROLLBACK");
    throw err;
  }
}

function readSchemaMeta(d: DatabaseSync, key: string): string | null {
  const row = d.prepare(`SELECT value FROM schema_meta WHERE key = ?`).get(key) as
    | { value: string }
    | undefined;
  return row?.value ?? null;
}

function writeSchemaMeta(d: DatabaseSync, key: string, value: string): void {
  d.prepare(
    `INSERT INTO schema_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = ?`,
  ).run(key, value, value);
}

const PERMISSION_SCHEMA_KEY = "permission_schema_version";

/**
 * A build that adds a permission changes no stored role, and the seeder cannot
 * fix that without overwriting an operator's choices. Grants only.
 */
function backfillRolePermissions(d: DatabaseSync): void {
  const stamped = Number(readSchemaMeta(d, PERMISSION_SCHEMA_KEY) ?? 0);
  if (stamped >= PERMISSION_SCHEMA_VERSION) return;

  const rows = d
    .prepare(`SELECT role_id, permissions FROM role_definitions`)
    .all() as { role_id: string; permissions: string }[];

  const update = d.prepare(
    `UPDATE role_definitions SET permissions = ?, updated_at = ? WHERE role_id = ?`,
  );
  const now = new Date().toISOString();
  let changed = 0;

  for (const row of rows) {
    let held: string[];
    try {
      const parsed = JSON.parse(row.permissions);
      held = Array.isArray(parsed) ? parsed.filter((v) => typeof v === "string") : [];
    } catch {
      // An unparseable column reads as no permissions, so the backfill grants the
      // ungated set — the closest thing to what the role could do before.
      held = [];
    }

    const gained = backfillFor(held, stamped);
    if (gained.length === 0) continue;

    update.run(JSON.stringify([...held, ...gained]), now, row.role_id);
    changed += 1;
  }

  if (changed > 0) {
    console.log(
      `[permissions] backfilled ${changed} role(s) from schema v${stamped} to v${PERMISSION_SCHEMA_VERSION}`,
    );
  }
  writeSchemaMeta(d, PERMISSION_SCHEMA_KEY, String(PERMISSION_SCHEMA_VERSION));
}

/** INSERT OR IGNORE, never a replace: these rows are editable, so a deleted one
    comes back without touching what an operator chose. */
function seedBuiltInRoles(d: DatabaseSync): void {
  const now = new Date().toISOString();
  const insert = d.prepare(
    `INSERT OR IGNORE INTO role_definitions (role_id, name, color, rank, permissions, is_system, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 1, ?, ?)`,
  );
  const markSystem = d.prepare(`UPDATE role_definitions SET is_system = 1 WHERE role_id = ?`);

  for (const role of BUILT_IN_ROLES) {
    insert.run(
      role.id,
      role.name,
      role.color,
      role.rank,
      JSON.stringify(role.permissions),
      now,
      now,
    );
    markSystem.run(role.id);
  }
}

export function toIso(d: Date): string {
  return d.toISOString();
}

export function fromIso(s: string | null | undefined): Date {
  if (!s) return new Date(0);
  return new Date(s);
}

export function fromIsoNullable(s: string | null | undefined): Date | null {
  if (!s) return null;
  return new Date(s);
}

export function boolToInt(b: boolean): number {
  return b ? 1 : 0;
}

export function intToBool(n: number | null | undefined): boolean {
  return n === 1;
}
