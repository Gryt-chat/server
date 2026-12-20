import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";

import { calculateJwkThumbprint, exportJWK, generateKeyPair, SignJWT } from "jose";

import { getSqliteDb, initSqlite } from "../../db/sqlite/connection";
import { createServerInvite } from "../../db/sqlite/invites";
import { createRoleDefinition } from "../../db/sqlite/roleDefinitions";
import { createServerConfigIfNotExists, listMemberRoles } from "../../db/sqlite/servers";
import type { Clients } from "../../types";
import { registerJoinHandlers } from "./join";
import type { HandlerContext } from "./types";

const HOST = "invite-case.test:5001";
const clientsInfo: Clients = {};
const room = { emit() {} };
const io = { sockets: { sockets: new Map() }, to: () => room, emit() {} };

interface Payload { nonce: string; serverHost: string; serverKey: string; serverUserId?: string; error?: string }

async function joinWithInvite(inviteCode: string) {
  const id = "sock-1";
  const received: { event: string; payload: Payload }[] = [];
  const socket = {
    id,
    rooms: new Set([id]),
    handshake: { headers: { host: HOST }, address: "127.0.0.1", auth: {} },
    emit: (event: string, payload?: object) => received.push({ event, payload: JSON.parse(JSON.stringify(payload ?? null)) }),
    join() {}, leave() {}, to: () => room, disconnect() {},
  };
  clientsInfo[id] = { serverUserId: `temp_${id}`, nickname: "User" } as Clients[string];
  const ctx: HandlerContext = {
    io, socket, clientId: id, serverId: "invite-case-test", clientsInfo, sfuClient: null,
    getClientIp: () => "127.0.0.1", clientAddressIsOwn: () => true,
  } as never;
  const handlers = registerJoinHandlers(ctx);

  await handlers["server:join"]({ nickname: "Guest", inviteCode });
  const challenge = received.find((d) => d.event === "server:challenge")?.payload;
  assert.ok(challenge, JSON.stringify(received));

  const { privateKey, publicKey } = await generateKeyPair("ES256", { extractable: true });
  const jwk = await exportJWK(publicKey);
  const sub = `key:${await calculateJwkThumbprint(jwk, "sha256")}`;
  const certificate = await new SignJWT({ jwk })
    .setProtectedHeader({ alg: "ES256" }).setIssuer("gryt:self").setSubject(sub)
    .setIssuedAt().setExpirationTime("24h").sign(privateKey);
  const assertion = await new SignJWT({ nonce: challenge.nonce, server_key: challenge.serverKey })
    .setProtectedHeader({ alg: "ES256" }).setSubject(sub).setAudience(challenge.serverHost)
    .setIssuedAt().setExpirationTime("60s").sign(privateKey);

  await handlers["server:verify"]({ certificate, assertion });
  return { sub, reply: received.find((d) => d.event === "server:joined" || d.event === "server:error")! };
}

let dir: string;

before(async () => {
  dir = mkdtempSync(join(tmpdir(), "gryt-invite-case-"));
  process.env.DATA_DIR = dir;
  process.env.GRYT_IDENTITY_TIERS = "local";
  await initSqlite();
  await createServerConfigIfNotExists();
  getSqliteDb().prepare(`UPDATE server_config SET join_policy = 'invite', owner_gryt_user_id = 'someone-else'`).run();
});

after(() => {
  delete process.env.DATA_DIR;
  delete process.env.GRYT_IDENTITY_TIERS;
  rmSync(dir, { recursive: true, force: true });
});

describe("an invite typed in another case", () => {
  it("records the stored code and grants the invite's role", async () => {
    await createRoleDefinition("helper", { name: "Helper", color: null, rank: 20, permissions: ["send_messages"], grantableByInvite: true });
    await createServerInvite(null, { maxUses: 5, customCode: "c-helper", grantedRole: { roleId: "helper", rank: 20 } });

    const { sub, reply } = await joinWithInvite("C-Helper");
    assert.equal(reply.event, "server:joined", JSON.stringify(reply.payload));

    const row = getSqliteDb().prepare(`SELECT server_user_id, joined_with_invite_code FROM users WHERE gryt_user_id = ?`).get(sub) as { server_user_id: string; joined_with_invite_code: string };
    assert.equal(row.joined_with_invite_code, "c-helper");
    assert.ok((await listMemberRoles(row.server_user_id)).includes("helper"));
  });
});
