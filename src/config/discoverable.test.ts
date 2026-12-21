import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { isDiscoverable } from "./discoverable";

describe("SERVER_DISCOVERABLE (GRYT-2771)", () => {
  it("turns discovery off whatever the stored flag says", () => {
    const off = { SERVER_DISCOVERABLE: "FALSE" };
    assert.equal(isDiscoverable({ discoverable: true }, off), false, "an old database that says discoverable won");
    assert.equal(isDiscoverable(null, off), false);
  });

  it("leaves the stored flag in charge otherwise", () => {
    assert.equal(isDiscoverable({ discoverable: true }, {}), true);
    assert.equal(isDiscoverable({ discoverable: false }, {}), false);
    assert.equal(isDiscoverable({ discoverable: false }, { SERVER_DISCOVERABLE: "true" }), false);
    assert.equal(isDiscoverable(null, {}), true, "a server not set up yet has to be findable for setup over the LAN");
  });
});
