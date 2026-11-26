// Agent identity (the DIBS lesson): an agent IS its key. Ids derive from the public key,
// never from a role name, a PID or a delivery receipt, so nothing can impersonate a peer.
import { generateKeyPairSync, createPrivateKey, createPublicKey, sign, verify, KeyObject } from "node:crypto";
import { readFileSync, writeFileSync, existsSync, mkdirSync, chmodSync } from "node:fs";
import { dirname } from "node:path";
import { sha256 } from "./ledger/canonical.js";

export interface Identity {
  id: string;
  publicKey: string; // base64 SPKI DER
  sign(message: string): string;
}

export function fingerprint(publicKeyB64: string, prefix = "agt"): string {
  return `${prefix}_${sha256(Buffer.from(publicKeyB64, "base64")).slice(0, 12)}`;
}

function fromPrivate(priv: KeyObject, prefix: string): Identity {
  const publicKey = createPublicKey(priv).export({ type: "spki", format: "der" }).toString("base64");
  return {
    id: fingerprint(publicKey, prefix),
    publicKey,
    sign: (message) => sign(null, Buffer.from(message), priv).toString("base64"),
  };
}

export function newIdentity(prefix = "agt"): Identity {
  const { privateKey } = generateKeyPairSync("ed25519");
  return fromPrivate(privateKey, prefix);
}

/** The instance root key persists on disk (0600); it signs system and human events. */
export function loadOrCreateRoot(path: string): Identity {
  if (existsSync(path)) {
    return fromPrivate(createPrivateKey(readFileSync(path, "utf8")), "root");
  }
  mkdirSync(dirname(path), { recursive: true });
  const { privateKey } = generateKeyPairSync("ed25519");
  writeFileSync(path, privateKey.export({ type: "pkcs8", format: "pem" }) as string, { mode: 0o600 });
  chmodSync(path, 0o600);
  return fromPrivate(privateKey, "root");
}

export function verifySignature(publicKeyB64: string, message: string, signatureB64: string): boolean {
  try {
    const key = createPublicKey({ key: Buffer.from(publicKeyB64, "base64"), format: "der", type: "spki" });
    return verify(null, Buffer.from(message), key, Buffer.from(signatureB64, "base64"));
  } catch {
    return false;
  }
}
