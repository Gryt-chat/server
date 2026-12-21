import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, it } from "node:test";

import { getSqliteDb, initSqlite } from "./connection";
import { getAggregatedPendingReports, hasUserReportedMessage, insertReport, resolveAllReportsForMessage, resolveReport } from "./reports";

let dir: string;

const report = (message_id: string, reporter: string) => insertReport({
  message_id, conversation_id: "chan-general", reporter_server_user_id: reporter, message_text: "hi",
  message_attachments: null, message_sender_server_id: "user-sender", message_sender_nickname: "Sender",
});

before(async () => {
  dir = mkdtempSync(join(tmpdir(), "gryt-reports-limit-"));
  process.env.DATA_DIR = dir;
  await initSqlite();
  const old = await report("msg-old", "user-reporter");
  getSqliteDb().prepare("UPDATE reports SET created_at = ? WHERE report_id = ?").run("2020-01-01T00:00:00.000Z", old.report_id);
  for (let i = 0; i < 100; i++) {
    const r = await report(`msg-${i}`, "user-other");
    await resolveReport(r.report_id, "approved", "user-mod");
  }
});

after(() => {
  delete process.env.DATA_DIR;
  rmSync(dir, { recursive: true, force: true });
});

it("keeps an old pending report behind a hundred newer resolved ones", async () => {
  assert.deepEqual((await getAggregatedPendingReports()).map((r) => r.message_id), ["msg-old"]);
  assert.equal(await hasUserReportedMessage("msg-old", "user-reporter"), true);
  assert.equal(await resolveAllReportsForMessage("msg-old", "approved", "user-mod"), 1);
});

it("puts the longer-waiting message first when the counts tie, like the user queue", async () => {
  const newer = await report("msg-newer", "user-a");
  const older = await report("msg-older", "user-b");
  const at = getSqliteDb().prepare("UPDATE reports SET created_at = ? WHERE report_id = ?");
  at.run("2021-01-02T00:00:00.000Z", newer.report_id);
  at.run("2021-01-01T00:00:00.000Z", older.report_id);
  assert.deepEqual((await getAggregatedPendingReports()).map((r) => r.message_id), ["msg-older", "msg-newer"]);
});
