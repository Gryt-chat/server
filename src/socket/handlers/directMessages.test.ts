import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";

import { BOT_SUB_PREFIX } from "../../auth/identity";
import {
  clearHiddenConversations,
  getSqliteDb,
  HIDDEN_CONVERSATIONS_KEY,
  initSqlite,
} from "../../db/sqlite/connection";
import { setContactPrefs } from "../../db/sqlite/contactPrefs";
import { BUILT_IN_ROLES } from "../../constants/permissions";
import { insertFile } from "../../db/sqlite/messages";
import { createRoleDefinition } from "../../db/sqlite/roleDefinitions";
import { createServerConfigIfNotExists, setServerRole, updateServerConfig } from "../../db/sqlite/servers";
import { upsertUser } from "../../db/sqlite/users";
import type { Clients } from "../../types";
import { generateAccessToken } from "../../utils/jwt";
import { refreshClientPermissions } from "../utils/standing";
import { resetChannelIdCache } from "../utils/conversationAccess";
import { CONTACT_REFUSALS } from "../utils/contactGate";
import { registerChatHandlers } from "./chat";
import { registerDirectMessageHandlers } from "./dm";
import type { EventHandlerMap, HandlerContext } from "./types";

/**
 * `conversationAccess.test.ts` proves the rule answers correctly, not that the
 * handlers ask it or who they then send to.
 */

const HOST = "dm.test:5001";

let dir: string;

interface Emitted {
  event: string;
  payload: unknown;
}

interface Participant {
  clientId: string;
  serverUserId: string;
  grytUserId: string;
  accessToken: string;
  emitted: Emitted[];
  ctx: HandlerContext;
  handlers: EventHandlerMap;
  /** Everything this socket received under `event`, oldest first. */
  received: (event: string) => unknown[];
  /** Forget what has been seen, so the next act starts from nothing. */
  clear: () => void;
}

/** One `io` shared by everybody, so a targeted emit can be observed. */
function makeWorld() {
  const clientsInfo: Clients = {};
  const sockets = new Map<string, { emit: (event: string, payload?: unknown) => boolean }>();

  const io = {
    to() {
      return { emit() {} };
    },
    emit() {},
    sockets: { sockets },
  };

  return { clientsInfo, sockets, io };
}

const world = makeWorld();

let seq = 0;

/** The voice fields are what a socket looks like once a join has finished; the
    chat handlers read `serverUserId` and nothing else. */
async function connectMember(
  nickname: string,
  grytUserIdOverride?: string,
  roleId = "member",
): Promise<Participant> {
  seq += 1;
  const clientId = `socket-${seq}`;
  const grytUserId = grytUserIdOverride ?? `account-dm-${seq}`;
  const user = await upsertUser(grytUserId, nickname);
  // Strangers write to each other here, which the friends-only default (GRYT-1814) refuses.
  await setContactPrefs(grytUserId, { messages: "everyone", calls: "friends" });
  await setServerRole(user.server_user_id, roleId);

  const emitted: Emitted[] = [];
  const socket = {
    id: clientId,
    handshake: { headers: { host: HOST }, address: "127.0.0.1" },
    emit(event: string, payload?: unknown) {
      emitted.push({ event, payload });
      return true;
    },
    join() {},
    leave() {},
    to() {
      return { emit() {} };
    },
  };

  world.sockets.set(clientId, socket);

  world.clientsInfo[clientId] = {
    serverUserId: user.server_user_id,
    grytUserId,
    nickname,
    color: "#666666",
    isMuted: false,
    isDeafened: false,
    streamID: "",
    hasJoinedChannel: false,
    voiceChannelId: "",
    isAFK: false,
    cameraEnabled: false,
    cameraStreamID: "",
    screenShareEnabled: false,
    screenShareVideoStreamID: "",
    screenShareAudioStreamID: "",
    isServerMuted: false,
    isServerDeafened: false,
  } as Clients[string];
  // The cache every admitted socket carries: verifyClient sets it on join, and
  // the recipient gate reads it.
  await refreshClientPermissions(world.clientsInfo, clientId);

  const ctx = {
    io: world.io,
    socket,
    clientId,
    serverId: "dm-test",
    clientsInfo: world.clientsInfo,
    sfuClient: null,
    getClientIp: () => `10.0.0.${seq}`,
    clientAddressIsOwn: () => true,
  } as unknown as HandlerContext;

  return {
    clientId,
    serverUserId: user.server_user_id,
    grytUserId,
    accessToken: generateAccessToken({
      grytUserId,
      serverUserId: user.server_user_id,
      nickname,
      serverHost: HOST,
      tokenVersion: 0,
    }),
    emitted,
    ctx,
    handlers: { ...registerChatHandlers(ctx), ...registerDirectMessageHandlers(ctx) },
    received: (event: string) => emitted.filter((e) => e.event === event).map((e) => e.payload),
    clear: () => {
      emitted.length = 0;
    },
  };
}

let alice: Participant;
let bob: Participant;
let mallory: Participant;

before(async () => {
  dir = mkdtempSync(join(tmpdir(), "gryt-dm-"));
  process.env.DATA_DIR = dir;
  // requireAuth refuses everything without a config row, which would make every
  // case below pass for the wrong reason.
  await initSqlite();
  await createServerConfigIfNotExists();
  resetChannelIdCache();

  alice = await connectMember("Alice");
  bob = await connectMember("Bob");
  mallory = await connectMember("Mallory");
});

after(() => {
  delete process.env.DATA_DIR;
  rmSync(dir, { recursive: true, force: true });
});

function clearAll(): void {
  alice.clear();
  bob.clear();
  mallory.clear();
}

/** The conversation between the two, by way of the handler that makes it. */
async function openDm(from: Participant, to: Participant): Promise<string> {
  clearAll();
  await from.handlers["dm:open"]({
    accessToken: from.accessToken,
    targetServerUserId: to.serverUserId,
  });
  const opened = from.received("dm:opened")[0] as { conversation_id?: string } | undefined;
  assert.ok(opened?.conversation_id, `dm:open told ${from.serverUserId} nothing: ${JSON.stringify(from.emitted)}`);
  return opened.conversation_id;
}

describe("opening a direct message", () => {
  it("tells the opener, and tells them who the other person is", async () => {
    await openDm(alice, bob);

    const toAlice = alice.received("dm:opened")[0] as { other: { nickname: string } };
    assert.equal(toAlice.other.nickname, "Bob");
  });

  /* Clicking somebody in the member list opens one, so telling them straight away
     fills their list with conversations nobody has written in. */
  it("says nothing to the other person until there is a message", async () => {
    const conversationId = await openDm(alice, bob);

    assert.deepEqual(bob.received("dm:opened"), [], "Bob was told about an empty conversation");

    clearAll();
    await bob.handlers["dm:list"]({ accessToken: bob.accessToken });
    const before = bob.received("dm:list")[0] as { items: { conversation_id: string }[] };
    assert.deepEqual(
      before.items.filter((c) => c.conversation_id === conversationId),
      [],
      "an empty conversation is in Bob's list",
    );

    clearAll();
    await alice.handlers["chat:send"]({
      accessToken: alice.accessToken,
      conversationId,
      text: "hei",
    });

    const announced = bob.received("dm:opened")[0] as { conversation_id: string; other: { nickname: string } } | undefined;
    assert.ok(announced, `the first message did not reach Bob's list: ${JSON.stringify(bob.emitted)}`);
    assert.equal(announced.conversation_id, conversationId, "both ends agree on the id");
    assert.equal(announced.other.nickname, "Alice", "Bob is told who Alice is, not who he is");

    clearAll();
    await bob.handlers["dm:list"]({ accessToken: bob.accessToken });
    const after = bob.received("dm:list")[0] as { items: { conversation_id: string }[] };
    assert.equal(
      after.items.filter((c) => c.conversation_id === conversationId).length,
      1,
      "the conversation is still missing from Bob's list after a message",
    );
  });

  /* The list rule is about whose list it sits in, not about who may open it. Asking
     for one somebody else opened has to answer, or the second person cannot reply. */
  it("answers the other person when they open it themselves", async () => {
    const first = await openDm(alice, bob);
    const second = await openDm(bob, alice);
    assert.equal(second, first, "Bob was given a different conversation");
  });

  it("does not make a second one, from either side", async () => {
    const first = await openDm(alice, bob);
    const second = await openDm(bob, alice);
    assert.equal(first, second);

    clearAll();
    await alice.handlers["dm:list"]({ accessToken: alice.accessToken });
    const list = alice.received("dm:list")[0] as { items: unknown[] };
    assert.equal(list.items.length, 1, "one conversation after opening it three times");
  });

  it("refuses a stranger, a bot and yourself", async () => {
    const cases: [string, string][] = [
      ["somebody who was never here", "srv_nobody"],
      ["yourself", alice.serverUserId],
    ];

    for (const [label, target] of cases) {
      clearAll();
      await alice.handlers["dm:open"]({ accessToken: alice.accessToken, targetServerUserId: target });
      assert.equal(alice.received("dm:opened").length, 0, `opened one with ${label}`);
      assert.ok(alice.received("dm:error").length > 0, `no refusal for ${label}`);
    }

    // The id does the work rather than a flag, and the constant rather than the
    // literal, or this goes green against a server that stopped recognising bots.
    const bot = await connectMember("Botty", `${BOT_SUB_PREFIX}probe-1`);
    clearAll();
    await alice.handlers["dm:open"]({ accessToken: alice.accessToken, targetServerUserId: bot.serverUserId });
    assert.equal(alice.received("dm:opened").length, 0, "opened one with a bot");
  });
});

describe("who a direct message reaches", () => {
  it("delivers a message to both members and to nobody else", async () => {
    const conversationId = await openDm(alice, bob);
    clearAll();

    await alice.handlers["chat:send"]({
      conversationId,
      accessToken: alice.accessToken,
      text: "just between us",
    });

    const delivered = (p: Participant) =>
      p.received("chat:new").filter((m) => (m as { text?: string }).text === "just between us");

    assert.equal(delivered(alice).length, 1, "the sender sees it");
    assert.equal(delivered(bob).length, 1, "the other member sees it");
    assert.equal(delivered(mallory).length, 0, "a non-member does not");
  });

  it("keeps a reaction inside the conversation", async () => {
    // This one and the deletion below used to be `io.emit`, which told the
    // whole server that a message it could not read had been reacted to.
    const conversationId = await openDm(alice, bob);
    await alice.handlers["chat:send"]({ conversationId, accessToken: alice.accessToken, text: "react to me" });

    const sent = alice.received("chat:new").at(-1) as { message_id: string };
    clearAll();

    await bob.handlers["chat:react"]({
      conversationId,
      messageId: sent.message_id,
      reactionSrc: "👍",
      accessToken: bob.accessToken,
    });

    assert.equal(alice.received("chat:reaction").length, 1);
    assert.equal(bob.received("chat:reaction").length, 1);
    assert.equal(mallory.received("chat:reaction").length, 0, "a non-member heard about the reaction");
  });

  it("keeps a deletion inside the conversation", async () => {
    const conversationId = await openDm(alice, bob);
    await alice.handlers["chat:send"]({ conversationId, accessToken: alice.accessToken, text: "delete me" });

    const sent = alice.received("chat:new").at(-1) as { message_id: string };
    clearAll();

    await alice.handlers["chat:delete"]({
      conversationId,
      messageId: sent.message_id,
      accessToken: alice.accessToken,
    });

    assert.equal(alice.received("chat:deleted").length, 1);
    assert.equal(bob.received("chat:deleted").length, 1);
    assert.equal(mallory.received("chat:deleted").length, 0, "a non-member heard about the deletion");
  });

  it("refuses to hand the history to somebody who is not in it", async () => {
    const conversationId = await openDm(alice, bob);
    await alice.handlers["chat:send"]({ conversationId, accessToken: alice.accessToken, text: "private" });
    clearAll();

    // Mallory can compute this id herself — it is derived from two ids the
    // member list gives her. Knowing it is not supposed to be worth anything.
    await mallory.handlers["chat:fetch"]({ conversationId });

    assert.equal(mallory.received("chat:history").length, 0, "history handed to a non-member");
    assert.ok(mallory.received("chat:error").length > 0, "no refusal");
  });

  it("lets a member read the history back", async () => {
    const conversationId = await openDm(alice, bob);
    await alice.handlers["chat:send"]({ conversationId, accessToken: alice.accessToken, text: "for the record" });
    clearAll();

    await bob.handlers["chat:fetch"]({ conversationId });
    const history = bob.received("chat:history")[0] as { items: { text: string }[] } | undefined;
    assert.ok(history, "a member was refused their own conversation");
    assert.ok(history.items.some((m) => m.text === "for the record"));
  });
});

describe("a server with direct messages turned off", () => {
  it("refuses to open one or to post to one, and still serves the history", async () => {
    const conversationId = await openDm(alice, bob);
    await alice.handlers["chat:send"]({ conversationId, accessToken: alice.accessToken, text: "before the switch" });

    await updateServerConfig({ allowDms: false });
    clearAll();

    await alice.handlers["dm:open"]({ accessToken: alice.accessToken, targetServerUserId: mallory.serverUserId });
    assert.equal(alice.received("dm:opened").length, 0, "opened one while switched off");

    await alice.handlers["chat:send"]({ conversationId, accessToken: alice.accessToken, text: "after the switch" });
    assert.equal(
      bob.received("chat:new").filter((m) => (m as { text?: string }).text === "after the switch").length,
      0,
      "delivered a message while switched off",
    );

    // The point of the setting being a refusal rather than a deletion: what was
    // already said is still readable, so turning it back on undoes nothing.
    clearAll();
    await bob.handlers["chat:fetch"]({ conversationId });
    const history = bob.received("chat:history")[0] as { items: { text: string }[] } | undefined;
    assert.ok(history, "history refused while switched off");
    assert.ok(history.items.some((m) => m.text === "before the switch"));

    await updateServerConfig({ allowDms: true });
  });

  it("says so with the list, so an app can stop offering new ones", async () => {
    const allowed = async () => {
      clearAll();
      await alice.handlers["dm:list"]({ accessToken: alice.accessToken });
      return (alice.received("dm:list")[0] as { allow_dms?: boolean } | undefined)?.allow_dms;
    };
    assert.equal(await allowed(), true);

    await updateServerConfig({ allowDms: false });
    assert.equal(await allowed(), false, "the list did not say direct messages are off");
    await updateServerConfig({ allowDms: true });
  });
});

describe("channels are untouched by any of this", () => {
  it("still reaches everybody in the server", async () => {
    // The same handler decides both, so a rule written for DMs that quietly
    // narrowed channel delivery would show up here and nowhere else.
    const { upsertServerChannel } = await import("../../db/sqlite/channels");
    await upsertServerChannel({ channelId: "town-square", name: "Town Square", type: "text" });
    resetChannelIdCache();
    clearAll();

    await alice.handlers["chat:send"]({
      conversationId: "town-square",
      accessToken: alice.accessToken,
      text: "everybody",
    });

    for (const who of [alice, bob, mallory]) {
      assert.equal(
        who.received("chat:new").filter((m) => (m as { text?: string }).text === "everybody").length,
        1,
        `${who.serverUserId} missed a channel message`,
      );
    }
  });
});

describe("a role that may talk in channels but not in private", () => {
  it("cannot open one, cannot post in one, and can still read it", async () => {
    // Everything a member has except the one permission. The point of splitting
    // it out was that this combination is expressible at all.
    await createRoleDefinition("channels-only", {
      name: "Channels only",
      rank: 30,
      permissions: (BUILT_IN_ROLES.find((r) => r.id === "member")?.permissions ?? []).filter(
        (p) => p !== "send_direct_messages",
      ),
    });
    const carl = await connectMember("Carl", undefined, "channels-only");

    clearAll();
    carl.clear();
    await carl.handlers["dm:open"]({
      accessToken: carl.accessToken,
      targetServerUserId: alice.serverUserId,
    });
    assert.equal(carl.received("dm:opened").length, 0, "opened one without the permission");

    // Alice may, so the conversation exists and Carl is party to it. Gating only
    // `dm:open` would leave this one open to him for good.
    clearAll();
    carl.clear();
    await alice.handlers["dm:open"]({
      accessToken: alice.accessToken,
      targetServerUserId: carl.serverUserId,
    });
    const conversationId = (alice.received("dm:opened")[0] as { conversation_id: string }).conversation_id;
    await alice.handlers["chat:send"]({ conversationId, accessToken: alice.accessToken, text: "you can read this" });

    carl.clear();
    await carl.handlers["chat:send"]({ conversationId, accessToken: carl.accessToken, text: "but not this" });
    assert.equal(
      alice.received("chat:new").filter((m) => (m as { text?: string }).text === "but not this").length,
      0,
      "posted into a DM without the permission",
    );

    carl.clear();
    await carl.handlers["chat:fetch"]({ conversationId });
    const history = carl.received("chat:history")[0] as { items: { text: string }[] } | undefined;
    assert.ok(history, "reading was refused, and it should not be");
    assert.ok(
      history.items.some((m) => m.text === "you can read this"),
      "losing the permission hid history that was already there",
    );
  });
});

describe("a role that may message people but not start groups", () => {
  /** The refusal `requirePermission` sends, naming the permission. */
  function refusedFor(who: Participant, permission: string): boolean {
    return who
      .received("server:error")
      .some((e) => (e as { error?: string; permission?: string }).error === "forbidden"
        && (e as { permission?: string }).permission === permission);
  }

  it("is what a member has by default", () => {
    const member = BUILT_IN_ROLES.find((r) => r.id === "member");
    assert.ok(member?.permissions.includes("create_groups"), "a new server's members cannot make groups");
    const guest = BUILT_IN_ROLES.find((r) => r.id === "guest");
    assert.equal(guest?.permissions.includes("create_groups"), false, "a guest can make groups");
  });

  it("can open a direct message, cannot start a group, and can still talk in one", async () => {
    await createRoleDefinition("no-groups", {
      name: "No groups",
      rank: 30,
      permissions: (BUILT_IN_ROLES.find((r) => r.id === "member")?.permissions ?? []).filter(
        (p) => p !== "create_groups",
      ),
    });
    const gina = await connectMember("Gina", undefined, "no-groups");

    clearAll();
    gina.clear();
    await gina.handlers["dm:open"]({ accessToken: gina.accessToken, targetServerUserId: alice.serverUserId });
    assert.equal(gina.received("dm:opened").length, 1, "the split took direct messages away too");

    gina.clear();
    await gina.handlers["dm:group:create"]({
      accessToken: gina.accessToken,
      memberIds: [alice.serverUserId, bob.serverUserId],
    });
    assert.equal(gina.received("dm:opened").length, 0, "made a group without the permission");
    assert.ok(refusedFor(gina, "create_groups"), `the refusal did not name create_groups: ${JSON.stringify(gina.emitted)}`);

    // Somebody who may put her in one, which is not hers to refuse.
    clearAll();
    gina.clear();
    await alice.handlers["dm:group:create"]({
      accessToken: alice.accessToken,
      memberIds: [bob.serverUserId, gina.serverUserId],
    });
    const group = gina.received("dm:opened").at(-1) as { conversation_id: string; kind: string } | undefined;
    assert.ok(group?.kind === "group", "she was not told about the group she was put in");
    const conversationId = group.conversation_id;

    gina.clear();
    await gina.handlers["chat:send"]({ conversationId, accessToken: gina.accessToken, text: "hello from gina" });
    assert.equal(
      alice.received("chat:new").filter((m) => (m as { text?: string }).text === "hello from gina").length,
      1,
      "talking in a group she is in needed create_groups",
    );

    // Adding is how a group grows, so it asks for the same thing starting one does.
    const hank = await connectMember("Hank");
    gina.clear();
    await gina.handlers["dm:group:add"]({
      accessToken: gina.accessToken,
      conversationId,
      targetServerUserId: hank.serverUserId,
    });
    assert.ok(refusedFor(gina, "create_groups"), "added somebody without the permission");
    hank.clear();
    await hank.handlers["dm:list"]({ accessToken: hank.accessToken });
    const hanks = hank.received("dm:list")[0] as { items: { conversation_id: string }[] };
    assert.equal(hanks.items.some((c) => c.conversation_id === conversationId), false, "Hank ended up in the group");
  });
});

describe("conversations an older build hid", () => {
  /** What this member's sidebar would show right now. */
  async function listFor(who: Participant): Promise<string[]> {
    who.clear();
    await who.handlers["dm:list"]({ accessToken: who.accessToken });
    const list = who.received("dm:list")[0] as { items: { conversation_id: string }[] };
    return list.items.map((i) => i.conversation_id);
  }

  /** What a build before GRYT-1379 wrote when somebody hid a conversation. */
  function writeHiddenAt(conversationId: string, serverUserId: string): void {
    getSqliteDb()
      .prepare(`UPDATE conversation_members SET hidden_at = ? WHERE conversation_id = ? AND server_user_id = ?`)
      .run(new Date().toISOString(), conversationId, serverUserId);
  }

  it("no longer takes dm:setHidden", async () => {
    // Hiding is the client's own now, per device. An older client emitting this
    // gets no answer, which is the accepted cost of the server letting go.
    assert.equal(alice.handlers["dm:setHidden"], undefined);
  });

  it("lists one that still carries hidden_at", async () => {
    // The list stopped filtering on the column, so a row an older build hid is
    // sent again and the client decides whether to draw it.
    const conversationId = await openDm(alice, bob);
    writeHiddenAt(conversationId, alice.serverUserId);

    assert.equal((await listFor(alice)).includes(conversationId), true, "still filtered out of the list");
  });

  it("clears the column once, and leaves the marker behind", async () => {
    const conversationId = await openDm(alice, bob);
    writeHiddenAt(conversationId, alice.serverUserId);

    const db = getSqliteDb();
    db.prepare(`DELETE FROM schema_meta WHERE key = ?`).run(HIDDEN_CONVERSATIONS_KEY);
    clearHiddenConversations(db);

    const row = db
      .prepare(`SELECT hidden_at FROM conversation_members WHERE conversation_id = ? AND server_user_id = ?`)
      .get(conversationId, alice.serverUserId) as { hidden_at: string | null } | undefined;
    assert.equal(row?.hidden_at, null, "the migration left a hidden_at behind");

    // Stamped, so it never runs again — and a rollback to an older build finds
    // the column still there rather than a missing one.
    writeHiddenAt(conversationId, alice.serverUserId);
    clearHiddenConversations(db);
    const again = db
      .prepare(`SELECT hidden_at FROM conversation_members WHERE conversation_id = ? AND server_user_id = ?`)
      .get(conversationId, alice.serverUserId) as { hidden_at: string | null } | undefined;
    assert.notEqual(again?.hidden_at, null, "the one-shot ran a second time");
  });
});

describe("group conversations", () => {
  async function listFor(who: Participant): Promise<{ conversation_id: string; kind: string; members: { nickname: string }[]; name: string | null; icon_file_id: string | null }[]> {
    who.clear();
    await who.handlers["dm:list"]({ accessToken: who.accessToken });
    const list = who.received("dm:list")[0] as { items: { conversation_id: string; kind: string; members: { nickname: string }[]; name: string | null; icon_file_id: string | null }[] };
    return list.items;
  }

  async function makeGroup(): Promise<string> {
    clearAll();
    await alice.handlers["dm:group:create"]({
      accessToken: alice.accessToken,
      memberIds: [bob.serverUserId, mallory.serverUserId],
    });
    const opened = alice.received("dm:opened").at(-1) as { conversation_id?: string } | undefined;
    assert.ok(opened?.conversation_id, `no group came back: ${JSON.stringify(alice.emitted)}`);
    return opened.conversation_id;
  }

  it("takes three people and tells all of them", async () => {
    const conversationId = await makeGroup();

    for (const who of [alice, bob, mallory]) {
      const view = (await listFor(who)).find((c) => c.conversation_id === conversationId);
      assert.ok(view, `${who.serverUserId} cannot see the group`);
      assert.equal(view.kind, "group");
      assert.equal(view.members.length, 2, "each of them sees the other two");
    }
  });

  it("does not swallow the one-to-one those people already had", async () => {
    // Adding somebody to a pair would make its history readable by a third
    // person, so a group is a new conversation and the pair is left alone.
    const pairId = await openDm(alice, bob);
    await alice.handlers["chat:send"]({ conversationId: pairId, accessToken: alice.accessToken, text: "just us" });

    const groupId = await makeGroup();
    assert.notEqual(groupId, pairId);

    const forAlice = await listFor(alice);
    assert.ok(forAlice.some((c) => c.conversation_id === pairId), "the pair conversation went missing");
    assert.ok(forAlice.some((c) => c.conversation_id === groupId));

    clearAll();
    await alice.handlers["chat:fetch"]({ conversationId: pairId });
    const history = alice.received("chat:history")[0] as { items: { text: string }[] } | undefined;
    assert.ok(history?.items.some((m) => m.text === "just us"), "the pair history was lost");

    // And the third person cannot reach it.
    clearAll();
    await mallory.handlers["chat:fetch"]({ conversationId: pairId });
    assert.equal(mallory.received("chat:history").length, 0, "a group member could read the pair history");
  });

  it("delivers to everybody in it and nobody outside it", async () => {
    const conversationId = await makeGroup();
    const outsider = await connectMember("Outsider");
    clearAll();
    outsider.clear();

    await alice.handlers["chat:send"]({ conversationId, accessToken: alice.accessToken, text: "all three" });

    const got = (p: Participant) =>
      p.received("chat:new").filter((m) => (m as { text?: string }).text === "all three").length;
    assert.equal(got(alice), 1);
    assert.equal(got(bob), 1);
    assert.equal(got(mallory), 1);
    assert.equal(got(outsider), 0, "somebody outside the group received it");
  });

  it("lets anybody in it add somebody, and the new person sees it", async () => {
    const conversationId = await makeGroup();
    const dave = await connectMember("Dave");

    // Bob, not Alice. There is no owner; anybody in the group may add.
    await bob.handlers["dm:group:add"]({
      accessToken: bob.accessToken,
      conversationId,
      targetServerUserId: dave.serverUserId,
    });

    assert.ok(
      (await listFor(dave)).some((c) => c.conversation_id === conversationId),
      "the person added cannot see the group",
    );
  });

  it("stops delivering once you leave", async () => {
    const conversationId = await makeGroup();

    await mallory.handlers["dm:group:leave"]({ accessToken: mallory.accessToken, conversationId });
    assert.equal(
      (await listFor(mallory)).some((c) => c.conversation_id === conversationId),
      false,
      "still listed after leaving",
    );

    clearAll();
    await alice.handlers["chat:send"]({ conversationId, accessToken: alice.accessToken, text: "after she left" });
    assert.equal(
      mallory.received("chat:new").filter((m) => (m as { text?: string }).text === "after she left").length,
      0,
      "a message reached somebody who had left",
    );
    // Leaving is not hiding: it does not come back.
    assert.equal((await listFor(mallory)).some((c) => c.conversation_id === conversationId), false);
  });

  it("refuses a group with fewer than two other people", async () => {
    clearAll();
    await alice.handlers["dm:group:create"]({
      accessToken: alice.accessToken,
      memberIds: [bob.serverUserId],
    });
    assert.equal(alice.received("dm:opened").length, 0, "made a two-person group");
    assert.ok(alice.received("dm:error").length > 0);
  });

  it("refuses somebody who is not in it", async () => {
    const conversationId = await makeGroup();
    const outsider = await connectMember("Nosy");
    outsider.clear();

    await outsider.handlers["dm:group:add"]({
      accessToken: outsider.accessToken,
      conversationId,
      targetServerUserId: outsider.serverUserId,
    });
    assert.ok(outsider.received("dm:error").length > 0, "an outsider added themselves");
    assert.equal((await listFor(outsider)).some((c) => c.conversation_id === conversationId), false);
  });

  async function uploadedBy(who: Participant): Promise<string> {
    const fileId = `file_${Math.random().toString(36).slice(2)}`;
    await insertFile({
      file_id: fileId, s3_key: `avatars/${fileId}.avif`, mime: "image/avif", size: 1, width: 1, height: 1,
      thumbnail_key: null, original_name: null, uploaded_by_server_user_id: who.serverUserId,
    });
    return fileId;
  }

  it("can be given a picture, and clearing it goes back to the drawn one", async () => {
    const conversationId = await makeGroup();
    const picture = await uploadedBy(alice);

    await alice.handlers["dm:group:update"]({
      accessToken: alice.accessToken,
      conversationId,
      iconFileId: picture,
    });
    let view = (await listFor(bob)).find((c) => c.conversation_id === conversationId) as
      | { icon_file_id?: string | null }
      | undefined;
    assert.equal(view?.icon_file_id, picture, "the upload did not reach the other members");

    await alice.handlers["dm:group:update"]({
      accessToken: alice.accessToken,
      conversationId,
      iconFileId: null,
    });
    view = (await listFor(bob)).find((c) => c.conversation_id === conversationId) as
      | { icon_file_id?: string | null }
      | undefined;
    // Null is "draw it from the name", not "no picture" — the clients render
    // the generated one, so nothing needs storing for it.
    assert.equal(view?.icon_file_id, null);
  });

  it("refuses a picture the member could not read, which would publish it (GRYT-921)", async () => {
    const conversationId = await makeGroup();
    const somebodyElses = await uploadedBy(await connectMember("Stranger"));

    clearAll();
    await alice.handlers["dm:group:update"]({ accessToken: alice.accessToken, conversationId, iconFileId: somebodyElses });
    assert.deepEqual(alice.received("dm:error").at(-1), { error: "unknown_file", message: "That picture is not available" });

    await alice.handlers["dm:group:create"]({
      accessToken: alice.accessToken,
      memberIds: [bob.serverUserId, mallory.serverUserId],
      iconFileId: somebodyElses,
    });
    assert.equal(alice.received("dm:opened").length, 0, "the group was made anyway");
    const view = (await listFor(bob)).find((c) => c.conversation_id === conversationId);
    assert.equal(view?.icon_file_id ?? null, null);
  });

  it("can be named, and the name reaches everybody", async () => {
    const conversationId = await makeGroup();

    await alice.handlers["dm:group:update"]({
      accessToken: alice.accessToken,
      conversationId,
      name: "  Weekend plans  ",
    });

    for (const who of [alice, bob, mallory]) {
      const view = (await listFor(who)).find((c) => c.conversation_id === conversationId);
      assert.equal(view?.name, "Weekend plans", `${who.serverUserId} did not get the name`);
    }
  });

  it("takes you out of its call when you leave", async () => {
    const conversationId = await makeGroup();
    const seat = world.clientsInfo[mallory.clientId];
    Object.assign(seat, { hasJoinedChannel: true, voiceChannelId: conversationId, streamID: "stream-mallory" });

    await mallory.handlers["dm:group:leave"]({ accessToken: mallory.accessToken, conversationId });

    assert.equal(mallory.received("voice:room:leave").length, 1);
    assert.equal(seat.hasJoinedChannel, false);
    assert.equal(seat.voiceChannelId, "");
  });

  it("refuses leaving a one-to-one, which is what hiding is for", async () => {
    const pairId = await openDm(alice, bob);
    clearAll();

    await alice.handlers["dm:group:leave"]({ accessToken: alice.accessToken, conversationId: pairId });

    assert.ok(alice.received("dm:error").length > 0);
    assert.ok((await listFor(alice)).some((c) => c.conversation_id === pairId), "the pair conversation was left");
  });

  describe("changing one", () => {
    let conversationId: string;
    const nameOf = async () => (await listFor(alice)).find((c) => c.conversation_id === conversationId)?.name;

    it("refuses a name that isn't text instead of clearing it", async () => {
      conversationId = await makeGroup();
      await alice.handlers["dm:group:update"]({ accessToken: alice.accessToken, conversationId, name: "Kept" });
      clearAll();
      await alice.handlers["dm:group:update"]({ accessToken: alice.accessToken, conversationId, name: 42 as unknown as string });

      assert.equal((alice.received("dm:error")[0] as { error?: string } | undefined)?.error, "invalid_payload");
      assert.equal(await nameOf(), "Kept");
    });

    it("adds nobody while direct messages are off", async () => {
      const newcomer = await connectMember("Newcomer");
      await updateServerConfig({ allowDms: false });
      clearAll();
      await bob.handlers["dm:group:add"]({ accessToken: bob.accessToken, conversationId, targetServerUserId: newcomer.serverUserId });
      await updateServerConfig({ allowDms: true });

      assert.equal((bob.received("dm:error")[0] as { error?: string } | undefined)?.error, "dms_disabled");
      assert.equal((await listFor(newcomer)).some((c) => c.conversation_id === conversationId), false);
    });

    it("stops a member renaming it in a loop, which reaches every member each time", async () => {
      clearAll();
      for (let i = 0; i < 15; i++) {
        await bob.handlers["dm:group:update"]({ accessToken: bob.accessToken, conversationId, name: `Name ${i}` });
      }

      assert.ok(bob.received("dm:error").some((e) => (e as { error?: string }).error === "rate_limited"));
      assert.equal(await nameOf(), "Name 9", "only the first ten in a burst go through");
    });
  });
});

/** An envelope the server cannot read, and the two shapes that would put a copy
    in the clear beside it. */
describe("a sealed direct message", () => {
  const envelope = JSON.stringify({
    type: "gryt-sealed-message",
    version: 1,
    sender: "c2VuZGVy",
    iv: "aXY",
    body: "Ym9keQ",
    keys: {},
  });

  it("is stored whole and comes back whole", async () => {
    const conversationId = await openDm(alice, bob);
    clearAll();

    await alice.handlers["chat:send"]({
      conversationId,
      accessToken: alice.accessToken,
      sealed: envelope,
    });

    const [posted] = alice.received("chat:new") as { sealed?: string; text?: string | null }[];
    assert.equal(posted?.sealed, envelope,
      "the envelope has to survive byte for byte; a recipient verifies a tag over it");
    assert.equal(posted?.text ?? null, null,
      "a sealed message must not also carry text, or the plaintext was stored after all");
  });

  it("reaches the other person", async () => {
    const conversationId = await openDm(alice, bob);
    clearAll();

    await alice.handlers["chat:send"]({
      conversationId,
      accessToken: alice.accessToken,
      sealed: envelope,
    });

    const [seen] = bob.received("chat:new") as { sealed?: string }[];
    assert.equal(seen?.sealed, envelope, "an encrypted message still has to be delivered");
  });

  it("is still there after a reload", async () => {
    const conversationId = await openDm(alice, bob);
    clearAll();

    await alice.handlers["chat:send"]({
      conversationId,
      accessToken: alice.accessToken,
      sealed: envelope,
    });

    /* Two layers hand back copies that never touched the column, so a
       `rowToMessage` dropping `sealed` passes every handler assertion. */
    const { listMessages } = await import("../../db/sqlite/messages");
    const stored = await listMessages(conversationId, 50);

    assert.ok(
      stored.some((m) => m.sealed === envelope),
      `the envelope did not survive storage: ${JSON.stringify(stored)}`,
    );
    assert.ok(
      stored.every((m) => m.sealed !== envelope || m.text === null),
      "a sealed row must have no text beside it",
    );
  });

  it("can't be edited, which would store the new text in the clear beside it", async () => {
    const conversationId = await openDm(alice, bob);
    clearAll();
    await alice.handlers["chat:send"]({ conversationId, accessToken: alice.accessToken, sealed: envelope });
    const [posted] = alice.received("chat:new") as { message_id: string }[];
    clearAll();

    await alice.handlers["chat:edit"]({ conversationId, messageId: posted.message_id, accessToken: alice.accessToken, text: "now in the clear" });

    assert.equal((alice.received("chat:error")[0] as { error?: string } | undefined)?.error, "sealed_not_editable");
    const { getMessageById } = await import("../../db/sqlite/messages");
    assert.equal((await getMessageById(conversationId, posted.message_id))?.text ?? null, null);
  });

  it("refuses a message that is sealed and in the clear at once", async () => {
    const conversationId = await openDm(alice, bob);
    clearAll();

    await alice.handlers["chat:send"]({
      conversationId,
      accessToken: alice.accessToken,
      sealed: envelope,
      text: "and here it is in plaintext",
    });

    assert.equal(alice.received("chat:new").length, 0,
      "whichever half the server kept, the other one was already written down");
    assert.ok(alice.received("chat:error").length > 0, "and it has to say so");
  });

  it("refuses one on a channel", async () => {
    const { upsertServerChannel } = await import("../../db/sqlite/channels");
    await upsertServerChannel({ channelId: "sealed-test", name: "Sealed test", type: "text" });
    resetChannelIdCache();
    clearAll();

    await alice.handlers["chat:send"]({
      conversationId: "sealed-test",
      accessToken: alice.accessToken,
      sealed: envelope,
    });

    const errors = alice.received("chat:error") as { error?: string }[];
    assert.ok(
      errors.some((e) => e?.error === "sealed_not_allowed"),
      `a channel has no set of keys to seal to; got ${JSON.stringify(errors)}`,
    );
    assert.equal(alice.received("chat:new").length, 0);
  });

  it("refuses one that is too large", async () => {
    const conversationId = await openDm(alice, bob);
    clearAll();

    // Over 64 kB and still a plausible envelope. The cap is because a field
    // nobody parses is a place to park data.
    await alice.handlers["chat:send"]({
      conversationId,
      accessToken: alice.accessToken,
      sealed: "a".repeat(70_000),
    });

    assert.equal(alice.received("chat:new").length, 0);
    assert.ok(alice.received("chat:error").length > 0);
  });
});

describe("asking for the other person's copy", () => {
  it("reaches the other member and nobody else, and only from inside the conversation", async () => {
    const conversationId = await openDm(alice, bob);
    clearAll();
    const reply = await new Promise<{ ok: boolean }>((resolve) =>
      void alice.handlers["dm:history:ask"]({ accessToken: alice.accessToken, conversationId }, resolve));
    assert.equal(reply.ok, true);
    assert.deepEqual(bob.received("dm:history:asked"), [{ conversationId, from: alice.serverUserId }]);
    assert.deepEqual(mallory.received("dm:history:asked"), []);
    assert.deepEqual(alice.received("dm:history:asked"), [], "the asker isn't asked");

    clearAll();
    const outsider = await new Promise<{ ok: boolean }>((resolve) =>
      void mallory.handlers["dm:history:ask"]({ accessToken: mallory.accessToken, conversationId }, resolve));
    assert.equal(outsider.ok, false);
    assert.deepEqual(bob.received("dm:history:asked"), [], "somebody outside the conversation can't ask");
  });
});

describe("asking your own other devices for a DM's history", () => {
  it("reaches your other devices only, not the other person and not the asking device", async () => {
    const conversationId = await openDm(alice, bob);
    const phone = await connectMember("Alice", alice.grytUserId);
    clearAll();
    phone.clear();
    const reply = await new Promise<{ ok: boolean }>((resolve) =>
      void alice.handlers["dm:history:ask"]({ accessToken: alice.accessToken, conversationId, own: true }, resolve));
    assert.equal(reply.ok, true);
    assert.deepEqual(phone.received("dm:history:asked"), [{ conversationId, from: alice.serverUserId }]);
    assert.deepEqual(alice.received("dm:history:asked"), [], "the asking device isn't asked");
    assert.deepEqual(bob.received("dm:history:asked"), [], "the other person isn't asked");
  });
});

describe("a conversation's theme", () => {
  const ocean = { id: "ocean", sent: { kind: "gradient", from: "#1D4ED8", to: "#0369a1" }, received: "#dbeafe", background: { kind: "none" } };

  function themeIn(who: Participant, conversationId: string): unknown {
    const views = who.received("dm:opened") as { conversation_id: string; theme?: unknown }[];
    return views.filter((v) => v.conversation_id === conversationId).at(-1)?.theme;
  }

  it("reaches every member's devices, normalised, and null clears it", async () => {
    const pairId = await openDm(alice, bob);
    const phone = await connectMember("Bob", bob.grytUserId);
    await alice.handlers["chat:send"]({ accessToken: alice.accessToken, conversationId: pairId, text: "hi" });
    clearAll();

    await bob.handlers["dm:theme:set"]({ accessToken: bob.accessToken, conversationId: pairId, theme: ocean });
    const stored = { ...ocean, sent: { kind: "gradient", from: "#1d4ed8", to: "#0369a1" } };
    for (const who of [alice, bob, phone]) assert.deepEqual(themeIn(who, pairId), stored);
    assert.equal(mallory.received("dm:opened").length, 0);

    await alice.handlers["dm:theme:set"]({ accessToken: alice.accessToken, conversationId: pairId, theme: null });
    assert.equal(themeIn(bob, pairId), null);
  });

  it("says who changed it, on every device, with one line per real change", async () => {
    const pairId = await openDm(alice, bob);
    const phone = await connectMember("Bob", bob.grytUserId);
    clearAll();
    const set = (who: Participant, theme: unknown) => who.handlers["dm:theme:set"]({ accessToken: who.accessToken, conversationId: pairId, theme });
    const lines = (who: Participant) => (who.received("chat:new") as { conversation_id: string; sender_server_id: string; text: string }[])
      .filter((m) => m.conversation_id === pairId && m.sender_server_id === "system").map((m) => m.text);
    const changedBy = (who: Participant) => (who.received("dm:opened") as { conversation_id: string; theme_changed_by: string | null; theme_changed_at: string | null }[])
      .filter((v) => v.conversation_id === pairId).at(-1);

    await set(bob, ocean);
    await set(bob, ocean);
    for (const who of [alice, bob, phone]) {
      assert.equal(changedBy(who)?.theme_changed_by, bob.serverUserId);
      assert.ok(changedBy(who)?.theme_changed_at);
      assert.deepEqual(lines(who), [`[@Bob](mention:${bob.serverUserId}) changed the theme`]);
    }
    await set(alice, null);
    assert.equal(changedBy(phone)?.theme_changed_by, alice.serverUserId);
    assert.equal(lines(bob).at(-1), `[@Alice](mention:${alice.serverUserId}) removed the theme`);
  });

  it("is in the history the next person to open the DM gets", async () => {
    const pairId = await openDm(alice, bob);
    const history = async () => {
      clearAll();
      await bob.handlers["chat:fetch"]({ conversationId: pairId });
      return (bob.received("chat:history").at(-1) as { items: { text: string }[] }).items.map((m) => m.text);
    };
    await alice.handlers["chat:send"]({ accessToken: alice.accessToken, conversationId: pairId, text: "hi" });
    const before = await history();
    await alice.handlers["dm:theme:set"]({ accessToken: alice.accessToken, conversationId: pairId, theme: ocean });
    assert.deepEqual(await history(), [...before, `[@Alice](mention:${alice.serverUserId}) changed the theme`]);
  });

  it("refuses a bad shape, an outsider, and a peer who isn't taking messages", async () => {
    const pairId = await openDm(alice, bob);
    clearAll();
    const set = (who: Participant, theme: unknown) =>
      who.handlers["dm:theme:set"]({ accessToken: who.accessToken, conversationId: pairId, theme });

    await set(alice, { ...ocean, received: "blue" });
    await set(alice, { ...ocean, background: { kind: "picture", file: "f1" } });
    await set(alice, { ...ocean, sent: { ...ocean.sent, pad: "x".repeat(1100) } });
    await set(alice, { ...ocean, accentColor: "#ff0000" });
    await set(mallory, ocean);
    assert.deepEqual(alice.received("dm:error").map((e) => (e as { error: string }).error), ["invalid_theme", "invalid_theme", "invalid_theme", "invalid_theme"]);
    assert.deepEqual(mallory.received("dm:error"), [{ error: "not_found", message: "No such conversation" }]);

    await setContactPrefs(bob.grytUserId, { messages: "nobody", calls: "friends" });
    try {
      await set(alice, ocean);
      assert.deepEqual(alice.received("dm:error").at(-1), CONTACT_REFUSALS.messages);
    } finally {
      await setContactPrefs(bob.grytUserId, { messages: "everyone", calls: "friends" });
    }
    assert.equal(alice.received("dm:opened").length, 0, "a refused theme was stored");
  });
});
