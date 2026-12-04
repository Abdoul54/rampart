import { createHmac } from "node:crypto";

/**
 * 2FA backup codes are stored as HMAC-SHA256 hashes, never as the codes.
 *
 * Better Auth's two-factor plugin can only store them plain or encrypted, and
 * verifies with `codes.includes(submitted)`. So:
 * - storage (`backupCodeStore`): the plugin hands us the JSON list of codes,
 *   we hash each one (already-hashed entries pass through, since the plugin
 *   re-encodes the remaining list after a code is used); "decrypting" returns
 *   the hashes unchanged;
 * - verification (`hashBackupCode`, called from a before-hook): the submitted
 *   code is replaced by its hash, so `includes` compares hashes.
 * A database leak therefore exposes no usable backup code.
 */
const PREFIX = "hmac1:";
/**
 * Frozen: the HMAC key's domain string from before the rename to Rampart.
 * Changing it would void every backup code already issued.
 */
export const BACKUP_CODE_DOMAIN = "bulkhead:2fa-backup-codes";

export function backupCodeHasher(secret: string) {
  // Domain-separated from every other use of the auth secret.
  const key = createHmac("sha256", secret).update(BACKUP_CODE_DOMAIN).digest();
  const hashBackupCode = (code: string) =>
    `${PREFIX}${createHmac("sha256", key).update(code.trim()).digest("base64url")}`;

  const backupCodeStore = {
    encrypt: async (json: string): Promise<string> => {
      const codes = JSON.parse(json) as unknown;
      if (!Array.isArray(codes)) throw new Error("Backup codes must be a list");
      return JSON.stringify(codes.map((c) => (typeof c === "string" && c.startsWith(PREFIX) ? c : hashBackupCode(String(c)))));
    },
    decrypt: async (stored: string): Promise<string> => stored,
  };
  return { hashBackupCode, backupCodeStore };
}
