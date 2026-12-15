import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";

import { initSqlite } from "../db/sqlite/connection";
import { createServerConfigIfNotExists } from "../db/sqlite/servers";
import { applyServerSettings } from "./serverSettings";

let dir: string;

before(async () => {
  dir = mkdtempSync(join(tmpdir(), "gryt-icon-key-"));
  process.env.DATA_DIR = dir;
  await initSqlite();
  await createServerConfigIfNotExists();
});

after(() => {
  delete process.env.DATA_DIR;
  rmSync(dir, { recursive: true, force: true });
});

const set = (iconUrl: string | null) => applyServerSettings({ iconUrl }, { serverUserId: null, via: "management" });

describe("server icon key in settings", () => {
  it("takes a key the icon upload makes, and a clear", async () => {
    const key = "server-icons/chat.example.com/0b8f4c3e-5d2a-4c1b-9e7f-1a2b3c4d5e6f.avif";
    assert.equal((await set(key)).icon_url, key);
    assert.equal((await set(null)).icon_url, null);
  });

  it("keeps the stored key when given a path that isn't one", async () => {
    const key = "server-icons/discord-bridge/0b8f4c3e-5d2a-4c1b-9e7f-1a2b3c4d5e6f.avif";
    await set(key);
    for (const bad of ["../../../other.png", "/srv/other.png", "server-icons/../../gryt.db", "server-icons/a/../../b", "C:\\other.png", "server-icons/a\\..\\..\\b"]) {
      assert.equal((await set(bad)).icon_url, key, bad);
    }
  });
});
