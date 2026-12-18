import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { readUserPages } from "./emojiEmojiGgImport";

function cards(from: number, to: number): string {
  let html = "";
  for (let i = from; i < to; i++) {
    html += `<img data-src="https://cdn3.emoji.gg/emojis/${i}-cat${i}.png" class="e" alt="Cat${i} Emoji">`;
  }
  return html;
}

function stub(pages: string[]): { asked: string[]; get: (url: string) => Promise<string | null> } {
  const asked: string[] = [];
  return {
    asked,
    get: (url) => {
      asked.push(url);
      const n = Number(/[?&]page=(\d+)/.exec(url)?.[1] ?? 0);
      return Promise.resolve(pages[n] ?? null);
    },
  };
}

describe("emoji.gg user listing", () => {
  it("reads every page up to the profile's count", async () => {
    const first =
      '<button>Emojis <span>0</span></button>' +
      '<a>Emojis <span class="eg-creator-tab-count">30</span></a>' +
      cards(0, 24);
    const { asked, get } = stub([first, cards(24, 30), cards(0, 24)]);
    const listing = await readUserPages("someone", get, 0);
    assert.ok(listing);
    assert.equal(listing.emotes.length, 30);
    assert.equal(listing.total, 30);
    assert.equal(listing.truncated, false);
    assert.equal(asked.length, 2);
    assert.ok(asked[1].endsWith("/user/someone?page=1&sort=recent"));
  });

  it("without a count, stops at a page with nothing new", async () => {
    const { asked, get } = stub([cards(0, 24), cards(24, 48), cards(24, 48)]);
    const listing = await readUserPages("someone", get, 0);
    assert.ok(listing);
    assert.equal(listing.emotes.length, 48);
    assert.equal(listing.total, null);
    assert.equal(asked.length, 3);
  });

  it("is null when the profile does not load", async () => {
    const { get } = stub([]);
    assert.equal(await readUserPages("someone", get, 0), null);
  });
});
