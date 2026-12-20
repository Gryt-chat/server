import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Request } from "express";

import { normalizeRoute } from "./metrics";

const req = (r: Partial<Request>) => ({ baseUrl: "", path: "/", ...r }) as Request;

describe("metrics route label", () => {
  it("uses the matched route's pattern", () => {
    const route = { path: "/:webhookId/:token" } as Request["route"];
    assert.equal(normalizeRoute(req({ baseUrl: "/api/webhooks", path: "/hook/secret", route })), "/api/webhooks/:webhookId/:token");
  });

  it("labels a request a router answered before any route by its mount", () => {
    assert.equal(normalizeRoute(req({ baseUrl: "/api/messages", path: "/c1" })), "/api/messages");
  });

  it("never uses the raw path of an unmatched request", () => {
    assert.equal(normalizeRoute(req({ path: "/api/webhooks/hook/secret" })), "unmatched");
    assert.equal(normalizeRoute(req({ path: "/api/webhooks/hook/secret/extra" })), "unmatched");
  });
});
