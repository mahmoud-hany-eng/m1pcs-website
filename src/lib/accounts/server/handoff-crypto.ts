import "server-only";
/**
 * Sealing for the two-device signup handoff (PLAT-0023). The computer that started a signup keeps a PRIVATE key in its own HttpOnly cookie; only the matching PUBLIC key is in the database. The phone that
 * confirms the address seals its fresh session to that public key (an ephemeral X25519 key agreement, HKDF-SHA-256, AES-256-GCM), so what is stored is unreadable to the database, to logs and to anyone
 * who does not hold the computer's cookie. Nothing here is a session in the clear, and nothing here is ever sent to a browser script.
 */
import { createCipheriv, createDecipheriv, createPrivateKey, createPublicKey, diffieHellman, generateKeyPairSync, hkdfSync, randomBytes } from "node:crypto";

const PKCS8_PREFIX = Buffer.from("302e020100300506032b656e04220420", "hex");
const SPKI_PREFIX = Buffer.from("302a300506032b656e032100", "hex");
const INFO = Buffer.from("m1-signup-handoff-v1", "utf8");

export interface HandoffKeys {
  /** base64url of the 32 raw bytes: goes to the database. */
  publicKey: string;
  /** base64url of the 32 raw bytes: stays in the computer's HttpOnly cookie. */
  privateKey: string;
}

export function newHandoffKeys(): HandoffKeys {
  const { privateKey, publicKey } = generateKeyPairSync("x25519");
  const rawPrivate = (privateKey.export({ format: "der", type: "pkcs8" }) as Buffer).subarray(PKCS8_PREFIX.length);
  const rawPublic = (publicKey.export({ format: "der", type: "spki" }) as Buffer).subarray(SPKI_PREFIX.length);
  return { publicKey: rawPublic.toString("base64url"), privateKey: rawPrivate.toString("base64url") };
}

const publicFrom = (raw: Buffer) => createPublicKey({ key: Buffer.concat([SPKI_PREFIX, raw]), format: "der", type: "spki" });
const privateFrom = (raw: Buffer) => createPrivateKey({ key: Buffer.concat([PKCS8_PREFIX, raw]), format: "der", type: "pkcs8" });

export interface SealedSession {
  a: string;
  r: string;
}

export function sealSession(recipientPublicKey: string, payload: SealedSession): string {
  const recipient = Buffer.from(recipientPublicKey, "base64url");
  if (recipient.length !== 32) throw new Error("bad key");
  const eph = generateKeyPairSync("x25519");
  const shared = diffieHellman({ privateKey: eph.privateKey, publicKey: publicFrom(recipient) });
  const key = Buffer.from(hkdfSync("sha256", shared, Buffer.alloc(0), INFO, 32));
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const ct = Buffer.concat([cipher.update(JSON.stringify(payload), "utf8"), cipher.final()]);
  const ephRaw = (eph.publicKey.export({ format: "der", type: "spki" }) as Buffer).subarray(SPKI_PREFIX.length);
  return Buffer.concat([ephRaw, iv, cipher.getAuthTag(), ct]).toString("base64url");
}

export function openSession(privateKey: string, sealed: string): SealedSession | null {
  try {
    const raw = Buffer.from(sealed, "base64url");
    const priv = Buffer.from(privateKey, "base64url");
    if (priv.length !== 32 || raw.length < 32 + 12 + 16 + 2) return null;
    const shared = diffieHellman({ privateKey: privateFrom(priv), publicKey: publicFrom(raw.subarray(0, 32)) });
    const key = Buffer.from(hkdfSync("sha256", shared, Buffer.alloc(0), INFO, 32));
    const decipher = createDecipheriv("aes-256-gcm", key, raw.subarray(32, 44));
    decipher.setAuthTag(raw.subarray(44, 60));
    const plain = Buffer.concat([decipher.update(raw.subarray(60)), decipher.final()]).toString("utf8");
    const v = JSON.parse(plain) as Partial<SealedSession>;
    return typeof v.a === "string" && typeof v.r === "string" ? { a: v.a, r: v.r } : null;
  } catch {
    return null;
  }
}
