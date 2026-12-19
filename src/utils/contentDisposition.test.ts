import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { attachmentDisposition } from "./contentDisposition";

describe("attachmentDisposition", () => {
  it("keeps a name that is not ASCII in filename*", () => {
    assert.equal(
      attachmentDisposition('søknad "v2".pdf'),
      `attachment; filename="s_knad _v2_.pdf"; filename*=UTF-8''s%C3%B8knad%20%22v2%22.pdf`,
    );
  });

  it("gives a value Node accepts for emoji and line breaks", () => {
    const value = attachmentDisposition("🎉 notes\r\nx.txt");
    assert.doesNotMatch(value, /[^\x20-\x7e]/);
  });
});
