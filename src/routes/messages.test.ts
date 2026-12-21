import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { pageLimit } from "./messages";

describe("REST message page size", () => {
  it("defaults to 50 and caps at 200", () => {
    assert.equal(pageLimit(undefined), 50);
    assert.equal(pageLimit("20"), 20);
    assert.equal(pageLimit("5000"), 200);
  });

  it("never goes below 1, since SQLite reads a negative LIMIT as no limit", () => {
    assert.equal(pageLimit("-1"), 1);
    assert.equal(pageLimit("0"), 1);
    assert.equal(pageLimit("-Infinity"), 1);
  });
});
