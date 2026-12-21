import assert from "node:assert/strict";
import { it } from "node:test";

import { sanitizeSvg } from "./svgSanitize";

const svg = (s: string) => Buffer.from(s, "utf8");

it("refuses an SVG the XML re-parse can't read, instead of throwing", () => {
  for (const source of [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><text>a\u00a0b</text></svg>`,
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"></svg>trailing`,
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"></svg><svg viewBox="0 0 1 1"></svg>`,
  ]) {
    assert.deepEqual(sanitizeSvg(svg(source)), { valid: false, reason: "That SVG could not be read." }, source);
  }
});

it("still accepts a plain SVG", () => {
  const r = sanitizeSvg(svg(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 20"><rect width="5" height="5"/></svg>`));
  assert.equal(r.valid, true);
});
