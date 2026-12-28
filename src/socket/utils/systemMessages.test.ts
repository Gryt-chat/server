import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { formatAddedMessage, formatJoinMessage, formatLeaveMessage, formatMlsPlaceholder, formatThemeMessage } from "./systemMessages";

describe("who added whom to a group (GRYT-1753)", () => {
  it("names both as mentions, so each client draws the names it knows them by", () => {
    assert.equal(
      formatAddedMessage({ nickname: "Al", serverUserId: "u-al" }, { nickname: "Sivert", serverUserId: "u-sivert" }),
      "[@Al](mention:u-al) added [@Sivert](mention:u-sivert)",
    );
  });
});

describe("a nickname inside its mention", () => {
  it("can't end the link, add one or break it", () => {
    for (const nick of ["x](https://evil.example) [y", "back\\", "<https://evil.example>", "two\nlines", "two\r\rlines"]) {
      for (const line of [formatJoinMessage(nick, "u1"), formatLeaveMessage(nick, "u1"), formatMlsPlaceholder(nick, "u1"), formatThemeMessage({ nickname: nick, serverUserId: "u1" }, false), formatAddedMessage({ nickname: nick, serverUserId: "u0" }, { nickname: nick, serverUserId: "u1" })]) {
        assert.doesNotMatch(line.replace(/\[@|\]\(mention:u[01]\)/g, ""), /[[\]\\<>\r\n]/, line);
      }
    }
    assert.equal(formatJoinMessage("x](https://evil.example) [y", "u1"), "[@x(https://evil.example) y](mention:u1) joined the server");
    assert.equal(formatLeaveMessage("Kari", "u2"), "[@Kari](mention:u2) left the server");
  });
});
