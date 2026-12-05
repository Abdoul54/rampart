import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";

/** The key file in the data dir (or RAMPART_SECRET_KEY). Back it up with the database. */
export const SECRET_KEY_FILE = "secret-key";

const VERSION = "v1";
const IV_BYTES = 12;
const TAG_BYTES = 16;

export class SecretBoxError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SecretBoxError";
  }
}

/**
 * Encrypts small secrets at rest (channel webhook URLs, tokens, passwords)
 * with AES-256-GCM. The key is derived (HKDF-SHA256) from the instance's
 * secret key, so it never equals the raw file content. Every value is bound
 * to its owner by the additional data (e.g. `notification-channel:<id>:url`):
 * a sealed value copied into another row or field doesn't open.
 */
export class SecretBox {
  readonly #key: Buffer;

  constructor(secret: string) {
    if (secret.length < 32) throw new SecretBoxError("The secret key must be at least 32 characters");
    this.#key = Buffer.from(hkdfSync("sha256", Buffer.from(secret, "utf8"), Buffer.from("rampart:secret-box"), Buffer.from(VERSION), 32));
  }

  seal(plaintext: string, aad: string): string {
    const iv = randomBytes(IV_BYTES);
    const cipher = createCipheriv("aes-256-gcm", this.#key, iv, { authTagLength: TAG_BYTES });
    cipher.setAAD(Buffer.from(aad, "utf8"));
    const body = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
    return `${VERSION}.${Buffer.concat([iv, body, cipher.getAuthTag()]).toString("base64url")}`;
  }

  open(sealed: string, aad: string): string {
    const [version, data] = sealed.split(".", 2);
    if (version !== VERSION || !data) throw new SecretBoxError("Unknown sealed value format");
    const raw = Buffer.from(data, "base64url");
    if (raw.length < IV_BYTES + TAG_BYTES) throw new SecretBoxError("Sealed value is truncated");
    const iv = raw.subarray(0, IV_BYTES);
    const tag = raw.subarray(raw.length - TAG_BYTES);
    const body = raw.subarray(IV_BYTES, raw.length - TAG_BYTES);
    try {
      const decipher = createDecipheriv("aes-256-gcm", this.#key, iv, { authTagLength: TAG_BYTES });
      decipher.setAAD(Buffer.from(aad, "utf8"));
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(body), decipher.final()]).toString("utf8");
    } catch {
      // Wrong key (secret-key replaced or lost), or a value moved to another owner.
      throw new SecretBoxError("Can't decrypt a stored secret: was the secret key replaced? Enter the secret again");
    }
  }
}
