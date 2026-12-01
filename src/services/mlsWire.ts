import { createHash, createHmac, timingSafeEqual } from "crypto";

import type { Signature } from "ts-mls/dist/src/crypto/signature";
import type { KeyPackage } from "ts-mls/dist/src/keyPackage";
import type { MLSMessage } from "ts-mls/dist/src/message";

import { readDeviceCertificate, verifyEd25519 } from "./mlsDeviceCertificate";

/**
 * The few MLS header fields the delivery service reads (GRYT-1500). Decoding only:
 * nothing here holds a key, checks a signature or opens a ciphertext.
 */

/* Through the package's exports map, which only these subpaths get past. The index
   would pull in the noble provider the server has no use for. */

/* eslint-disable @typescript-eslint/no-require-imports */
const { decodeMlsMessage } = require("ts-mls/message.js") as typeof import("ts-mls/dist/src/message");
const { makeKeyPackageRef, verifyKeyPackage } = require("ts-mls/keyPackage.js") as typeof import("ts-mls/dist/src/keyPackage");
const { ratchetTreeFromExtension } = require("ts-mls/groupInfo.js") as typeof import("ts-mls/dist/src/groupInfo");
/* eslint-enable @typescript-eslint/no-require-imports */

/** Suite 1, the only one Gryt uses (decision 1 in docs/mls-design.md). */
export const MLS_CIPHERSUITE = "MLS_128_DHKEMX25519_AES128GCM_SHA256_Ed25519";
export const MLS_CIPHERSUITE_ID = 1;

/** In seconds. @gryt/crypto writes exactly this, starting an hour back (GRYT-1510). */
export const MLS_KEY_PACKAGE_LIFETIME = 30 * 24 * 60 * 60;

/* ts-mls's default, 0 to 2^63-1, which @gryt/crypto 0.6.0 and older write. Taken for now
   and kept 30 days from upload, since nothing makes the new ones yet. */
const LEGACY_NOT_AFTER = BigInt("9223372036854775807");

/** `serverTime` (seconds) comes with a lifetime refusal, so a device with a fast clock can retry. */
export type WireRefusal = { error: string; message: string; serverTime?: number };

const refuse = (error: string, message: string): { ok: false } & WireRefusal => ({ ok: false, error, message });

/** Socket.io hands binary over as a Buffer, and some clients send an ArrayBuffer. */
export function asBytes(value: unknown): Uint8Array | null {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  return null;
}

/* The whole input or nothing: trailing bytes would be stored and fanned out
   without anybody having looked at them. */
function decodeWhole(bytes: Uint8Array): MLSMessage | null {
  try {
    const decoded = decodeMlsMessage(bytes, 0);
    if (!decoded || decoded[1] !== bytes.length || decoded[0].version !== "mls10") return null;
    return decoded[0];
  } catch {
    return null;
  }
}

const sha256: Parameters<typeof makeKeyPackageRef>[1] = {
  digest: async (data) => new Uint8Array(createHash("sha256").update(data).digest()),
  mac: async (key, data) => new Uint8Array(createHmac("sha256", key).update(data).digest()),
  verifyMac: async (key, mac, data) => {
    const want = createHmac("sha256", key).update(data).digest();
    return want.length === mac.length && timingSafeEqual(want, mac);
  },
};

/* Verifying only. ts-mls wants the whole interface, and the server never signs. */
const ed25519: Signature = {
  verify: async (publicKey, message, signature) => verifyEd25519(publicKey, message, signature),
  sign: async () => {
    throw new Error("the server doesn't sign MLS messages");
  },
  keygen: async () => {
    throw new Error("the server doesn't make MLS keys");
  },
};

export async function keyPackageRef(kp: KeyPackage): Promise<string> {
  return Buffer.from(await makeKeyPackageRef(kp, sha256)).toString("hex");
}

/** Seconds since the epoch, from the leaf node's lifetime. Both ends are inside it. */
export interface KeyPackageLifetime {
  notBefore: number;
  notAfter: number;
}

/** Checked against the server's own clock, which is what claims are checked against too. */
export function checkKeyPackageLifetime(
  lifetime: { notBefore: bigint; notAfter: bigint },
  now = new Date(),
): ({ ok: true } & KeyPackageLifetime) | ({ ok: false } & WireRefusal) {
  const serverTime = Math.floor(now.getTime() / 1000);
  const { notBefore, notAfter } = lifetime;
  if (notBefore === BigInt(0) && notAfter === LEGACY_NOT_AFTER) {
    return { ok: true, notBefore: serverTime, notAfter: serverTime + MLS_KEY_PACKAGE_LIFETIME };
  }
  if (notAfter < notBefore || notAfter - notBefore > BigInt(MLS_KEY_PACKAGE_LIFETIME)) {
    return { ok: false, serverTime, error: "key_package_lifetime", message: "A KeyPackage can last 30 days at most." };
  }
  if (notAfter < BigInt(serverTime)) {
    return { ok: false, serverTime, error: "key_package_expired", message: "That KeyPackage has expired." };
  }
  if (notBefore > BigInt(serverTime)) {
    return { ok: false, serverTime, error: "key_package_not_yet_valid", message: "That KeyPackage isn't valid yet by this server's clock." };
  }
  return { ok: true, notBefore: Number(notBefore), notAfter: Number(notAfter) };
}

/**
 * What @gryt/crypto's `readMlsKeyPackage` checks, minus the scope: suite 1, a lifetime
 * of 30 days, signed by its leaf, and a device certificate for that same leaf key.
 */
export async function parseKeyPackage(
  bytes: Uint8Array,
  now = new Date(),
): Promise<({ ok: true; ref: string; deviceId: string } & KeyPackageLifetime) | ({ ok: false } & WireRefusal)> {
  const msg = decodeWhole(bytes);
  if (!msg || msg.wireformat !== "mls_key_package") return refuse("invalid_key_package", "That isn't an MLS KeyPackage.");
  const kp = msg.keyPackage;
  if (kp.cipherSuite !== MLS_CIPHERSUITE) {
    return refuse("unsupported_ciphersuite", `Only ${MLS_CIPHERSUITE} is accepted here.`);
  }
  // Integers before signatures: the cheap refusal first, and a device with a bad clock
  // hears about its clock rather than anything else.
  const lifetime = checkKeyPackageLifetime(kp.leafNode.lifetime, now);
  if (!lifetime.ok) return lifetime;
  if (!(await verifyKeyPackage(kp, ed25519))) {
    return refuse("invalid_key_package", "That KeyPackage isn't signed by its own leaf key.");
  }
  const credential = kp.leafNode.credential;
  const certificate = credential.credentialType === "basic" ? readDeviceCertificate(credential.identity) : null;
  if (!certificate) return refuse("invalid_device_certificate", "That KeyPackage doesn't carry a device certificate that checks out.");
  if (!Buffer.from(certificate.leafSignatureKey).equals(Buffer.from(kp.leafNode.signaturePublicKey))) {
    return refuse("invalid_device_certificate", "That KeyPackage's device certificate is for another leaf key.");
  }
  return {
    ok: true,
    ref: await keyPackageRef(kp),
    deviceId: certificate.deviceId,
    notBefore: lifetime.notBefore,
    notAfter: lifetime.notAfter,
  };
}

export interface ParsedHandshake {
  kind: "commit" | "proposal" | "application";
  groupId: string;
  epoch: number;
  /** Refs of the KeyPackages a commit or proposal adds by value. */
  addedRefs: string[];
  /** Proposals a commit names by reference; their Adds were checked on arrival. */
  referencedProposals: number;
  /** By-value proposals in a commit that aren't Adds: removes, updates and the rest. */
  otherProposals: number;
  /** An external commit's joining device, from the certificate in its path (GRYT-1859). */
  joinerDeviceId?: string;
  joinerPersonKey?: string;
}

/**
 * Commits and proposals as PublicMessage, so their Adds can be checked; application
 * messages as PrivateMessage, so nothing about them is readable (docs/mls-design.md §2).
 */
export async function parseGroupMessage(
  bytes: Uint8Array,
): Promise<({ ok: true } & ParsedHandshake) | ({ ok: false } & WireRefusal)> {
  const msg = decodeWhole(bytes);
  if (!msg) return refuse("invalid_message", "That isn't an MLS message.");

  if (msg.wireformat === "mls_private_message") {
    const pm = msg.privateMessage;
    if (pm.contentType !== "application") {
      return refuse("must_be_public", "Commits and proposals have to be sent as PublicMessage.");
    }
    return { ok: true, kind: "application", groupId: hex(pm.groupId), epoch: Number(pm.epoch), addedRefs: [], referencedProposals: 0, otherProposals: 0 };
  }

  if (msg.wireformat !== "mls_public_message") return refuse("invalid_message", "That isn't a group message.");
  const content = msg.publicMessage.content;
  const external = content.sender.senderType === "new_member_commit";
  if (content.sender.senderType !== "member" && !(external && content.contentType === "commit")) {
    return refuse("unsupported_sender", "Only a member of the group, or a device joining by itself, can send a commit here.");
  }
  const base = { groupId: hex(content.groupId), epoch: Number(content.epoch) };

  if (content.contentType === "proposal") {
    const p = content.proposal;
    const addedRefs = p.proposalType === "add" ? [await keyPackageRef(p.add.keyPackage)] : [];
    return { ok: true, kind: "proposal", ...base, addedRefs, referencedProposals: 0, otherProposals: addedRefs.length ? 0 : 1 };
  }
  if (content.contentType === "commit") {
    const addedRefs: string[] = [];
    let referencedProposals = 0;
    let otherProposals = 0;
    for (const entry of content.commit.proposals) {
      if (entry.proposalOrRefType === "reference") referencedProposals += 1;
      else if (entry.proposal.proposalType === "add") addedRefs.push(await keyPackageRef(entry.proposal.add.keyPackage));
      else otherProposals += 1;
    }
    if (!external) return { ok: true, kind: "commit", ...base, addedRefs, referencedProposals, otherProposals };
    // A device joining by itself brings only itself: its certificate says which device that is.
    const leaf = content.commit.path?.leafNode;
    const certificate = leaf?.credential.credentialType === "basic" ? readDeviceCertificate(leaf.credential.identity) : null;
    if (!leaf || !certificate || addedRefs.length > 0 || referencedProposals > 0) {
      return refuse("invalid_external_commit", "A device joining by itself has to bring its own certified leaf and nothing else.");
    }
    if (!Buffer.from(certificate.leafSignatureKey).equals(Buffer.from(leaf.signaturePublicKey))) {
      return refuse("invalid_device_certificate", "That joining device's certificate is for another leaf key.");
    }
    return {
      ok: true, kind: "commit", ...base, addedRefs, referencedProposals, otherProposals,
      joinerDeviceId: certificate.deviceId, joinerPersonKey: hex(certificate.personPublicKey),
    };
  }
  return refuse("must_be_private", "Application messages have to be sent as PrivateMessage.");
}

/** The group and epoch a GroupInfo is for. The signature is the joining client's to check. */
export function parseGroupInfo(bytes: Uint8Array): ({ ok: true; groupId: string; epoch: number }) | ({ ok: false } & WireRefusal) {
  const msg = decodeWhole(bytes);
  if (!msg || msg.wireformat !== "mls_group_info") return refuse("invalid_group_info", "That isn't an MLS GroupInfo.");
  const context = msg.groupInfo.groupContext;
  return { ok: true, groupId: hex(context.groupId), epoch: Number(context.epoch) };
}

/** The people (hex person keys) and devices with a leaf in a GroupInfo's tree. Null if it can't be read. */
export function groupInfoPeople(bytes: Uint8Array): { epoch: number; people: Set<string>; devices: Set<string> } | null {
  const msg = decodeWhole(bytes);
  if (!msg || msg.wireformat !== "mls_group_info") return null;
  try {
    const people = new Set<string>();
    const devices = new Set<string>();
    for (const node of ratchetTreeFromExtension(msg.groupInfo) ?? []) {
      if (node?.nodeType !== "leaf" || node.leaf.credential.credentialType !== "basic") continue;
      const certificate = readDeviceCertificate(node.leaf.credential.identity);
      if (certificate) {
        people.add(hex(certificate.personPublicKey));
        devices.add(certificate.deviceId);
      }
    }
    return { epoch: Number(msg.groupInfo.groupContext.epoch), people, devices };
  } catch {
    return null;
  }
}

/** Who a Welcome is for, as KeyPackage refs. */
export function parseWelcome(bytes: Uint8Array): { ok: true; recipients: string[] } | ({ ok: false } & WireRefusal) {
  const msg = decodeWhole(bytes);
  if (!msg || msg.wireformat !== "mls_welcome") return refuse("invalid_welcome", "That isn't an MLS Welcome.");
  if (msg.welcome.cipherSuite !== MLS_CIPHERSUITE) {
    return refuse("unsupported_ciphersuite", `Only ${MLS_CIPHERSUITE} is accepted here.`);
  }
  return { ok: true, recipients: msg.welcome.secrets.map((s) => hex(s.newMember)) };
}

export function hex(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("hex");
}
