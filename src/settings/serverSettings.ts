import consola from "consola";
import { isJoinPolicy } from "../db/interfaces";
import type { JoinPolicy, ServerConfigRecord } from "../db/interfaces";
import {
  updateServerConfig,
  insertServerAudit,
  DEFAULT_AVATAR_MAX_BYTES,
  DEFAULT_EMOJI_MAX_BYTES,
  DEFAULT_UPLOAD_MAX_BYTES,
} from "../db";
import { invalidateSystemChannelCache } from "../socket/utils/systemMessages";
import { broadcastServerUiUpdate } from "../socket/utils/server";
import { syncMdnsAdvertising } from "../mdns";
import { isDiscoverable } from "../config/discoverable";
import { VALID_CENSOR_STYLES, type CensorStyle } from "../utils/profanityFilter";
import { SPAM_SENSITIVITIES, type SpamSensitivity } from "../moderation/spamFilter";
import { CHAT_VIDEO_MODES, type ChatVideoMode } from "./chatVideoMode";
import { effectiveVideoCeiling, parseVideoCeiling } from "./videoCeiling";
import { PLAN_MODES, type PlanMode } from "./planMode";
import { type PlanDates, planDates, setPlanDates } from "./planDates";
import { forgetPlanMode } from "./planModeCache";
import { workerClearsQuarantine, workerTranscodesVideo } from "../services/workerCapabilities";

/**
 * One place, for the side effects rather than the validation: a caller that only
 * wrote the row leaves a server that thinks it is hidden and is still shouting.
 */

export interface SettingsPatch {
  displayName?: string;
  description?: string;
  iconUrl?: string | null;
  avatarMaxBytes?: number | null;
  uploadMaxBytes?: number | null;
  emojiMaxBytes?: number | null;
  profanityMode?: string;
  profanityCensorStyle?: string;
  systemChannelId?: string | null;
  lanOpen?: boolean;
  joinPolicy?: string;
  discoverable?: boolean;
  spamFilter?: boolean;
  spamSensitivity?: string;
  videoProfiles?: boolean;
  chatVideoMode?: string;
  /** "1080p60", or null to fall back to GRYT_PLAN_VIDEO_MAX. Only through management. */
  planVideoMax?: string | null;
  /** "active", "read_only" or "paused", after a Cloud payment fails. Only through management. */
  planMode?: string;
  /** When a lapsed plan goes read-only, pauses and is deleted, or null. Only through management. */
  planDates?: PlanDates | null;
  externalEmojis?: boolean;
  linkHistory?: boolean;
}

/** Who asked for the change, for the audit trail. */
export interface SettingsActor {
  /** The server user, when a person did it through a client. */
  serverUserId: string | null;
  /** So the audit log tells the owner changing something from the admin token
      changing it. */
  via: "client" | "management";
}

const clampBytes = (v: number | null | undefined, min: number, max: number): number | null | undefined => {
  if (v === undefined) return undefined;
  if (v === null) return null;
  const n = typeof v === "number" ? v : Number(v);
  if (!Number.isFinite(n)) return undefined;
  return Math.max(min, Math.min(max, Math.floor(n)));
};

/** Zero survives, because zero means unlimited and the floor would otherwise
    make it unreachable. Uploads only. */
const clampBytesAllowingZero = (v: number | null | undefined, min: number, max: number): number | null | undefined => {
  const n = typeof v === "number" ? v : Number(v);
  if (v !== undefined && v !== null && Number.isFinite(n) && Math.floor(n) === 0) return 0;
  return clampBytes(v, min, max);
};

// Only the icon upload and the Discord bridge make icon keys; /icon reads whatever is stored here.
const ICON_KEY = /^server-icons\/(?:[A-Za-z0-9_-][A-Za-z0-9._-]*\/)*[A-Za-z0-9_-][A-Za-z0-9._-]*$/;

export async function applyServerSettings(
  patch: SettingsPatch,
  actor: SettingsActor
): Promise<ServerConfigRecord> {
  const displayName = typeof patch.displayName === "string" ? patch.displayName.trim().slice(0, 80) : undefined;
  const description = typeof patch.description === "string" ? patch.description.trim().slice(0, 300) : undefined;
  const iconText = typeof patch.iconUrl === "string" ? patch.iconUrl.trim().slice(0, 500) : undefined;
  let iconUrl: string | null | undefined;
  if (patch.iconUrl === null) iconUrl = null;
  else if (iconText === "" || (iconText && ICON_KEY.test(iconText))) iconUrl = iconText;

  const avatarMaxBytes = clampBytes(patch.avatarMaxBytes, 256 * 1024, 200 * 1024 * 1024);
  const uploadMaxBytes = clampBytesAllowingZero(patch.uploadMaxBytes, 256 * 1024, Number.MAX_SAFE_INTEGER);
  const emojiMaxBytes = clampBytes(patch.emojiMaxBytes, 64 * 1024, 200 * 1024 * 1024);

  const validProfanityModes = ["off", "flag", "censor", "block"] as const;
  const profanityMode = typeof patch.profanityMode === "string" && validProfanityModes.includes(patch.profanityMode as typeof validProfanityModes[number])
    ? patch.profanityMode as typeof validProfanityModes[number]
    : undefined;

  const profanityCensorStyle: CensorStyle | undefined =
    typeof patch.profanityCensorStyle === "string" && VALID_CENSOR_STYLES.includes(patch.profanityCensorStyle as CensorStyle)
      ? patch.profanityCensorStyle as CensorStyle
      : undefined;

  const channelText = typeof patch.systemChannelId === "string" ? patch.systemChannelId.trim().slice(0, 64) || null : undefined;
  const systemChannelId: string | null | undefined = patch.systemChannelId === null ? null : channelText;

  const lanOpen: boolean | undefined = typeof patch.lanOpen === "boolean" ? patch.lanOpen : undefined;

  // The shared list, not a second copy that knew two of the three policies.
  // `undefined` means not being changed, so a typo is not a policy change.
  const joinPolicy: JoinPolicy | undefined = isJoinPolicy(patch.joinPolicy)
    ? patch.joinPolicy
    : undefined;

  const discoverable: boolean | undefined = typeof patch.discoverable === "boolean" ? patch.discoverable : undefined;

  const spamFilter: boolean | undefined = typeof patch.spamFilter === "boolean" ? patch.spamFilter : undefined;
  const spamSensitivity: SpamSensitivity | undefined = SPAM_SENSITIVITIES.includes(patch.spamSensitivity as SpamSensitivity)
    ? patch.spamSensitivity as SpamSensitivity
    : undefined;

  const videoProfiles: boolean | undefined = typeof patch.videoProfiles === "boolean" ? patch.videoProfiles : undefined;
  const chatVideoMode: ChatVideoMode | undefined = CHAT_VIDEO_MODES.includes(patch.chatVideoMode as ChatVideoMode)
    ? patch.chatVideoMode as ChatVideoMode
    : undefined;
  // A plan limit is the host's, never the owner's, so a client's patch can't move it.
  const fromHost = actor.via === "management" && patch.planVideoMax !== undefined;
  const validCeiling = patch.planVideoMax === null || parseVideoCeiling(patch.planVideoMax) !== null;
  const planVideoMax: string | null | undefined = fromHost && validCeiling ? patch.planVideoMax : undefined;
  const planMode: PlanMode | undefined = actor.via === "management" && PLAN_MODES.includes(patch.planMode as PlanMode)
    ? patch.planMode as PlanMode
    : undefined;
  const externalEmojis: boolean | undefined = typeof patch.externalEmojis === "boolean" ? patch.externalEmojis : undefined;
  const linkHistory: boolean | undefined = typeof patch.linkHistory === "boolean" ? patch.linkHistory : undefined;

  const updated = await updateServerConfig({
    displayName: displayName === "" ? null : displayName,
    description: description === "" ? null : description,
    iconUrl,
    isConfigured: true,
    avatarMaxBytes,
    uploadMaxBytes,
    emojiMaxBytes,
    profanityMode,
    profanityCensorStyle,
    systemChannelId,
    lanOpen,
    joinPolicy,
    discoverable,
    spamFilter,
    spamSensitivity,
    videoProfiles,
    chatVideoMode,
    planVideoMax,
    planMode,
    externalEmojis,
    linkHistory,
  });

  if (systemChannelId !== undefined) invalidateSystemChannelCache();
  if (planMode !== undefined) forgetPlanMode();
  if (actor.via === "management" && patch.planDates !== undefined) setPlanDates(patch.planDates);

  // This call and the one at boot are the only two, so skipping it leaves the
  // server advertising itself while its config says it is hidden.
  if (discoverable !== undefined) {
    void syncMdnsAdvertising().catch((e) =>
      consola.warn("mDNS: re-sync after a settings change failed", e)
    );
  }

  insertServerAudit({
    actorServerUserId: actor.serverUserId,
    action: "settings_update",
    target: null,
    meta: {
      via: actor.via,
      displayName: displayName ?? null,
      description: description ?? null,
      // So the log says who turned the spam filter off or down.
      ...(spamFilter !== undefined ? { spamFilter } : {}),
      ...(spamSensitivity !== undefined ? { spamSensitivity } : {}),
      ...(chatVideoMode !== undefined ? { chatVideoMode } : {}),
      ...(planVideoMax !== undefined ? { planVideoMax } : {}),
      ...(planMode !== undefined ? { planMode } : {}),
    },
  }).catch((e) => consola.warn("audit log write failed", e));

  broadcastServerUiUpdate("settings");
  return updated;
}

/** The settings as every caller reports them. */
export function settingsView(cfg: ServerConfigRecord, serverId: string, isOwner: boolean) {
  return {
    serverId,
    isOwner,
    isConfigured: !!cfg.is_configured,
    displayName: cfg.display_name || process.env.SERVER_NAME || "Unknown Server",
    description: cfg.description || process.env.SERVER_DESCRIPTION || "A Gryt server",
    iconUrl: cfg.icon_url || null,
    avatarMaxBytes: cfg.avatar_max_bytes ?? DEFAULT_AVATAR_MAX_BYTES,
    uploadMaxBytes: cfg.upload_max_bytes ?? DEFAULT_UPLOAD_MAX_BYTES,
    emojiMaxBytes: cfg.emoji_max_bytes ?? DEFAULT_EMOJI_MAX_BYTES,
    profanityMode: cfg.profanity_mode ?? "censor",
    profanityCensorStyle: cfg.profanity_censor_style ?? "emoji",
    systemChannelId: cfg.system_channel_id ?? null,
    lanOpen: !!cfg.lan_open,
    joinPolicy: cfg.join_policy ?? "invite",
    discoverable: isDiscoverable(cfg),
    spamFilter: cfg.spam_filter_enabled !== false,
    spamSensitivity: cfg.spam_filter_sensitivity ?? "normal",
    videoProfiles: cfg.video_profiles_enabled !== false,
    chatVideoMode: cfg.chat_video_mode ?? "original",
    videoMax: effectiveVideoCeiling(cfg.plan_video_max),
    planMode: cfg.plan_mode ?? "active",
    planDates: planDates(),
    externalEmojis: cfg.external_emojis_enabled === true,
    linkHistory: cfg.link_history_enabled !== false,
    // What this host can do, so settings can say why a switch is off rather than hide it.
    media: { checked: workerClearsQuarantine(), video: workerTranscodesVideo() },
  };
}
