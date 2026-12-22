import { createHash, createPrivateKey, X509Certificate } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createSelfSigned } from "./x509.ts";

/**
 * The HTTPS listener's certificate. In order:
 * 1. RAMPART_TLS_CERT + RAMPART_TLS_KEY (paths, both or neither);
 * 2. <data>/certs/cert.pem + key.pem, put there by the admin;
 * 3. <data>/certs/self-signed.pem + self-signed-key.pem, generated on first
 *    start and reused, renewed when it has less than RENEW_BEFORE_DAYS left.
 * A certificate the admin supplied that doesn't load (or doesn't match its
 * key) stops startup: silently falling back to a self-signed one would hide it.
 */
export const SELF_SIGNED_DAYS = 397;
export const RENEW_BEFORE_DAYS = 30;
const DAY = 86_400_000;

export type TlsSource = "env" | "data" | "self-signed";

export interface TlsCredentials {
  cert: string;
  key: string;
  source: TlsSource;
  certPath: string;
  keyPath: string;
  notAfter: Date;
  /** SHA-256 fingerprint (AA:BB:…), to compare with what the browser shows. */
  fingerprint256: string;
  /** `sha256/<base64>` of the public key: what agents pin (it survives a renewal that keeps the key). */
  spkiPin: string;
  /** Generated (or renewed) by this call. */
  generated: boolean;
}

export interface TlsOptions {
  certsDir: string;
  certFile?: string | null;
  keyFile?: string | null;
  /** Names for a generated certificate (DNS names and IPs). */
  names: string[];
  now?: () => Date;
}

export class TlsConfigError extends Error {
  override name = "TlsConfigError";
}

function load(certPath: string, keyPath: string, source: TlsSource): Omit<TlsCredentials, "generated"> {
  let cert: string;
  let key: string;
  try {
    cert = readFileSync(certPath, "utf8");
    key = readFileSync(keyPath, "utf8");
  } catch (error) {
    throw new TlsConfigError(`Can't read the TLS certificate or key (${certPath}, ${keyPath}): ${(error as Error).message}`);
  }
  let x509: X509Certificate;
  try {
    // The first certificate of a chain file is the server's.
    x509 = new X509Certificate(cert);
    if (!x509.checkPrivateKey(createPrivateKey(key))) throw new Error("the key doesn't match the certificate");
  } catch (error) {
    throw new TlsConfigError(`Invalid TLS certificate or key (${certPath}, ${keyPath}): ${(error as Error).message}`);
  }
  return { cert, key, source, certPath, keyPath, notAfter: new Date(x509.validTo), fingerprint256: x509.fingerprint256, spkiPin: spkiPinOf(x509) };
}

/** Same format as @rampart/tunnel's spkiPin (a test checks they agree). */
export function spkiPinOf(x509: X509Certificate): string {
  return `sha256/${createHash("sha256").update(x509.publicKey.export({ type: "spki", format: "der" })).digest("base64")}`;
}

/** Write a file atomically, mode 600 (the key never exists with wider permissions). */
function writePrivate(path: string, content: string): void {
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, content, { mode: 0o600 });
  renameSync(tmp, path);
}

export function resolveTls(opts: TlsOptions): TlsCredentials {
  const now = opts.now ?? (() => new Date());
  if (opts.certFile || opts.keyFile) {
    if (!opts.certFile || !opts.keyFile) throw new TlsConfigError("Set both RAMPART_TLS_CERT and RAMPART_TLS_KEY, or neither.");
    return { ...load(opts.certFile, opts.keyFile, "env"), generated: false };
  }
  const supplied = { cert: join(opts.certsDir, "cert.pem"), key: join(opts.certsDir, "key.pem") };
  if (existsSync(supplied.cert) || existsSync(supplied.key)) {
    if (!existsSync(supplied.cert) || !existsSync(supplied.key)) {
      throw new TlsConfigError(`Put both cert.pem and key.pem in ${opts.certsDir}, or neither.`);
    }
    return { ...load(supplied.cert, supplied.key, "data"), generated: false };
  }

  const own = { cert: join(opts.certsDir, "self-signed.pem"), key: join(opts.certsDir, "self-signed-key.pem") };
  if (existsSync(own.cert) && existsSync(own.key)) {
    try {
      const existing = load(own.cert, own.key, "self-signed");
      if (existing.notAfter.getTime() - now().getTime() > RENEW_BEFORE_DAYS * DAY) return { ...existing, generated: false };
    } catch {
      // Ours and unreadable (truncated by a crash?): make a new one.
    }
  }
  mkdirSync(opts.certsDir, { recursive: true, mode: 0o700 });
  chmodSync(opts.certsDir, 0o700);
  // A renewal keeps the key: agents pin it (sha256 of the public key), so
  // they keep connecting across renewals. Only a missing or unusable key is replaced.
  const fresh = () => createSelfSigned({ names: opts.names, now: now(), days: SELF_SIGNED_DAYS });
  let created: ReturnType<typeof createSelfSigned>;
  try {
    created = existsSync(own.key)
      ? createSelfSigned({ names: opts.names, now: now(), days: SELF_SIGNED_DAYS, privateKeyPem: readFileSync(own.key, "utf8") })
      : fresh();
  } catch {
    created = fresh(); // unreadable or not P-256
  }
  writePrivate(own.key, created.keyPem);
  writePrivate(own.cert, created.certPem);
  return { ...load(own.cert, own.key, "self-signed"), generated: true };
}

/** A cheap signature of the files in use, to notice a replaced certificate. */
export function tlsFilesStamp(opts: TlsOptions): string {
  const files = opts.certFile
    ? [opts.certFile, opts.keyFile ?? ""]
    : ["cert.pem", "key.pem", "self-signed.pem", "self-signed-key.pem"].map((f) => join(opts.certsDir, f));
  return files
    .map((f) => {
      try {
        const s = statSync(f);
        return `${f}:${s.size}:${s.mtimeMs}`;
      } catch {
        return `${f}:-`;
      }
    })
    .join("|");
}

/**
 * Re-resolve every `intervalMs`: picks up a certificate the admin put in
 * <data>/certs (or replaced) and renews the self-signed one, without a
 * restart. `apply` gets the new credentials (server.setSecureContext).
 */
export function watchTls(
  opts: TlsOptions,
  current: TlsCredentials,
  apply: (creds: TlsCredentials) => void,
  log: (line: string) => void,
  intervalMs = 60 * 60_000,
): () => void {
  const now = opts.now ?? (() => new Date());
  let stamp = tlsFilesStamp(opts);
  let active = current;
  const timer = setInterval(() => {
    const next = tlsFilesStamp(opts);
    const expiring = active.source === "self-signed" && active.notAfter.getTime() - now().getTime() <= RENEW_BEFORE_DAYS * DAY;
    if (next === stamp && !expiring) return;
    try {
      const creds = resolveTls(opts);
      stamp = tlsFilesStamp(opts);
      if (creds.fingerprint256 === active.fingerprint256) return;
      apply(creds);
      active = creds;
      log(`[tls] now serving ${describeTls(creds)}`);
    } catch (error) {
      stamp = next; // don't retry a broken file every hour; a new change retries
      log(`[tls] kept the current certificate: ${(error as Error).message}`);
    }
  }, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}

export function describeTls(c: TlsCredentials): string {
  const what = c.source === "self-signed" ? `a self-signed certificate${c.generated ? " (generated now)" : ""}` : "your certificate";
  return `${what}: ${c.certPath}, valid until ${c.notAfter.toISOString().slice(0, 10)}, SHA-256 ${c.fingerprint256}`;
}
