import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";

import { initSqlite } from "../../db/sqlite/connection";
import { createServerConfigIfNotExists, setServerRole } from "../../db/sqlite/servers";
import { upsertUser } from "../../db/sqlite/users";
import type { Clients } from "../../types";
import { refreshClientPermissions } from "../utils/standing";
import { registerStorageHandlers } from "./storage";
import type { EventHandlerMap, HandlerContext } from "./types";

let dir: string;
let handlers: EventHandlerMap;
const emitted: { event: string; payload?: object }[] = [];
const last = (event: string) => emitted.filter((e) => e.event === event).at(-1)?.payload;

before(async () => {
  dir = mkdtempSync(join(tmpdir(), "gryt-storage-payloads-"));
  process.env.DATA_DIR = dir;
  await initSqlite();
  await createServerConfigIfNotExists();
  const owner = await upsertUser("account-owner", "Owner");
  await setServerRole(owner.server_user_id, "owner");
  const clientId = "socket-1";
  const clientsInfo: Clients = { [clientId]: { serverUserId: owner.server_user_id, grytUserId: "account-owner", nickname: "Owner" } as Clients[string] };
  await refreshClientPermissions(clientsInfo, clientId);
  const socket = { id: clientId, emit(event: string, payload?: object) { emitted.push({ event, payload }); return true; } };
  handlers = registerStorageHandlers({ socket, clientId, clientsInfo } as never as HandlerContext);
});

after(() => {
  delete process.env.DATA_DIR;
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* Windows holds the file */ }
});

describe("storage payloads that used to throw", () => {
  it("answers a fractional limit", async () => {
    await handlers["storage:files"]({ limit: 2.5 });
    assert.ok(last("storage:files"));
  });

  it("answers a limit under one", async () => {
    await handlers["storage:files"]({ limit: 0.5, requestId: "small" });
    assert.equal((last("storage:files") as { requestId?: string }).requestId, "small");
  });

  it("answers an olderThanDays past the end of time", async () => {
    await handlers["storage:files"]({ olderThanDays: 1e12, requestId: "old" });
    assert.equal((last("storage:files") as { requestId?: string }).requestId, "old");
    await handlers["storage:purge"]({ olderThanDays: 1e12, dryRun: true });
    assert.deepEqual(last("storage:purge"), { dryRun: true, count: 0, bytes: 0 });
  });
});
