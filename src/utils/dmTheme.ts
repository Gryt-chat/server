/* A conversation's look, shared by everyone in it. Shape only: contrast is @gryt/core's
   parseDmTheme, which every client runs before drawing it. */

export type DmThemeFill =
  | { kind: "solid"; color: string }
  | { kind: "gradient"; from: string; to: string };

/** A card pattern, with the card's field names minus the `p`. */
export interface DmThemePattern {
  id: string;
  scale?: number;
  rotate?: number;
  opacity?: number;
  fade?: string;
  ink?: string;
  stroke?: number;
  seed?: number;
  icon?: string;
  emoji?: string;
}

export interface DmTheme {
  id: string;
  sent: DmThemeFill;
  received: string;
  background: { kind: "none" } | DmThemeFill;
  pattern?: DmThemePattern;
}

/** @gryt/core's DM_THEME_MAX_BYTES, counted like JSON.stringify(...).length. */
export const MAX_DM_THEME_BYTES = 1024;
/** @gryt/core's DM_THEME_KEYS. A theme can't carry anything else, so it can't reach past its colours. */
const KEYS = ["id", "sent", "received", "background", "pattern"];
const PATTERN_FADES = ["none", "top", "bottom", "left", "right", "radial"];
/** The card's ranges, as in memberCard.ts. */
const PATTERN_INTS = { scale: [50, 300], rotate: [0, 359], opacity: [3, 40], stroke: [40, 300], seed: [0, 65535] } as const;
const ICON = /^[a-z0-9-]{1,48}$/;

const HEX = /^#[0-9a-f]{6}$/i;
const ID = /^[a-z0-9-]{1,32}$/;

function colour(value: unknown): string | undefined {
  return typeof value === "string" && HEX.test(value) ? value.toLowerCase() : undefined;
}

function fill(value: unknown): DmThemeFill | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const v = value as Record<string, unknown>;
  if (v.kind === "solid") {
    const color = colour(v.color);
    return color ? { kind: "solid", color } : undefined;
  }
  if (v.kind === "gradient") {
    const from = colour(v.from);
    const to = colour(v.to);
    return from && to ? { kind: "gradient", from, to } : undefined;
  }
  return undefined;
}

/** The card's emoji rule, plus one code point past ASCII: a server's custom emoji means nothing in a DM. */
function emoji(value: unknown): boolean {
  if (typeof value !== "string") return false;
  const codes = [...value].map((c) => c.codePointAt(0) ?? 0);
  const printable = codes.every((n) => n > 0x1f && (n < 0x7f || n > 0x9f));
  return codes.length >= 1 && codes.length <= 96 && printable && codes.some((n) => n > 0x7f);
}

/** A field that's there has to be valid; the client drops an id it can't draw. */
function pattern(value: unknown): DmThemePattern | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const v = value as Record<string, unknown>;
  if (typeof v.id !== "string" || !ID.test(v.id)) return undefined;
  const out: DmThemePattern = { id: v.id };
  for (const [key, x] of Object.entries(v)) {
    if (key === "id") continue;
    if (key in PATTERN_INTS) {
      const [min, max] = PATTERN_INTS[key as keyof typeof PATTERN_INTS];
      if (typeof x !== "number" || !Number.isInteger(x) || x < min || x > max) return undefined;
      out[key as keyof typeof PATTERN_INTS] = x;
    } else if (key === "fade" && typeof x === "string" && PATTERN_FADES.includes(x)) out.fade = x;
    else if (key === "ink" && colour(x)) out.ink = colour(x);
    else if (key === "icon" && typeof x === "string" && ICON.test(x)) out.icon = x;
    else if (key === "emoji" && emoji(x)) out.emoji = x as string;
    else return undefined;
  }
  return out;
}

/** The theme as it gets stored, or undefined to refuse it. */
export function readDmTheme(value: unknown): DmTheme | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  if (JSON.stringify(value).length > MAX_DM_THEME_BYTES) return undefined;
  const v = value as Record<string, unknown>;
  if (Object.keys(v).some((k) => !KEYS.includes(k))) return undefined;
  const sent = fill(v.sent);
  const received = colour(v.received);
  const bg = v.background as { kind?: unknown } | null | undefined;
  const background = bg?.kind === "none" ? { kind: "none" as const } : fill(bg);
  if (typeof v.id !== "string" || !ID.test(v.id) || !sent || !received || !background) return undefined;
  if (v.pattern === undefined) return { id: v.id, sent, received, background };
  const p = pattern(v.pattern);
  return p && { id: v.id, sent, received, background, pattern: p };
}

export function storedDmTheme(raw: string | null): DmTheme | null {
  if (!raw) return null;
  try {
    return readDmTheme(JSON.parse(raw)) ?? null;
  } catch {
    return null;
  }
}
