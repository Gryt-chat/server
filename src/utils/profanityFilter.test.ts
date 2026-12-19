import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { processProfanity, scanText } from "./profanityFilter";

describe("profanity filter and references", () => {
  const mention = "[](mention:user_09b61e42-2f0e-4ab0-9094-346882000cb3) can you check this?";

  it("leaves a mention id alone in every mode", async () => {
    assert.equal(scanText(mention).hasProfanity, false);
    assert.deepEqual(await processProfanity(mention, "censor", "asterisks"), { action: "pass", text: mention });
    assert.deepEqual(await processProfanity(mention, "block"), { action: "pass", text: mention });
  });

  it("still filters the words around it", async () => {
    const r = await processProfanity(`${mention} shit`, "censor", "asterisks");
    assert.deepEqual(r, { action: "pass", text: `${mention} ****` });
  });
});
