/* A conversation's look, shared by everyone in it. Shape only: contrast is @gryt/core's
   parseDmTheme, which every client runs before drawing it. */

export type DmThemeFill =
  | { kind: "solid"; color: string }
  | { kind: "gradient"; from: string; to: string };

export interface DmTheme {
  id: string;
  sent: DmThemeFill;
  received: string;
  background: { kind: "none" } | DmThemeFill;
}

export const MAX_DM_THEME_BYTES = 512;
/** @gryt/core's DM_THEME_KEYS. A theme can't carry anything else, so it can't reach past its colours. */
const KEYS = ["id", "sent", "received", "background"];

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
  return { id: v.id, sent, received, background };
}

export function storedDmTheme(raw: string | null): DmTheme | null {
  if (!raw) return null;
  try {
    return readDmTheme(JSON.parse(raw)) ?? null;
  } catch {
    return null;
  }
}
