import { describe, it } from "node:test";
import assert from "node:assert/strict";

import type { Permission } from "../../constants/permissions";
import { rulesRefusal } from "./channelRuleEdits";

const k = (role: string, perm: string, allow: boolean) => `${role}\u0000${perm}\u0000${allow ? 1 : 0}`;
const ranks: Record<string, number> = { admin: 80, mod: 50, member: 10 };
const rankOf = (r: string) => ranks[r];
const editor = { rank: 50, permissions: new Set<Permission>(["read_messages", "send_messages"] as Permission[]) };

describe("channel rule edits", () => {
  it("keeps rules that were already there and allows edits below the editor", () => {
    const old = new Set([k("admin", "read_messages", false)]);
    assert.equal(rulesRefusal(old, new Set([...old, k("member", "send_messages", true)]), rankOf, editor), null);
  });

  it("refuses dropping or adding a rule for a role at or above the editor", () => {
    assert.ok(rulesRefusal(new Set([k("admin", "read_messages", false)]), new Set(), rankOf, editor));
    assert.ok(rulesRefusal(new Set(), new Set([k("mod", "send_messages", true)]), rankOf, editor));
  });

  it("refuses allowing a permission the editor lacks, but not denying it", () => {
    assert.ok(rulesRefusal(new Set(), new Set([k("member", "manage_messages", true)]), rankOf, editor));
    assert.equal(rulesRefusal(new Set(), new Set([k("member", "manage_messages", false)]), rankOf, editor), null);
  });
});
