import { createHmac } from "node:crypto";

const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

function base32Decode(input: string): Buffer {
  const clean = input.replace(/=+$/, "").toUpperCase();
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const ch of clean) {
    const idx = ALPHABET.indexOf(ch);
    if (idx < 0) throw new Error(`Bad base32 character ${ch}`);
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

/** The manual-entry key of an otpauth:// URI. */
export const totpSecret = (uri: string) => new URL(uri).searchParams.get("secret") ?? "";

/** RFC 6238 code, like an authenticator app (SHA-1, 30 s, 6 digits). */
export function totp(secretOrUri: string, at = Date.now(), period = 30, digits = 6): string {
  const secret = secretOrUri.startsWith("otpauth://") ? totpSecret(secretOrUri) : secretOrUri;
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(at / 1000 / period)));
  const mac = createHmac("sha1", base32Decode(secret)).update(counter).digest();
  const offset = (mac[mac.length - 1] ?? 0) & 0x0f;
  const code = (mac.readUInt32BE(offset) & 0x7fffffff) % 10 ** digits;
  return String(code).padStart(digits, "0");
}

/** Merge Set-Cookie headers into a Cookie header (later values win, empty values drop). */
export function mergeCookies(cookie: string, res: Response): string {
  const jar = new Map<string, string>();
  for (const part of cookie.split(/;\s*/).filter(Boolean)) {
    const i = part.indexOf("=");
    jar.set(part.slice(0, i), part.slice(i + 1));
  }
  for (const set of res.headers.getSetCookie()) {
    const first = set.split(";")[0] ?? "";
    const i = first.indexOf("=");
    const name = first.slice(0, i);
    const value = first.slice(i + 1);
    if (!value || /max-age=0/i.test(set)) jar.delete(name);
    else jar.set(name, value);
  }
  return [...jar].map(([k, v]) => `${k}=${v}`).join("; ");
}
