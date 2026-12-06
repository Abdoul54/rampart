import { randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";

export const AUTH_SECRET_FILE = "auth-secret";
const MIN_LENGTH = 32;

export interface ResolvedSecret {
  secret: string;
  source: "env" | "file" | "generated";
  /** Set when the secret lives in (or was written to) the data dir. */
  path?: string;
}

/**
 * Returns the Better Auth secret: from env if set, else from `<dataDir>/auth-secret`,
 * creating it on first run. The value is never logged.
 */
export function resolveAuthSecret(opts: {
  envSecret: string | undefined;
  dataDir: string;
  warn?: (message: string) => void;
}): ResolvedSecret {
  return resolvePersistedSecret({ ...opts, envName: "BETTER_AUTH_SECRET", file: AUTH_SECRET_FILE });
}

/**
 * A secret from env if set, else from `<dataDir>/<file>` (mode 600), created
 * with 32 random bytes on first run. Refuses symlinks; never logs the value.
 */
export function resolvePersistedSecret(opts: {
  envSecret: string | undefined;
  envName: string;
  dataDir: string;
  file: string;
  warn?: (message: string) => void;
}): ResolvedSecret {
  if (opts.envSecret) {
    if (opts.envSecret.length < MIN_LENGTH) {
      throw new Error(`${opts.envName} must be at least ${MIN_LENGTH} characters`);
    }
    return { secret: opts.envSecret, source: "env" };
  }

  const warn = opts.warn ?? ((m: string) => console.warn(m));
  const path = join(opts.dataDir, opts.file);
  mkdirSync(opts.dataDir, { recursive: true, mode: 0o700 });

  // Exclusive create: never follows or clobbers an existing file (or symlink).
  try {
    const fd = openSync(path, "wx", 0o600);
    try {
      const secret = randomBytes(32).toString("base64url");
      writeSync(fd, `${secret}\n`);
      return { secret, source: "generated", path };
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }

  const stat = lstatSync(path);
  if (!stat.isFile()) {
    throw new Error(`${path} must be a regular file (refusing to follow a symlink)`);
  }
  if ((stat.mode & 0o077) !== 0) {
    chmodSync(path, 0o600);
    warn(`[secrets] ${path} was readable by other users; permissions reset to 600`);
  }
  const secret = readFileSync(path, "utf8").trim();
  if (secret.length < MIN_LENGTH) {
    throw new Error(`${path} must contain at least ${MIN_LENGTH} characters`);
  }
  return { secret, source: "file", path };
}
