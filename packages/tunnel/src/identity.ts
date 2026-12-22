import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, type KeyObject, sign, verify, X509Certificate } from "node:crypto";

/**
 * Ed25519 keys and the pins both sides check. Rampart has one identity key
 * (its data dir); each agent has its own (its volume). Keys travel as the
 * raw 32-byte public key in base64url; fingerprints are SHA-256 of that,
 * written `SHA256:<base64url>` (what the UI shows and the command carries).
 */

/** The DER prefix of an Ed25519 SubjectPublicKeyInfo; the raw key follows (RFC 8410). */
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

const b64url = (b: Buffer) => b.toString("base64url");

export function generateEd25519(): { privateKeyPem: string; publicKey: string } {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  return {
    privateKeyPem: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    publicKey: rawPublicKey(publicKey),
  };
}

export function rawPublicKey(key: KeyObject): string {
  const spki = key.export({ type: "spki", format: "der" });
  return b64url(spki.subarray(ED25519_SPKI_PREFIX.length));
}

/** The public half of a PEM private key, raw base64url. */
export function publicKeyOfPem(privateKeyPem: string): string {
  return rawPublicKey(createPublicKey(createPrivateKey(privateKeyPem)));
}

function publicKeyObject(raw: string): KeyObject | null {
  const bytes = Buffer.from(raw, "base64url");
  if (bytes.length !== 32 || b64url(bytes) !== raw) return null;
  try {
    return createPublicKey({ key: Buffer.concat([ED25519_SPKI_PREFIX, bytes]), format: "der", type: "spki" });
  } catch {
    return null;
  }
}

export function isPublicKey(raw: unknown): raw is string {
  return typeof raw === "string" && publicKeyObject(raw) !== null;
}

export function fingerprint(rawPublicKeyB64: string): string {
  return `SHA256:${b64url(createHash("sha256").update(Buffer.from(rawPublicKeyB64, "base64url")).digest())}`;
}

export function signWith(privateKeyPem: string | KeyObject, message: string): string {
  const key = typeof privateKeyPem === "string" ? createPrivateKey(privateKeyPem) : privateKeyPem;
  return b64url(sign(null, Buffer.from(message, "utf8"), key));
}

/** Never throws: a malformed key or signature is just a failed verification. */
export function verifySignature(rawPublicKeyB64: string, message: string, signature: unknown): boolean {
  const key = publicKeyObject(rawPublicKeyB64);
  if (!key || typeof signature !== "string") return false;
  const sig = Buffer.from(signature, "base64url");
  if (sig.length !== 64) return false;
  try {
    return verify(null, Buffer.from(message, "utf8"), key, sig);
  } catch {
    return false;
  }
}

/**
 * A TLS public-key pin: `sha256/<base64>` of the certificate's
 * SubjectPublicKeyInfo (as HPKP wrote them). Pinning the key, not the
 * certificate, survives renewals that keep the key (Rampart's self-signed
 * certificate keeps its key when it renews).
 */
export function spkiPin(cert: X509Certificate | string | Buffer): string {
  const x509 = cert instanceof X509Certificate ? cert : new X509Certificate(cert);
  const spki = x509.publicKey.export({ type: "spki", format: "der" });
  return `sha256/${createHash("sha256").update(spki).digest("base64")}`;
}

export function isSpkiPin(value: unknown): value is string {
  return typeof value === "string" && /^sha256\/[A-Za-z0-9+/]{43}=$/.test(value);
}

/**
 * Signed statements. Each starts with its own label and version, so a
 * signature made for one can never be passed off as another.
 */
export const transcripts = {
  /** The agent proves it holds the key it enrolls, bound to the token it spends. */
  enroll: (token: string, agentPublicKey: string) => ["rampart-agent-enroll/1", token, agentPublicKey].join("\n"),
  /** Rampart confirms the enrollment: this environment, this agent key. */
  enrolled: (environmentId: string, agentPublicKey: string) => ["rampart-enrolled/1", environmentId, agentPublicKey].join("\n"),
  /** The agent answers Rampart's challenge on every connection. */
  agentAuth: (environmentId: string, serverNonce: string, agentNonce: string) =>
    ["rampart-agent-auth/1", environmentId, serverNonce, agentNonce].join("\n"),
  /** Rampart answers the agent's challenge: the agent knows it reached the Rampart it enrolled with. */
  serverAuth: (environmentId: string, serverNonce: string, agentNonce: string) =>
    ["rampart-server-auth/1", environmentId, serverNonce, agentNonce].join("\n"),
  /** The TLS keys agents may accept from now on (sent when the certificate changes). */
  pins: (pins: readonly string[], issuedAt: string) => ["rampart-tls-pins/1", issuedAt, ...pins].join("\n"),
};

export interface SignedPins {
  pins: string[];
  issuedAt: string;
  signature: string;
}

export function signPins(privateKeyPem: string | KeyObject, pins: readonly string[], now = new Date()): SignedPins {
  const issuedAt = now.toISOString();
  return { pins: [...pins], issuedAt, signature: signWith(privateKeyPem, transcripts.pins(pins, issuedAt)) };
}

/** The pins, if Rampart's identity signed them; null otherwise. */
export function verifyPins(identityPublicKey: string, signed: unknown): string[] | null {
  const s = signed as Partial<SignedPins> | null;
  if (!s || !Array.isArray(s.pins) || typeof s.issuedAt !== "string" || s.pins.length === 0 || s.pins.length > 8) return null;
  if (!s.pins.every(isSpkiPin)) return null;
  return verifySignature(identityPublicKey, transcripts.pins(s.pins, s.issuedAt), s.signature) ? [...s.pins] : null;
}

/** Enrollment tokens: `rpa_<id>.<secret>`. The id finds the row; only the secret's hash is stored. */
export const TOKEN_PREFIX = "rpa_";

export function parseEnrollmentToken(token: unknown): { id: string; secret: string } | null {
  if (typeof token !== "string" || token.length > 128 || !token.startsWith(TOKEN_PREFIX)) return null;
  const match = /^rpa_([A-Za-z0-9_-]{22})\.([A-Za-z0-9_-]{43})$/.exec(token);
  return match ? { id: match[1] ?? "", secret: match[2] ?? "" } : null;
}

export function hashTokenSecret(secret: string): Buffer {
  return createHash("sha256").update(secret, "utf8").digest();
}
