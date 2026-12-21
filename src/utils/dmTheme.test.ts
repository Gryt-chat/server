import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { MAX_DM_THEME_BYTES, readDmTheme } from "./dmTheme";

describe("a DM theme's pattern", () => {
  const base = { id: "custom", sent: { kind: "solid", color: "#1d4ed8" }, received: "#dbeafe", background: { kind: "none" } };
  const full = { id: "waves-1", scale: 300, rotate: 359, opacity: 40, fade: "radial", ink: "#FFFFFF", stroke: 40, seed: 65535, icon: "heart", emoji: "\u{1F989}" };

  it("keeps every field inside the card's ranges", () => {
    assert.deepEqual(readDmTheme({ ...base, pattern: full })?.pattern, { ...full, ink: "#ffffff" });
    assert.deepEqual(readDmTheme({ ...base, pattern: { id: "waves-1", scale: 50, rotate: 0, opacity: 3, stroke: 300, seed: 0 } })?.pattern, { id: "waves-1", scale: 50, rotate: 0, opacity: 3, stroke: 300, seed: 0 });
    assert.equal(readDmTheme(base)?.pattern, undefined);
  });

  it("refuses the whole theme for a bad field or an unknown key", () => {
    const bad = [
      { scale: 49 }, { scale: 301 }, { rotate: 360 }, { rotate: 1.5 }, { opacity: 2 }, { opacity: 41 }, { stroke: 39 }, { seed: 65536 }, { scale: "100" },
      { fade: "up" }, { ink: "red" }, { icon: "Heart" }, { icon: "a".repeat(49) }, { emoji: "party" }, { emoji: "\u{1F989}".repeat(97) }, { emoji: "\u{1F989}\n" },
      { id: "Waves" }, { id: "a".repeat(33) }, { extra: 1 },
    ];
    for (const b of bad) assert.equal(readDmTheme({ ...base, pattern: { ...full, ...b } }), undefined, JSON.stringify(b));
    for (const p of [null, "waves-1", [], { scale: 100 }]) assert.equal(readDmTheme({ ...base, pattern: p }), undefined, JSON.stringify(p));
  });

  it("caps the whole theme at 1 KB, counted as JSON", () => {
    const padded = (total: number) => {
      const theme = { ...base, sent: { ...base.sent, pad: "" }, pattern: full };
      theme.sent.pad = "x".repeat(total - JSON.stringify(theme).length);
      return theme;
    };
    assert.equal(MAX_DM_THEME_BYTES, 1024);
    assert.deepEqual(readDmTheme(padded(1024))?.sent, base.sent);
    assert.equal(readDmTheme(padded(1025)), undefined);
  });
});
