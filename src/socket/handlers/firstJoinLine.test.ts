import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";

import { calculateJwkThumbprint, exportJWK, generateKeyPair, SignJWT } from "jose";

import { getSqliteDb, initSqlite } from "../../db/sqlite/connection";
import { createServerConfigIfNotExists } from "../../db/sqlite/servers";
import type { Clients } from "../../types";
import { registerJoinHandlers } from "./join";
import type { HandlerContext } from "./types";

const HOST = "first-join.test:5001";
const clientsInfo: Clients = {};
const room = { emit() {} };
const io = { sockets: { sockets: new Map() }, to: () => room, emit() {} };

interface Payload { nonce: string; serverHost: string; serverKey: string; serverUserId?: string; error?: string }

async function joinWithInvite(inviteCode?: string) {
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
    io, socket, clientId: id, serverId: "first-join-test", clientsInfo, sfuClient: null,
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
  dir = mkdtempSync(join(tmpdir(), "gryt-first-join-"));
  process.env.DATA_DIR = dir;
  process.env.GRYT_IDENTITY_TIERS = "local";
  await initSqlite();
  await createServerConfigIfNotExists();
});

after(() => {
  delete process.env.DATA_DIR;
  delete process.env.GRYT_IDENTITY_TIERS;
  rmSync(dir, { recursive: true, force: true });
});

describe("the first join on a fresh server", () => {
  it("posts its joined line once the default channels exist", async () => {
    const { reply } = await joinWithInvite();
    assert.equal(reply.event, "server:joined", JSON.stringify(reply.payload));
    await new Promise((resolve) => setTimeout(resolve, 50));
    const lines = getSqliteDb().prepare(`SELECT conversation_id, text FROM messages WHERE sender_server_id = 'system'`).all() as { conversation_id: string; text: string }[];
    assert.equal(lines.length, 1, JSON.stringify(lines));
  });
});
