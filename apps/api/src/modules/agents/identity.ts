import { createPrivateKey, type KeyObject } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fingerprint, generateEd25519, publicKeyOfPem, signWith } from "@rampart/tunnel";

/**
 * Rampart's identity: the Ed25519 key agents pin at enrollment and check on
 * every connection (Rampart signs their challenge with it). In
 * <data>/identity-key, mode 600; included in backups. The private key never
 * leaves this module: no API returns it, only the public key and its
 * fingerprint.
 *
 * Rotating it (cli/rotate-identity.ts) cuts every agent off: they refuse the
 * new identity, and Rampart drops their keys, so each must enroll again.
 */
export const IDENTITY_KEY_FILE = "identity-key";

export interface IdentityKey {
  publicKey: string;
  fingerprint: string;
  sign(message: string): string;
}

export class IdentityError extends Error {
  override name = "IdentityError";
}

function writePrivate(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, content, { mode: 0o600 });
  renameSync(tmp, path);
  chmodSync(path, 0o600);
}

export class RampartIdentity {
  readonly path: string;
  #stamp = "";
  #key: (IdentityKey & { privateKey: KeyObject }) | null = null;

  constructor(dataDir: string) {
    this.path = join(dataDir, IDENTITY_KEY_FILE);
  }

  /** Create the key on first start. A key that exists but doesn't load stops startup: replacing it would cut every agent off. */
  ensure(): { created: boolean } {
    if (existsSync(this.path)) {
      this.current();
      return { created: false };
    }
    writePrivate(this.path, generateEd25519().privateKeyPem);
    this.current();
    return { created: true };
  }

  /** The key on disk now: re-read when the file changed (the rotate command runs in another process). */
  current(): IdentityKey {
    let stamp: string;
    try {
      const s = statSync(this.path);
      stamp = `${s.size}:${s.mtimeMs}:${s.ino}`;
    } catch (error) {
      throw new IdentityError(`Rampart's identity key is missing (${this.path}): ${(error as Error).message}`);
    }
    if (this.#key && stamp === this.#stamp) return this.#key;
    try {
      const pem = readFileSync(this.path, "utf8");
      const privateKey = createPrivateKey(pem);
      if (privateKey.asymmetricKeyType !== "ed25519") throw new Error("not an Ed25519 key");
      const publicKey = publicKeyOfPem(pem);
      this.#key = {
        privateKey,
        publicKey,
        fingerprint: fingerprint(publicKey),
        sign: (message) => signWith(privateKey, message),
      };
      this.#stamp = stamp;
      return this.#key;
    } catch (error) {
      throw new IdentityError(`Rampart's identity key doesn't load (${this.path}): ${(error as Error).message}`);
    }
  }

  /** Replace the key. Returns the old and new fingerprints. */
  rotate(): { previous: string | null; current: string } {
    let previous: string | null = null;
    try {
      previous = this.current().fingerprint;
    } catch {
      // missing or broken: rotation is also the way out of that
    }
    writePrivate(this.path, generateEd25519().privateKeyPem);
    this.#key = null;
    return { previous, current: this.current().fingerprint };
  }
}
